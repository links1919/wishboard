import { sensitiveZones } from '../lint/zones.js';
// 布线空间：网格、按线宽预计算的“能走”表、过孔表、按规则算的代价场，以及工具已布的铜（auto）。
//   - 固定障碍来自 drc-lite 的 buildObstacles：别的网络的焊盘、走线、过孔，禁布区；板边用 pcb.rules.edgeClearance；
//   - 每种线宽两张表：fixed（只有固定障碍）和 live（再加上工具已布的走线和过孔）。拆线时 live 从 fixed 重建；
//   - 代价场：连接器固定脚附近和本体下方（WL-MECH-004）、功能块外框（块间走线不穿别的块）；板边和底层在搜索时按坐标算。
import * as G from '../geom/index.js';
import { buildObstacles, holeClearance, querySegment, shapeBBox, ObstacleIndex } from '../drc-lite/geometry.js';
import { buildContext } from '../lint/context.js';
import { copperLayers, routingLayers } from '../geom/layers.js';
import { planeContacts, pouredPlanes } from '../metrics/planes.js';
import { FOUR_LAYER_COST, viaSize } from './params.js';
import { Grid, FREE, MULTI, HARD, HARD_GND, rasterize, rasterizeZone, rasterizeZoneVia, markEdges, mark, passable, pointInPoly, pointShapeDist, rasterMargin } from './grid.js';
import { resolveProvenance, isManualSource } from './provenance.js';

const COPPER = new Set(['pad', 'track', 'via', 'fill']);
const SOLID = new Set([...COPPER, 'exit']); // 要让开间距的铜
export { ZONE_MARGIN } from '../lint/zones.js';
const TRACK_BAN = ['COPPER', 'TRACK', 'FILL', 'PLANE'];
const VIA_BAN = ['COPPER', 'VIA'];
export const DX = [1, 1, 0, -1, -1, -1, 0, 1];
export const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const COS135 = -Math.SQRT1_2;

/** 某个方向（8 个之一）的单位向量。 */
export const unitDir = (d) => { const l = d & 1 ? Math.SQRT2 : 1; return [DX[d] / l, DY[d] / l]; };

/** 向量对应的八方向编号；不是水平、竖直或 45° 时返回 -1。 */
export function dirOf(dx, dy) {
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (ax < 1e-9 && ay < 1e-9) return -1;
  const sx = ax < 1e-6 ? 0 : Math.sign(dx); const sy = ay < 1e-6 ? 0 : Math.sign(dy);
  if (sx && sy && Math.abs(ax - ay) > 1e-6) return -1;
  for (let d = 0; d < 8; d += 1) if (DX[d] === sx && DY[d] === sy) return d;
  return -1;
}

const NECK = 8; // 细脚出线的常用线宽
const MIN_NECK = 5; // 厂家常规工艺的最小线宽（mil）

export class Space {
  /**
   * @param {object} design 已复制、已去掉要重布的走线
   * @param {object|null} geometry
   * @param {object} params resolveParams() 的结果
   */
  constructor(design, geometry, params, opts = {}) {
    this.design = design;
    this.geometry = geometry;
    this.p = copperLayers(design).length > 2 ? { ...params, cost: { ...FOUR_LAYER_COST, ...params.cost } } : params;
    this.plan = opts.plan || null;
    this.repair = opts.repair;
    const { obstacles, board, rules } = buildObstacles(design, geometry);
    const prov = resolveProvenance(design);
    for (const o of obstacles) {
      if (o.kind === 'track' && o.track != null) {
        const src = prov.tracks[o.track];
        if (isManualSource(src)) o.manualSource = src;
      } else if (o.kind === 'via' && o.via != null) {
        const src = prov.vias[o.via];
        if (isManualSource(src)) o.manualSource = src;
      }
    }
    this.fixedObs = obstacles;
    this.padObs = obstacles.filter((o) => o.kind === 'pad');
    this.board = board;
    this.rules = rules;
    this.counters = { limitHits: 0 }; // A* 展开数触顶（maxExpansions）的次数，写进报告 stats.expansion_limit_hits
    this.clearance = Number(rules.clearance);
    this.edgeClearance = Number(rules.edgeClearance);
    this.copper = copperLayers(design); // 过孔贯穿的层，也是间距要查的层
    if (this.copper.length > 2) this.p.via = viaSize(params.via, rules);
    this.layers = routingLayers(design); // 自动布线默认能走的层
    // 手工改线可以指定没开放给自动布线的内层，这时网格要含全部铜层。
    this.grid = new Grid({ W: board.W, H: board.H, step: params.grid, layers: opts.allLayers ? this.copper : this.layers });
    this.ctx = buildContext({ design, geometry });
    this.planes = pouredPlanes(design, this.ctx); // 网络 → 整层铺它的内层（双层板为空）
    this.planeContacts = planeContacts(this.ctx, this.planes, obstacles);
    this.isGround = (n) => this.ctx.isGround(n);
    // 网络编号：1 起
    this.code = new Map();
    const add = (n) => { if (n && !this.code.has(n)) this.code.set(n, this.code.size + 1); };
    for (const n of [...this.netsOnPads(), ...obstacles.map((o) => o.net).filter(Boolean)].sort()) add(n);
    this.gndCode = [...this.code.keys()].filter((n) => this.isGround(n)).map((n) => this.code.get(n))[0] || 0;
    this.buildZones();
    this.widths = new Map();
    this.auto = new Map(); // net → { tracks: [{layer,width,points,kind}], vias: [{at,kind}] }
    this.gen = 0;
    this._obsCache = null; // allObs() 的结果；工具铜变了就调 invalidateObs()
    this._autoObs = null; // 工具铜障碍物
    this._fixedIdx = null; // 固定障碍的网格哈希索引（建一次）
    this._autoIdx = null; // 工具铜障碍物的索引（工具铜变了重建）
    this._paintCache = new Map(); // net → { obs, byWidth: Map<wKey, Int32Array>, viaCells: Int32Array }
    this._planMaskCache = new Map(); // cacheKey → { corridorMask, softAvoidMask, hardAvoidTrack, hardAvoidVia }
    this.neg = null; // PathFinder 协商状态（未启用协商时为 null）
    // 交互检查只查真实铜的空间索引，不需要寻路用的整板代价场。
    if (opts.checkOnly) {
      this.via = { D: this.p.via.diameter, drill: this.p.via.drill };
      return;
    }
    this.buildVia();
    this.buildCostFields();
    this.initViaDensity();
  }

  /**
   * 晶振和非屏蔽电感下方（外框外扩 20 mil，两层）：别的网络的走线和过孔一律不许进，自己焊盘上的网络除外。
   * 器件的识别和 WL-SIG-006 完全一样（lint 的 kind = crystal / inductor；屏蔽电感在 meta.layout.classes.shielded 里，保留地，不设禁区）。
   * 这是硬约束：布线器不会为了布通而穿过去（WishBoard 自己的板和导入的板一样）。
   */
  buildZones() {
    this.zones = [];
    for (const { part: p, rect, own, layers } of sensitiveZones(this.ctx)) {
      if (!rect) continue;
      const pads = p.pads.filter((q) => q.net);
      const shape = { type: 'poly', points: [[rect.x1, rect.y1], [rect.x2, rect.y1], [rect.x2, rect.y2], [rect.x1, rect.y2]] };
      const obstacle = { id: `zone ${p.id}`, kind: 'zone', net: null, ref: p.id, layers, shape, allowNets: own };
      this.zones.push({ ref: p.id, rect, shape, own, owners: pads.map((q) => ({ at: q.at, code: this.codeOf(q.net) })), obstacle });
      this.fixedObs.push(obstacle);
    }
  }

  netsOnPads() {
    const s = new Set();
    for (const p of this.ctx.pads) if (p.net) s.add(p.net);
    return [...s];
  }

  /** 出脚那一段允许收到多窄。板子默认线宽比细脚还宽、或窄不了多少（偏半格就碰邻脚）时要再收窄，否则这些脚永远出不了线。 */
  neckWidth(net) {
    const usual = Number(this.rules.trackWidth);
    const finest = Math.min(...this.ctx.padsOfNet(net).map((x) => Math.min(x.w, x.h)));
    const width = finest < usual + this.grid.step / 2 ? Math.min(usual, NECK, Math.max(MIN_NECK, Math.floor(finest))) : usual;
    return Math.max(width, this.rules.minTrack || 0);
  }

  codeOf(net) {
    if (!this.code.has(net)) this.code.set(net, this.code.size + 1);
    return this.code.get(net);
  }

  // ---------------------------------------------------------------- 表
  obsCode(o) {
    if (o.kind === 'keepout') return o.keepGround ? HARD_GND : HARD;
    return o.net ? this.codeOf(o.net) : MULTI;
  }

  // 先给密脚电源预留恢复全宽的位置，避免相邻信号直出后封死唯一入口。
  reserveNecks(infos) {
    const exits = [];
    for (const {net,w,wn,layers} of infos) {
      if (!wn || !this.ctx.powerUp.has(net)) continue;
      for (const x of this.padObs) {
        const narrow = Math.min(x.w,x.h);
        if (x.net!==net || narrow>=w || x.layers.length!==1) continue;
        const choices = this.stubs(x,{net,w,wn:Math.max(wn,narrow),layers,role:'source',supply:true});
        if (!choices.length || choices.some(s => s.d!==choices[0].d)) continue;
        const s = choices[Math.floor(choices.length/2)];
        const via = layers.length>1 && this.neckVia(s,net,'source',choices.length>1);
        const at = via?.P || s.P;
        exits.push({id:'出口 '+s.pad,kind:'exit',net,layers:[s.L],
          shape:{type:'circle',c:at,r:(via ? this.via.D : w)/2}});
        // 同排紧邻的信号脚也要能绕开宽线。给其让出最靠近焊盘的平行通道。
        const axis = DX[s.d] ? 1 : 0;
        const step = this.grid.step, width = Number(this.rules.trackWidth);
        const dist = Math.ceil(((via ? this.via.D : w)/2+this.clearance+width/2)/step)*step;
        for (const q of this.padObs) {
          if (q.ref!==x.ref || !q.net || q.net===net || q.net==='NC' || this.isGround(q.net)) continue;
          const offset = q.center[axis]-x.center[axis];
          if (!offset || Math.abs(offset)>3*dist || (Math.abs(offset)>=dist && Math.abs(offset)<2*dist) || Math.abs(q.center[1-axis]-x.center[1-axis])>step) continue;
          let pos = [...at];
          if (Math.abs(offset)<dist) pos[axis]+=Math.sign(offset)*dist;
          else {
            // 再外侧的引脚至少要能直出一格，再向两侧错开。
            const d = Math.max(q.w,q.h)/2+step;
            pos = q.center.map((v,i) => Math.round((v+d*[DX[s.d],DY[s.d]][i])/step)*step);
          }
          if (this.checkFixed(q.net,s.L,pos,pos,width).length) continue;
          exits.push({id:'相邻出口 '+q.ref+'.'+q.num,kind:'exit',net:q.net,layers:[s.L],
            shape:{type:'circle',c:pos,r:width/2}});
        }
      }
    }
    if (!exits.length) return;
    this.fixedObs.push(...exits);
    this._fixedIdx = null;
    this.widths.clear();
    this.buildVia();
  }

  neckVia(s,net,role,extend) {
    const d = role==='source' ? s.d : (s.d+4)%8;
    for (let delta=extend ? Math.floor(this.grid.step/2) : 0;delta<=Math.min(this.grid.step,this.via.D/2);delta+=.25) {
      const P = [s.P[0]+delta*DX[d],s.P[1]+delta*DY[d]], len = G.dist(s.T,P);
      if (len>Math.min(40,this.p.neckLength) || G.dist(P,s.P)>this.via.D/2) break;
      if (this.checkVia(net,P).length || this.check(net,s.L,s.T,P,s.width).length) continue;
      return {...s,P,len,via:true};
    }
  }

  /** 线宽 w 的表（没有就建）。 */
  width(w) {
    const key = Math.round(w * 1000) / 1000;
    if (this.widths.has(key)) return this.widths.get(key);
    const g = this.grid;
    const fixed = new Int16Array(g.size);
    const slack = Number(this.p.rasterSlack) || 0;
    markEdges(g, fixed, this.edgeClearance + key / 2 - slack, this.board.r || 0);
    for (const o of this.fixedObs) {
      if (o.kind === 'keepout') {
        if (!o.prohibit.some((x) => TRACK_BAN.includes(x))) continue;
        rasterize(g, fixed, o, this.obsCode(o), key / 2 - slack, this.gndCode);
      } else if (SOLID.has(o.kind)) rasterize(g, fixed, o, this.obsCode(o), Math.max(this.clearance, o.cut || 0) + key / 2 - slack, this.gndCode);
    }
    for (const z of this.zones) rasterizeZone(g, fixed, z.shape, z.owners, key / 2 - slack, this.gndCode, z.obstacle.layers);
    const entry = { w: key, fixed, live: fixed.slice() };
    this.widths.set(key, entry);
    for (const [net, cu] of this.auto) for (const o of this.copperObs(net, cu)) rasterize(g, entry.live, o, this.codeOf(net), this.clearance + key / 2 - slack, this.gndCode);
    return entry;
  }

  /** 过孔表（一层，N 格）：每个铜层都要放得下，不压焊盘，离同网络焊盘边缘 ≥ sameNetViaToPad，不在禁布区。 */
  buildVia() {
    const g = this.grid;
    const D = this.p.via.diameter;
    const fixed = new Int16Array(g.N);
    // 过孔只放在格点上（一个点），不需要斜向余量
    const flat = (o, code, R) => g.forEachNear(o.shape, R + 0.01, (c) => mark(fixed, c, code, this.gndCode));
    for (let c = 0; c < g.N; c += 1) {
      const [x, y] = g.xy(c);
      if (G.pointEdgeDist(x, y, g.W, g.H, this.board.r || 0) < this.edgeClearance + D / 2 - 1e-9) fixed[c] = HARD;
    }
    for (const o of this.fixedObs) {
      if (o.kind === 'keepout') {
        if (o.prohibit.some((x) => VIA_BAN.includes(x))) flat(o, this.obsCode(o), D / 2);
        continue;
      }
      if (!SOLID.has(o.kind)) continue;
      flat(o, this.obsCode(o), this.clearance + D / 2);
      if (o.kind === 'pad') flat(o, MULTI, D / 2 + this.p.sameNetViaToPad);
    }
    for (const z of this.zones) rasterizeZoneVia(g, fixed, z.shape, z.owners, D / 2, this.gndCode);
    this.via = { fixed, live: fixed.slice(), D, drill: this.p.via.drill };
  }

  /** 连接器固定脚距离场、连接器本体、功能块外框。 */
  buildCostFields() {
    const g = this.grid;
    this.fixDist = new Float32Array(g.N).fill(Infinity);
    this.bodyZone = new Int16Array(g.N);
    this.bodyMask = new Uint32Array(g.N);
    this.connFlag = new Uint8Array(g.N);
    this.blockZone = new Int16Array(g.N);
    this.connectors = [];
    const reach = this.p.connectorZone + 40;
    for (const part of this.ctx.partList) {
      if (part.kind !== 'connector' && part.kind !== 'switch') continue;
      const fix = part.pads.filter((p) => !p.net);
      if (!fix.length) continue;
      this.connectors.push(part);
      const idx = this.connectors.length - 1;
      const id = idx + 1;
      const bit = idx < 31 ? (1 << idx) : 0;
      for (const fp of fix) {
        const r = fp.rect;
        const shape = { type: 'poly', points: [[r.x1, r.y1], [r.x2, r.y1], [r.x2, r.y2], [r.x1, r.y2]] };
        g.forEachNear(shape, reach, (c, d) => { if (d < this.fixDist[c]) { this.fixDist[c] = d; this.connFlag[c] |= 1; } });
      }
      if (part.padEnv) {
        const { i1, i2, j1, j2 } = g.range(part.padEnv.x1, part.padEnv.y1, part.padEnv.x2, part.padEnv.y2);
        for (let j = j1; j <= j2; j += 1) {
          for (let i = i1; i <= i2; i += 1) {
            const c = g.cell(i, j);
            if (!this.bodyZone[c]) this.bodyZone[c] = id;
            if (bit) this.bodyMask[c] |= bit;
            this.connFlag[c] |= 2;
          }
        }
      }
    }
    const wb = (this.design.meta && this.design.meta.wishboard) || {};
    const fpb = (wb.floorplan && wb.floorplan.blocks) || {};
    this.blocks = Object.entries(fpb).filter(([, b]) => Array.isArray(b.bbox)).map(([id, b]) => ({ id, bbox: G.rect(...b.bbox.map(Number)) }));
    this.blocks.forEach((b, k) => {
      const { i1, i2, j1, j2 } = g.range(b.bbox.x1, b.bbox.y1, b.bbox.x2, b.bbox.y2);
      for (let j = j1; j <= j2; j += 1) for (let i = i1; i <= i2; i += 1) this.blockZone[g.cell(i, j)] = k + 1;
    });
  }

  /** 网络 net 有尚未由固定铜连通的焊盘落在该连接器/开关上（编号 1 起，及对应位掩码；只罚不接该连接器焊盘的网络）。 */
  ownConnectors(net) {
    const fixedCopper = this.fixedObs.filter((o) => o.net === net && COPPER.has(o.kind));
    const fixedAttached = this.attachedPads(fixedCopper);
    const own = new Uint8Array(this.connectors.length + 1);
    let mask = 0;
    this.connectors.forEach((part, k) => {
      if (part.pads.some((p) => p.net === net && !fixedAttached.has(`${part.id}.${p.num}`))) {
        own[k + 1] = 1;
        if (k < 31) mask |= (1 << k);
      }
    });
    own.mask = mask;
    return own;
  }

  /** 网络 net 的焊盘落在哪些块里（块编号 1 起）。 */
  ownBlocks(net) {
    const own = new Uint8Array(this.blocks.length + 1);
    for (const p of this.ctx.pads) {
      if (p.net !== net) continue;
      this.blocks.forEach((b, k) => { if (G.pointInRect(p.at, b.bbox)) own[k + 1] = 1; });
    }
    return own;
  }

  // ---------------------------------------------------------------- 工具布的铜
  /** 工具铜 → drc-lite 障碍物格式。 */
  copperObs(net, cu) {
    const out = [];
    cu.tracks.forEach((t, ti) => {
      for (let i = 1; i < t.points.length; i += 1) {
        if (G.dist(t.points[i - 1], t.points[i]) < 1e-9) continue;
        out.push({ id: `auto ${net} track ${ti}.${i - 1}`, kind: 'track', net, auto: true, layers: [t.layer], width: t.width, shape: { type: 'seg', a: t.points[i - 1], b: t.points[i], w: t.width } });
      }
    });
    cu.vias.forEach((v, vi) => out.push({ id: `auto ${net} via ${vi}`, kind: 'via', net, auto: true, layers: this.copper, diameter: this.via.D, drill: this.via.drill, shape: { type: 'circle', c: v.at, r: this.via.D / 2 } }));
    return out;
  }

  /** 工具铜变了（commit、uncommit、整体回滚）：丢掉障碍物缓存和工具铜的索引。固定障碍的索引不受影响。 */
  invalidateObs() {
    this._obsCache = null;
    this._autoObs = null;
    this._autoIdx = null;
  }

  /** 全部工具铜的障碍物，按网络加入的先后。 */
  autoObs() {
    if (!this._autoObs) {
      const list = [];
      for (const [net, cu] of this.auto) {
        const cached = this._paintCache.get(net);
        list.push(...(cached ? cached.obs : this.copperObs(net, cu)));
      }
      this._autoObs = list;
    }
    return this._autoObs;
  }

  /** 固定障碍 + 全部工具铜。 */
  allObs() {
    if (!this._obsCache) this._obsCache = [...this.fixedObs, ...this.autoObs()];
    return this._obsCache;
  }

  /** querySegment 用的两组障碍物：固定障碍的索引（建一次）、工具铜的索引。先后顺序同 allObs()。 */
  obsSources() {
    const fx = this._fixedIdx;
    if (!fx || fx.list !== this.fixedObs || fx.size !== this.fixedObs.length) {
      this._fixedIdx = new ObstacleIndex(this.fixedObs);
      this._fixedIdx.size = this.fixedObs.length;
    }
    if (!this._autoIdx) this._autoIdx = new ObstacleIndex(this.autoObs());
    return [this._fixedIdx, this._autoIdx];
  }

  /**
   * 获取某层的规划角色/走向/单段上限；规划未声明时，层 1 为 signal/any，层 2 默认为 gnd-priority 且沿板子长边方向（防止底层横竖交叉把地平面切成孤岛）。
   * 四层板的底层沿用同样的入口代价：实测换层更少；铺了整层铜的内层也是 gnd-priority。
   */
  layerConfig(L) {
    if (this.plan && this.plan.layers && this.plan.layers[L] && this.plan.layers[L].declared) {
      return this.plan.layers[L];
    }
    if (L === 2) {
      const longDir = (this.board && this.board.W >= this.board.H) ? 'h' : 'v';
      return { role: 'gnd-priority', direction: longDir, maxRunMil: null, declared: false };
    }
    const poured = L !== 1 && [...this.planes.values()].some((list) => list.includes(L));
    return { role: poured ? 'gnd-priority' : 'signal', direction: 'any', maxRunMil: null, declared: false };
  }

  /** 网络在某层的规划硬避让矩形列表。 */
  hardAvoidFor(net, layer) {
    if (!this.plan || !net || this.isGround(net)) return [];
    if (this._skipHardAvoidNet === net) return [];
    const list = this.plan.hardAvoidForNet(net, layer);
    if (this._skipHardAvoidId) return list.filter((x) => x.id !== this._skipHardAvoidId);
    return list;
  }

  /** 为某网络（或链段）生成 A* / costFactor 用的规划网格掩码（按需缓存）。 */
  planMasksFor(net, w, segRule = null) {
    const g = this.grid;
    const N = g.N;
    const netRule = (this.plan && this.plan.netRules && this.plan.netRules.get(net)) || null;
    const corridorRects = segRule && segRule.corridorRects && segRule.corridorRects.length
      ? segRule.corridorRects
      : (netRule ? netRule.corridorRects : []);
    const hard = this.copper.map((L) => this.hardAvoidFor(net, L).map((x) => x.rect));
    const soft = g.layers.map((L) => (this.plan && !this.isGround(net) ? this.plan.softAvoidForNet(net, L).map((x) => x.rect) : []));
    const any = (lists) => lists.some((x) => x.length);
    if (!corridorRects.length && !any(hard) && !any(soft)) {
      return { corridorMask: null, softAvoidMask: null, hardAvoidTrack: null, hardAvoidVia: null };
    }
    const skipTag = (this._skipHardAvoidNet === net || this._skipHardAvoidId)
      ? `|skip:${this._skipHardAvoidNet === net ? 'all' : this._skipHardAvoidId}`
      : '';
    const cacheKey = `${net}|${Math.round(w * 1000)}|${segRule ? `seg:${segRule.fromId}:${segRule.toId}` : 'net'}${skipTag}`;
    if (!skipTag && this._planMaskCache.has(cacheKey)) return this._planMaskCache.get(cacheKey);

    const fillRects = (arr, offset, rects, expand) => {
      for (const r of rects) {
        const { i1, i2, j1, j2 } = g.range(r.x1 - expand, r.y1 - expand, r.x2 + expand, r.y2 + expand);
        for (let j = j1; j <= j2; j += 1) {
          const row = offset + j * g.nx;
          for (let i = i1; i <= i2; i += 1) arr[row + i] = 1;
        }
      }
    };

    let corridorMask = null;
    if (corridorRects.length) {
      corridorMask = new Uint8Array(N);
      fillRects(corridorMask, 0, corridorRects, 0);
    }
    let softAvoidMask = null;
    if (any(soft)) {
      softAvoidMask = new Uint8Array(g.size);
      soft.forEach((rects, i) => fillRects(softAvoidMask, i * N, rects, w / 2));
    }
    let hardAvoidTrack = null;
    let hardAvoidVia = null;
    if (any(hard)) {
      hardAvoidTrack = new Uint8Array(g.size);
      hardAvoidVia = new Uint8Array(N);
      hard.forEach((rects, i) => {
        const L = this.copper[i];
        if (g.has(L)) fillRects(hardAvoidTrack, g.off(L), rects, w / 2);
        fillRects(hardAvoidVia, 0, rects, this.via.D / 2);
      });
    }

    const res = { corridorMask, softAvoidMask, hardAvoidTrack, hardAvoidVia };
    if (!skipTag) this._planMaskCache.set(cacheKey, res);
    return res;
  }

  /** 初始化局部过孔密度场（viaDensity）。 */
  initViaDensity() {
    const g = this.grid;
    const R = Number(this.p.viaDensityRadius) > 0 ? Number(this.p.viaDensityRadius) : 100;
    const rSteps = Math.ceil(R / g.step);
    const disk = [];
    for (let dj = -rSteps; dj <= rSteps; dj += 1) {
      for (let di = -rSteps; di <= rSteps; di += 1) {
        const dist = Math.hypot(di * g.step, dj * g.step);
        if (dist <= R + 1e-6) disk.push([di, dj, 1 - dist / (R + 1e-6)]);
      }
    }
    this._viaDisk = disk;
    this.viaDensity = new Float32Array(g.N);
    for (const o of this.fixedObs) {
      if (o.kind === 'via' && o.net && !this.isGround(o.net)) this._bumpViaDensity(o.shape.c, 1);
    }
    this._dedupStamp = new Uint32Array(g.size);
    this._dedupGen = 0;
  }

  _bumpViaDensity(at, sign) {
    const g = this.grid;
    const ci = Math.round(at[0] / g.step);
    const cj = Math.round(at[1] / g.step);
    const vd = this.viaDensity;
    for (const [di, dj, w] of this._viaDisk) {
      const ni = ci + di;
      const nj = cj + dj;
      if (ni < 0 || nj < 0 || ni >= g.nx || nj >= g.ny) continue;
      const idx = nj * g.nx + ni;
      const nv = vd[idx] + sign * w;
      vd[idx] = nv > 1e-6 ? nv : 0;
    }
  }

  _bumpNetViaDensity(net, cu, sign) {
    if (this.isGround(net)) return;
    for (const v of cu.vias) this._bumpViaDensity(v.at, sign);
  }

  // ---------------------------------------------------------------- PathFinder 协商拥挤场
  initNegotiation(pFac = 0, hFac = 1) {
    const N = this.grid.N;
    this.neg = {
      presentByWidth: new Map(),
      presentVia: new Uint16Array(N),
      histTrack: new Float32Array(this.grid.size),
      histVia: new Float32Array(N),
      active: new Set(),
      pFac,
      hFac
    };
  }

  endNegotiation() {
    this.neg = null;
  }

  ensurePresentWidth(w) {
    const wKey = Math.round(w * 1000) / 1000;
    this.width(wKey);
    if (!this.neg) return null;
    if (this.neg.presentByWidth.has(wKey)) return this.neg.presentByWidth.get(wKey);
    const arr = new Uint16Array(this.grid.size);
    this.neg.presentByWidth.set(wKey, arr);
    for (const net of this.neg.active) {
      const cu = this.auto.get(net);
      if (!cu) continue;
      const entry = this._netPaintEntry(net, cu);
      const cells = this._ensureWidthCells(entry, wKey);
      for (let i = 0; i < cells.length; i += 1) arr[cells[i]] += 1;
    }
    return arr;
  }

  _ensureWidthCells(entry, wKey) {
    let cells = entry.byWidth.get(wKey);
    if (cells) return cells;
    const g = this.grid;
    const e = this.width(wKey);
    const slack = Number(this.p.rasterSlack) || 0;
    const R = this.clearance + e.w / 2 - slack;
    const stamp = this._dedupStamp;
    const gen = ++this._dedupGen;
    const list = [];
    for (const o of entry.obs) {
      const m = rasterMargin(o.shape,R,g.step);
      for (const L of o.layers) {
        if (!g.has(L)) continue;
        const off = g.off(L);
        g.forEachNear(o.shape, R + m, (c) => {
          const k = off + c;
          if (stamp[k] !== gen) { stamp[k] = gen; list.push(k); }
        });
      }
    }
    cells = Int32Array.from(list);
    entry.byWidth.set(wKey, cells);
    return cells;
  }

  _ensureViaCells(entry) {
    if (entry.viaCells) return entry.viaCells;
    const g = this.grid;
    const R = this.clearance + this.via.D / 2;
    const stamp = this._dedupStamp;
    const gen = ++this._dedupGen;
    const list = [];
    for (const o of entry.obs) {
      g.forEachNear(o.shape, R + 0.01, (c) => {
        if (stamp[c] !== gen) { stamp[c] = gen; list.push(c); }
      });
    }
    entry.viaCells = Int32Array.from(list);
    return entry.viaCells;
  }

  negCommit(net, cu) {
    if (this.auto.has(net)) this.negUncommit(net);
    const copy = { tracks: [...cu.tracks], vias: [...cu.vias] };
    this.auto.set(net, copy);
    this.invalidateObs();
    this._paintCache.delete(net);
    const entry = this._netPaintEntry(net, copy);
    this._bumpNetViaDensity(net, copy, 1);
    if (!this.neg) {
      this.paint(net, copy);
      return;
    }
    this.neg.active.add(net);
    for (const [wKey, arr] of this.neg.presentByWidth) {
      const cells = this._ensureWidthCells(entry, wKey);
      for (let i = 0; i < cells.length; i += 1) arr[cells[i]] += 1;
    }
    const vCells = this._ensureViaCells(entry);
    const pv = this.neg.presentVia;
    for (let i = 0; i < vCells.length; i += 1) pv[vCells[i]] += 1;
  }

  negUncommit(net) {
    const cu = this.auto.get(net);
    if (!cu) return null;
    const entry = this._netPaintEntry(net, cu);
    this._bumpNetViaDensity(net, cu, -1);
    if (this.neg && this.neg.active.has(net)) {
      this.neg.active.delete(net);
      for (const [wKey, arr] of this.neg.presentByWidth) {
        const cells = this._ensureWidthCells(entry, wKey);
        for (let i = 0; i < cells.length; i += 1) if (arr[cells[i]] > 0) arr[cells[i]] -= 1;
      }
      const vCells = this._ensureViaCells(entry);
      const pv = this.neg.presentVia;
      for (let i = 0; i < vCells.length; i += 1) if (pv[vCells[i]] > 0) pv[vCells[i]] -= 1;
    }
    this.auto.delete(net);
    this.invalidateObs();
    this._paintCache.delete(net);
    if (!this.neg) this.rebuildLive();
    return cu;
  }

  /** 对单个冲突几何区域累加 PathFinder 历史代价（上限 historyMax）。 */
  negBumpShapeHistory(shape, layers, radius, inc) {
    if (!this.neg) return;
    const g = this.grid;
    const hMax = Number(this.p.historyMax) || 12;
    const ht = this.neg.histTrack;
    const hv = this.neg.histVia;
    const stamp = this._dedupStamp;
    const gen = ++this._dedupGen;
    for (const L of layers) {
      if (!g.has(L)) continue;
      const off = g.off(L);
      g.forEachNear(shape, radius, (c) => {
        const k = off + c;
        if (stamp[k] !== gen) {
          stamp[k] = gen;
          const nv = ht[k] + inc;
          ht[k] = nv < hMax ? nv : hMax;
        }
      });
    }
    const genV = ++this._dedupGen;
    g.forEachNear(shape, radius + this.via.D / 2, (c) => {
      if (stamp[c] !== genV) {
        stamp[c] = genV;
        const nv = hv[c] + inc;
        hv[c] = nv < hMax ? nv : hMax;
      }
    });
  }

  /** 获取或生成某网络工具铜的栅格化缓存，拆线重建 live 表时避免重复做几何距离计算。 */
  _netPaintEntry(net, cu) {
    let entry = this._paintCache.get(net);
    if (!entry) {
      entry = { obs: this.copperObs(net, cu), byWidth: new Map(), viaCells: null };
      this._paintCache.set(net, entry);
    }
    return entry;
  }

  _paintEntryInto(entry, code) {
    const gnd = this.gndCode;
    for (const [wKey, e] of this.widths) {
      const cells = this._ensureWidthCells(entry, wKey);
      const live = e.live;
      for (let i = 0; i < cells.length; i += 1) mark(live, cells[i], code, gnd);
    }
    const vCells = this._ensureViaCells(entry);
    const vLive = this.via.live;
    for (let i = 0; i < vCells.length; i += 1) mark(vLive, vCells[i], code, gnd);
  }

  /** 把一个网络的工具铜画进全部 live 表。 */
  paint(net, cu) {
    const code = this.codeOf(net);
    const entry = this._netPaintEntry(net, cu);
    this._paintEntryInto(entry, code);
  }

  /** 返回指定已布网络在给定线宽下占用的走线格与过孔格（含 MULTI 重叠格），供二次拆线软搜索严格避开该网络。 */
  avoidSetsFor(net, w) {
    const cu = this.auto.get(net);
    if (!cu) return null;
    const wKey = Math.round(w * 1000) / 1000;
    this.width(wKey);
    const entry = this._netPaintEntry(net, cu);
    const tCells = this._ensureWidthCells(entry, wKey);
    const vCells = this._ensureViaCells(entry);
    return { track: new Set(tCells), via: new Set(vCells) };
  }

  paintVia(o, code) {
    const g = this.grid;
    const R = this.clearance + this.via.D / 2;
    g.forEachNear(o.shape, R + 0.01, (c) => mark(this.via.live, c, code, this.gndCode));
  }

  commit(net, cu) {
    const cur = this.auto.get(net) || { tracks: [], vias: [] };
    if (this.auto.has(net)) {
      this._bumpNetViaDensity(net, cur, -1);
    }
    cur.tracks.push(...cu.tracks);
    cur.vias.push(...cu.vias);
    this.auto.set(net, cur);
    this.invalidateObs();
    this._paintCache.delete(net);
    this._bumpNetViaDensity(net, cur, 1);
    this.paint(net, cur);
  }

  /** 拆掉一个网络的工具铜，live 表从 fixed 重建。 */
  uncommit(net) {
    if (!this.auto.has(net)) return null;
    const cu = this.auto.get(net);
    this._bumpNetViaDensity(net, cu, -1);
    this.auto.delete(net);
    this.invalidateObs();
    this._paintCache.delete(net);
    this.rebuildLive();
    return cu;
  }

  rebuildLive() {
    for (const e of this.widths.values()) e.live.set(e.fixed);
    this.via.live.set(this.via.fixed);
    this.viaDensity.fill(0);
    for (const o of this.fixedObs) {
      if (o.kind === 'via' && o.net && !this.isGround(o.net)) this._bumpViaDensity(o.shape.c, 1);
    }
    for (const [net, cu] of this.auto) {
      const entry = this._netPaintEntry(net, cu);
      this._bumpNetViaDensity(net, cu, 1);
      this._paintEntryInto(entry, this.codeOf(net));
    }
  }

  // ---------------------------------------------------------------- 查询
  /** 只对照固定障碍 + 规划硬避让区做真实几何检查（协商阶段拉直用，忽略可协商网络暂时重叠）。 */
  checkFixed(net, layer, a, b, width) {
    const [fixed] = this.obsSources();
    const bad = querySegment(fixed, { layer, net, a, b, width }, this.clearance, { board: this.board, edgeClearance: this.edgeClearance, isGround: this.isGround });
    const ha = this.hardAvoidFor(net, layer);
    for (const h of ha) {
      if (G.copperSegHitsRect(a, b, width, h.rect)) {
        bad.push({ obstacle: { id: `plan-avoid ${h.id}`, kind: 'plan_avoid', net: null }, distance: -1 });
      }
    }
    return bad;
  }

  /** 局部协商（respectLive）用：检查固定障碍 + 冻结工具网 + 规划硬避让区（忽略当前活跃协商网络）。 */
  checkFixedAndFrozen(net, layer, a, b, width) {
    const bad = this.check(net, layer, a, b, width);
    if (!this.neg) return bad;
    const active = this.neg.active;
    return bad.filter((hit) => !(hit.obstacle && hit.obstacle.auto && active.has(hit.obstacle.net)));
  }

  /** 线段按真实几何是否合规（间距、板边、禁布区、规划硬避让区）。返回违规列表。 */
  check(net, layer, a, b, width, extra = null) {
    // 用网格哈希索引取附近的障碍物，extra 接在最后（顺序同 [...allObs(), ...extra]），不再每次拼一个新数组
    const [fixed, auto] = this.obsSources();
    const bad = querySegment(fixed, { layer, net, a, b, width }, this.clearance, { board: this.board, edgeClearance: this.edgeClearance, isGround: this.isGround, then: extra ? [auto, extra] : [auto] });
    const ha = this.hardAvoidFor(net, layer);
    for (const h of ha) {
      if (G.copperSegHitsRect(a, b, width, h.rect)) {
        bad.push({ obstacle: { id: `plan-avoid ${h.id}`, kind: 'plan_avoid', net: null }, distance: -1 });
      }
    }
    return bad;
  }

  /** 过孔按真实几何是否合规：各层间距、板边、禁布区、规划硬避让区、不压焊盘、离同网络焊盘边缘 ≥ sameNetViaToPad。 */
  checkVia(net, at, extra = null) {
    const D = this.via.D;
    const bad = [];
    for (const L of this.copper) bad.push(...this.check(net, L, at, at, D, extra));
    for (const o of this.padObs) {
      const gap = pointShapeDist(at, o.shape) - D / 2;
      if (gap < -1e-6 || (o.net === net && gap < this.p.sameNetViaToPad - 1e-6)) {
        bad.push({ obstacle: { id: o.id, kind: 'pad', net: o.net, ref: o.ref }, distance: gap });
      }
    }
    return bad;
  }

  /** 新孔到同网络的孔 o 至少要隔的圆心距。 */
  holePitch(o) {
    return ((o?.drill || this.via.drill) + this.via.drill) / 2 + holeClearance(this.rules);
  }

  /** 离这些孔太近、不能再打孔的格子，叠加在 mask 上。 */
  banHoles(vias, mask = null) {
    if (!vias.length) return mask;
    const out = mask ? mask.slice() : new Uint8Array(this.grid.N);
    for (const o of vias) this.grid.forEachNear({ type: 'circle', c: o.shape.c, r: 0 }, this.holePitch(o) - 0.01, (c) => { out[c] = 1; });
    return out;
  }

  /** 同网络的铜里孔壁相距太近的两个孔。 */
  closeHoles(copper) {
    const vias = copper.filter((o) => o.kind === 'via');
    for (let i = 0; i < vias.length; i += 1) for (let j = 0; j < i; j += 1) {
      const a = vias[i]; const b = vias[j];
      if ((a.auto || b.auto) && G.dist(a.shape.c, b.shape.c) < ((a.drill + b.drill) / 2 + holeClearance(this.rules)) - 0.01) return [a, b];
    }
    return null;
  }

  /** 一个网络的全部铜（固定 + 工具 + 额外），drc-lite 障碍物格式。内层整层铺铜也算一块铜，打到它的孔自然连在一起。 */
  netCopper(net, extra = []) {
    const fixed = this.fixedObs.filter((o) => o.net === net && COPPER.has(o.kind));
    const auto = this.auto.has(net) ? this.copperObs(net, this.auto.get(net)) : [];
    return [...fixed, ...auto, ...extra, ...(this.isGround(net) ? [] : this.planeObs(net))];
  }

  planeObs(net) {
    const layers = this.planes.get(net);
    if (!layers) return [];
    const { W, H } = this.board;
    return [{ id: `plane ${net}`, kind: 'plane', net, layers, contact: this.planeContacts.get(net), shape: { type: 'poly', points: [[0, 0], [W, 0], [W, H], [0, H]] } }];
  }

  /**
   * 拐角约束用的“臂”：同网络、同层的线段端点 → 从端点指向线段另一端的单位向量列表。
   * @returns {Map<string, number[][]>}
   */
  arms(copper) {
    const m = new Map();
    for (const o of copper) {
      if (o.kind !== 'track') continue;
      const { a, b } = o.shape;
      const len = G.dist(a, b);
      if (len < 1e-9) continue;
      for (const [p, q] of [[a, b], [b, a]]) {
        const k = `${o.layers[0]}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push([(q[0] - p[0]) / len, (q[1] - p[1]) / len]);
      }
    }
    return m;
  }

  /**
   * 端点的方向约束（八位掩码，第 d 位为 1 表示允许）：
   *   source：从这一点出发的第一步方向；target：到达这一点时的移动方向。
   * 只有一条臂（恰好是一条线段的端点）时才有约束：新走线与它的夹角 ≥ 135°（WL-RTE-010）；落在同网络焊盘里的点豁免。
   */
  maskAt(arms, padsOnLayer, layer, p, role) {
    const list = arms.get(`${layer}|${p[0].toFixed(3)},${p[1].toFixed(3)}`);
    if (!list || list.length !== 1) return 0xff;
    if (padsOnLayer.some((pd) => G.pointInRect(p, pd.rect, 0.01))) return 0xff;
    const a = list[0];
    let mask = 0;
    for (let d = 0; d < 8; d += 1) {
      const u = unitDir(d);
      const dot = u[0] * a[0] + u[1] * a[1];
      if (role === 'source' ? dot <= COS135 + 1e-6 : dot >= -COS135 - 1e-6) mask |= 1 << d;
    }
    return mask;
  }

  /**
   * 一组铜（一个或多个岛）上可以作为起点 / 终点的格子。
   * 焊盘与过孔优先于走线中段；落在走线中段（形成 T 形接头）按 o.teeCost 加罚。
   * @param {object[]} copper 同网络的铜（障碍物格式）
   * @param {{net, w, wn, layers: number[], role, neckAll: boolean, arms, teeCost?: number}} o
   * @returns {Array<{L, c, mask, cost, stub: null|{T, P, d, len, width, pad}, pad?, isTee?: boolean, at}>}
   */
  terminals(copper, o) {
    const busy = new Set();
    if (!o.padOnly && !o.allowBusy && copper.some((x) => x.kind === 'pad' && Math.min(x.w, x.h) < o.w)) {
      const attached = this.attachedPads(copper);
      for (const x of copper) {
        const id = `${x.ref}.${x.num}`;
        if (x.kind === 'pad' && Math.min(x.w, x.h) < o.w && attached.has(id)) busy.add(id);
      }
    }
    return this.terminalsOf(copper, o, busy);
  }

  /** copper 中已有同网络走线端点或过孔落在里面的焊盘（"位号.焊盘号"）。 */
  attachedPads(copper) {
    const out = new Set();
    const pts = [];
    for (const x of copper) {
      if (x.kind === 'track') pts.push({ p: x.shape.a, layers: x.layers }, { p: x.shape.b, layers: x.layers });
      else if (x.kind === 'via') pts.push({ p: x.shape.c, layers: this.copper });
    }
    for (const x of copper) {
      if (x.kind !== 'pad') continue;
      if (pts.some((q) => q.layers.some((L) => x.layers.includes(L)) && pointInPoly(q.p, x.shape.points))) out.add(`${x.ref}.${x.num}`);
    }
    return out;
  }

  terminalsOf(copper, o, busy = new Set()) {
    const g = this.grid;
    const code = this.codeOf(o.net);
    const ground = this.isGround(o.net);
    const wEntry = this.width(o.w);
    const tab = o.useFixed ? wEntry.fixed : wEntry.live;
    const hardAvoidTrack = o.hardAvoidTrack || null;
    const avoidTrack = o.avoidTrack || null;
    const cellLegal = (off, c) => {
      const k = off + c;
      if (!passable(tab[k], code, ground)) return false;
      if (hardAvoidTrack && hardAvoidTrack[k]) return false;
      if (avoidTrack && avoidTrack.has(k)) return false;
      return true;
    };
    const layerEntry = (L) => (o.role === 'source' && o.layerEntryCost ? (o.layerEntryCost[L] || 0) : 0);
    const teeCost = Number(o.teeCost) > 0 ? Number(o.teeCost) : 0;
    const byKey = new Map();
    const pads = copper.filter((x) => x.kind === 'pad');
    const vias = o.padOnly ? [] : copper.filter((x) => x.kind === 'via');
    const tracks = o.padOnly ? [] : copper.filter((x) => x.kind === 'track');
    const padRefs = pads.map((x) => this.ctx.parts.get(x.ref)?.pads.find((p) => p.num === x.num)).filter(Boolean);
    const allNetPads = this.ctx.pads.filter((q) => q.net === o.net);
    // 落在比线窄的同网络焊盘里的点（收窄段在焊盘里的那一头、焊盘里的导热过孔）不作端点：
    // 从这里以全宽出线，走线端点就落在窄焊盘里（WL-RTE-009）。窄焊盘只能经收窄引出段进出
    const narrowPads = allNetPads.filter((q) => Math.min(q.w, q.h) < o.w - 1e-9);
    const inNarrow = (L, p) => narrowPads.some((q) => q.layers.includes(L) && G.pointInRect(p, q.rect, 0.01));
    const inAnyPad = (L, p) => allNetPads.some((q) => q.layers.includes(L) && G.pointInRect(p, q.rect, 0.01));
    const onAnyVia = (p) => vias.some((v) => G.dist(p, v.shape.c) <= (v.diameter || this.via.D) / 2 + 0.01);
    const push = (t) => {
      const k = `${t.L}:${t.c}`;
      const prev = byKey.get(k);
      if (!prev || t.cost < prev.cost - 1e-9 || (Math.abs(t.cost - prev.cost) <= 1e-9 && !t.isTee && prev.isTee)) {
        byKey.set(k, t);
      }
    };

    // 1. 焊盘端点优先（焊盘向内缩进半个线宽的区域均可作为落点，偏差在范围内时直线进焊盘；无格点时退回 0.5 mil）
    for (const x of pads) {
      const narrow = Math.min(x.w, x.h);
      const id = `${x.ref}.${x.num}`;
      const restore = this.repair?.landings.get(id) === o.w && this.repair.widths.get(o.net) === o.w;
      if ((o.w > narrow + 1e-9 && !restore) || busy.has(id)) continue;
      const b = shapeBBox(x.shape);
      const { i1, i2, j1, j2 } = g.range(b.x1, b.y1, b.x2, b.y2);
      const ctr = x.center || shapeCenterOf(x.shape);
      for (const L of x.layers) {
        if (!o.layers.includes(L)) continue;
        const off = g.off(L);
        const entryCost = layerEntry(L);
        const inset = Math.max(0.5, o.w / 2);
        const widePts = [];
        const edgePts = [];
        for (let j = j1; j <= j2; j += 1) {
          for (let i = i1; i <= i2; i += 1) {
            const c = g.cell(i, j);
            const p = [i * g.step, j * g.step];
            const inWide = insidePad(p, x.shape, inset);
            if (!inWide && !insidePad(p, x.shape, 0.5)) continue;
            if (!cellLegal(off, c)) continue;
            if (inWide) widePts.push({ c, p, edge: false });
            else edgePts.push({ c, p, edge: true });
          }
        }
        // 优先把“焊盘向内缩进半个线宽”的格点作为终点（偏差在范围内直线进焊盘、铜皮不出界）；
        // 仅在 0.5 mil 内缘的格点保留作紧密封装出线兜底（加足够高的边缘偏置 40，宽裕焊盘不会为省十几 mil 而挂到焊盘角上）
        const chosen = widePts.length ? [...widePts, ...edgePts] : edgePts;
        for (const { c, p, edge } of chosen) {
          push({ L, c, mask: 0xff, cost: entryCost + (edge && widePts.length ? 40 : 0) + 0.01 * G.dist(p, ctr), stub: null, at: p, pad: `${x.ref}.${x.num}`, isTee: false });
        }
      }
    }

    // 2. 过孔端点（不在焊盘内、不算走线中段 T 形接头）
    for (const x of vias) {
      for (const L of x.layers) {
        if (!o.layers.includes(L)) continue;
        const off = g.off(L);
        const onLayerPads = padRefs.filter((p) => p.layers.includes(L));
        const c = g.cellAt(x.shape.c, 0.25);
        if (c < 0 || !cellLegal(off, c) || inNarrow(L, x.shape.c)) continue;
        push({ L, c, mask: this.maskAt(o.arms, onLayerPads, L, x.shape.c, o.role), cost: layerEntry(L), stub: null, at: x.shape.c, isTee: false });
      }
    }

    // 3. 走线端点与中段：开放端头（例如功能块端口锚点，仅 1 条臂且不在其他段中段）不加 T 罚分；走线中段或已有拐点处加罚 teeCost
    for (const x of tracks) {
      for (const L of x.layers) {
        if (!o.layers.includes(L)) continue;
        const off = g.off(L);
        const onLayerPads = padRefs.filter((p) => p.layers.includes(L));
        const { a, b } = x.shape;
        const bb = G.rectOfPoints([a, b]);
        const { i1, i2, j1, j2 } = g.range(bb.x1 - 0.3, bb.y1 - 0.3, bb.x2 + 0.3, bb.y2 + 0.3);
        for (let j = j1; j <= j2; j += 1) {
          for (let i = i1; i <= i2; i += 1) {
            const p = [i * g.step, j * g.step];
            if (G.pointSegDist(p, a, b) > 0.25) continue;
            if (inNarrow(L, p)) continue;
            const c = g.cell(i, j);
            if (!cellLegal(off, c)) continue;
            const armList = o.arms && o.arms.get(`${L}|${p[0].toFixed(3)},${p[1].toFixed(3)}`);
            const atSegEnd = G.dist(p, a) <= 0.25 || G.dist(p, b) <= 0.25;
            const isOpenEnd = atSegEnd && armList && armList.length === 1
              && !tracks.some((other) => other !== x && other.layers.includes(L) && G.pointOnSegmentInterior(p, other.shape.a, other.shape.b, 0.5));
            const isTee = !isOpenEnd && !inAnyPad(L, p) && !onAnyVia(p);
            push({ L, c, mask: this.maskAt(o.arms, onLayerPads, L, p, o.role), cost: layerEntry(L) + (isTee ? teeCost : 0), stub: null, at: p, isTee });
          }
        }
      }
    }

    // 4. 收窄引出段：焊盘比线窄（WL-RTE-009），或焊盘里没有能以全宽走的格子，或调用方要求全部焊盘都试
    const out = [...byKey.values()];
    if (o.wn && o.wn < o.w) {
      const direct = new Set(out.filter((t) => t.pad).map((t) => t.pad));
      for (const x of pads) {
        const narrow = Math.min(x.w, x.h);
        if (busy.has(`${x.ref}.${x.num}`)) continue;
        if (!o.neckAll && o.w <= narrow + 1e-9 && direct.has(`${x.ref}.${x.num}`)) continue;
        const supply = this.ctx.powerUp.has(o.net) && narrow < o.w;
        const wn = supply ? Math.max(o.wn,narrow) : o.wn;
        const stubs = this.stubs(x,{...o,wn,supply});
        for (const s of stubs) push({ L: s.L, c: s.c, mask: s.mask, cost: layerEntry(s.L) + s.len * (1 + this.p.cost.neck), stub: s, at: s.P, isTee: false });
        if (supply && stubs.length && o.layers.length>1 && !this.plan?.avoid?.length) {
          const s = stubs[Math.floor(stubs.length/2)];
          const others = o.layers.filter(L => L!==s.L && cellLegal(g.off(L),s.c));
          if (!others.length) continue;
          // 容不下全宽转弯时，在颈缩末端换层。孔心沿出线方向微调，另一层的端点必须仍在孔盘内。
          const stub = this.neckVia(s,o.net,o.role,stubs.length>1);
          if (stub) for (const L of others) push({L,c:s.c,mask:255,cost:layerEntry(L)+this.p.cost.via+stub.len*(1+this.p.cost.neck),
            stub,at:s.P,isTee:false});
        }
      }
      return [...byKey.values()];
    }
    return out;
  }

  /**
   * 收窄引出段：从焊盘里的格点 T 沿 8 个方向直线出去，长度 ≤ min(neckLength, 焊盘长边)，
   * 线宽 wn 能走、到达第一个全宽能走的格点 P 为止；T→P 要按真实几何复核通过。
   */
  stubs(x, o) {
    const g = this.grid;
    const code = this.codeOf(o.net);
    const ground = this.isGround(o.net);
    const narrowW = this.width(o.wn);
    const fullW = this.width(o.w);
    const narrowTab = o.useFixed ? narrowW.fixed : narrowW.live;
    const fullTab = o.useFixed ? fullW.fixed : fullW.live;
    const hardAvoidTrack = o.hardAvoidTrack || null;
    const avoidTrack = o.avoidTrack || null;
    const Lmax = Math.min(this.p.neckLength, o.supply ? 40 : Math.max(x.w, x.h));
    const res = new Map();
    const b = shapeBBox(x.shape);
    const { i1, i2, j1, j2 } = g.range(b.x1, b.y1, b.x2, b.y2);
    const inset = Math.max(0.5, o.wn / 2);
    for (const L of x.layers) {
      if (!o.layers.includes(L)) continue;
      const off = g.off(L);
      const padCells = [];
      for (const ins of [inset, 0.5]) {
        for (let j = j1; j <= j2; j += 1) {
          for (let i = i1; i <= i2; i += 1) {
            const T = [i * g.step, j * g.step];
            if (!insidePad(T, x.shape, ins)) continue;
            const k0 = off + g.cell(i, j);
            if (!passable(narrowTab[k0], code, ground)) continue;
            if (hardAvoidTrack && hardAvoidTrack[k0]) continue;
            padCells.push([i, j, T]);
          }
        }
        if (padCells.length > 0 || ins <= 0.5 + 1e-9) break;
      }
      for (const [i, j, T] of padCells) {
          for (let d = 0; d < 8; d += 1) {
            const stepLen = d & 1 ? g.step * Math.SQRT2 : g.step;
            for (let k = 1; k * stepLen <= Lmax + 1e-9; k += 1) {
              const ii = i + DX[d] * k; const jj = j + DY[d] * k;
              if (!g.inBounds(ii, jj)) break;
              const c = g.cell(ii, jj);
              const kc = off + c;
              if (!passable(narrowTab[kc], code, ground)) break;
              if (hardAvoidTrack && hardAvoidTrack[kc]) break;
              if (avoidTrack && avoidTrack.has(kc)) break;
              const P = [ii * g.step, jj * g.step];
              if (insidePad(P, x.shape, 0)) continue;
              if (!passable(fullTab[kc], code, ground)) continue;
              const len = k * stepLen;
              const key = `${L}:${c}`;
              const prev = res.get(key);
              if (prev && prev.len <= len) {
                if (o.supply) continue;
                break;
              }
              const A = o.role === 'source' ? T : P; const B = o.role === 'source' ? P : T;
              const chk = o.useFixed ? this.checkFixed(o.net, L, A, B, o.wn) : this.check(o.net, L, A, B, o.wn);
              if (chk.length) break;
              // 起点：沿 d 继续，转弯不超过 45°；终点：到达 P 时的方向与 P→T（d 的反向）相差不超过 45°
              const dd = o.role === 'source' ? d : (d + 4) % 8;
              const mask = (1 << dd) | (1 << ((dd + 1) % 8)) | (1 << ((dd + 7) % 8));
              res.set(key, { L, c, T, P, d: dd, len, width: o.wn, pad: `${x.ref}.${x.num}`, mask });
              // 密脚并排出线时，第一个全宽点可能挡住相邻引脚，允许再直走几格。
              if (!o.supply) break;
            }
          }
      }
    }
    return [...res.values()];
  }
}

function shapeCenterOf(shape) {
  const pts = shape.points;
  return [pts.reduce((a, q) => a + q[0], 0) / pts.length, pts.reduce((a, q) => a + q[1], 0) / pts.length];
}

/** 点在焊盘（旋转矩形）内，并离边至少 inset。 */
export function insidePad(p, shape, inset) {
  if (!pointInPoly(p, shape.points)) return false;
  if (inset <= 0) return true;
  const pts = shape.points;
  for (let i = 0; i < pts.length; i += 1) if (G.pointSegDist(p, pts[i], pts[(i + 1) % pts.length]) < inset) return false;
  return true;
}

export { FREE, MULTI, HARD, HARD_GND, passable, pointShapeDist };
