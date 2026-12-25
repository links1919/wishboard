// 把 design.json、--geometry 输出和 meta.layout 整理成规则共用的数据模型。
import * as G from '../geom/index.js';
import { clearanceBox } from './dfm.js';
import { WHOLE_BOARD_SHORT } from './power-nets.js';
import { copperLayers } from '../geom/layers.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** 官方 pcb.rules 的默认值（官方 eprj3 Skill docs/ai-layout.md、scripts/lib/drc.js DEFAULTS）。 */
export const PCB_RULE_DEFAULTS = { clearance: 10, trackWidth: 8, edgeClearance: 12, minDrill: 12, minRing: 4, minAngle: 45 };

export function isNC(net) {
  return net === null || net === undefined || net === '' || /^NC$/i.test(String(net));
}

/** 位号 H1、H2… 既可能是安装孔，也常被用作排针（Header）。只有 ≤ 1 个引脚、或型号写明是孔/螺丝孔时才当安装孔。 */
function holeLike(part) {
  const pins = part && part.pins && typeof part.pins === 'object' ? Object.keys(part.pins).length : 0;
  if (/mount|hole|screw|安装孔|螺丝|螺孔/i.test(String(part.ic || ''))) return true;
  return pins <= 1;
}

/** 按位号前缀和型号给器件分类。meta.layout.connectors 中声明的器件按声明归为连接器或开关。 */
export function classify(part) {
  const id = String(part.id || '');
  const ic = String(part.ic || '');
  if (/^MH\d+$/i.test(id) || (/^H\d+$/i.test(id) && holeLike(part))) return 'mountingHole';
  if (Object.keys(part.pins || {}).length === 2 && /^(?:\d+(?:\.\d+)?|\.\d+)\s*[pnuµμmkM]?H$/u.test(String(part.value ?? '').trim())) return 'inductor';
  if (/^TP\d+/i.test(id)) return 'testPoint';
  if (/^(J|CN|CON|USB)\d+/i.test(id)) return 'connector';
  if (/^(SW|KEY|BTN|BUTTON|S)\d+/i.test(id)) return 'switch';
  if (/^(X|Y|XTAL|OSC)\d+/i.test(id) || /crystal|晶振|xtal|resonator/i.test(ic)) return 'crystal';
  if (/^(U|IC)\d+/i.test(id)) return 'ic';
  if (/^(Q|VT)\d+/i.test(id)) return 'transistor';
  if (/^(RN|RA)\d+/i.test(id)) return 'resistorArray';
  if (/^R\d+/i.test(id)) return 'resistor';
  if (/^C\d+/i.test(id)) return 'capacitor';
  if (/^L\d+/i.test(id)) return 'inductor';
  if (/^FB\d+/i.test(id)) return 'ferrite';
  if (/^(D|LED|VD|ZD|TVS)\d+/i.test(id)) return 'diode';
  if (/^(F|FU|PTC)\d+/i.test(id)) return 'fuse';
  return 'other';
}

export const HEADER_NAME = /HDR|PIN[-_ ]?HEADER|BOARD[-_ ]?TO[-_ ]?BOARD|BTB|排针|排母|插针/i;

/**
 * 排针、板对板插针（header 类）：型号像排针、并且是 2.54 mm（100 mil）间距的通孔器件。
 * 只在 kind 为 other 时判断；需要焊盘几何（要看间距和通孔），没有 geometry 时一律不推断。
 * header 只豁免 WL-OUT-003 的板边距离，不当作对外连接器（不进 WL-MECH-001/004）。
 */
export function isHeaderPart(part) {
  if (!part || part.kind !== 'other' || !HEADER_NAME.test(String(part.ic || ''))) return false;
  const tht = (part.pads || []).filter((p) => p.tht === true);
  if (tht.length < 2) return false;
  let min = Infinity;
  for (let i = 0; i < tht.length; i += 1) {
    for (let j = i + 1; j < tht.length; j += 1) min = Math.min(min, G.dist(tht[i].at, tht[j].at));
  }
  return min >= 96 && min <= 104;
}

/** 带 PCB 天线或陶瓷天线的模组（按型号推断）。 */
export function isAntennaModule(part) {
  return /ESP32[-_ ]?\w*[-_ ]?(MINI|WROOM|WROVER|SOLO)|ESP-?(12|07|01|C3-\d|WROOM)|ESP8266-?\d*[-_ ]?MOD|WROOM|WROVER|MINI-1|BL-?602|W800|E7[0-9]-|NRF52\w*[-_ ]?MOD|RA-0[12]|HC-0[56]|CC2530.*MOD/i.test(String(part.ic || ''));
}

function holeOf(pad) {
  if (pad.hole === undefined || pad.hole === null) return pad.hole;
  if (typeof pad.hole === 'number') return pad.hole > 0 ? pad.hole : null;
  if (isObj(pad.hole)) {
    const w = Number(pad.hole.width) || Number(pad.hole.diameter) || 0;
    return w > 0 ? w : null;
  }
  return null;
}

function normLayout(meta) {
  const raw = isObj(meta) && isObj(meta.layout) ? meta.layout : null;
  const L = raw || {};
  const classes = isObj(L.classes) ? L.classes : {};
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  const mounting = isObj(L.mounting) ? L.mounting : {};
  return {
    declared: !!raw,
    raw: L,
    mounting: {
      declared: isObj(L.mounting),
      screw: mounting.screw ? String(mounting.screw).toUpperCase() : null,
      count: Number.isFinite(Number(mounting.count)) && mounting.count !== undefined ? Number(mounting.count) : null,
      type: mounting.type === 'isolated' ? 'isolated' : 'grounded',
      typeDeclared: mounting.type === 'isolated' || mounting.type === 'grounded',
      // 默认不带垫圈（作者经验 E14：M3 螺钉 + 铜柱，不用垫圈）；只有声明 washer: true 才按垫圈外径算禁布半径
      washer: mounting.washer === true,
      screwSource: mounting.screwSource ? String(mounting.screwSource) : null
    },
    connectors: Array.isArray(L.connectors) ? L.connectors.filter((c) => isObj(c) && c.ref) : [],
    flow: Array.isArray(L.flow) ? L.flow.map(String) : null,
    powerPaths: Array.isArray(L.powerPaths) ? L.powerPaths.filter((p) => isObj(p) && p.net) : [],
    sensitiveNets: Array.isArray(L.sensitiveNets) ? L.sensitiveNets.map(String) : null,
    classes: {
      declared: isObj(L.classes),
      hot: list(classes.hot),
      noisy: list(classes.noisy),
      sensitive: list(classes.sensitive),
      heatSensitive: list(classes.heatSensitive),
      protection: list(classes.protection),
      shielded: list(classes.shielded),
      hasKey: (k) => Array.isArray(classes[k])
    },
    keepouts: (Array.isArray(L.keepouts) ? L.keepouts : []).filter((k) => isObj(k) && Array.isArray(k.rect) && k.rect.length === 4)
      .map((k, i) => ({
        id: k.id || `keepouts[${i}]`,
        kind: String(k.kind || 'generic'),
        ref: k.ref || null,
        rect: G.rect(...k.rect.map(Number)),
        polygon: Array.isArray(k.polygon) && k.polygon.length >= 3 ? k.polygon.map((p) => [Number(p[0]), Number(p[1])]) : null,
        layers: Array.isArray(k.layers) ? k.layers.map(Number) : 'all',
        prohibit: Array.isArray(k.prohibit) ? k.prohibit.map((p) => String(p).toUpperCase()) : ['COPPER', 'TRACK', 'VIA', 'COMPONENT'],
        keepGround: k.keepGround === true,
        reason: k.reason || null,
        source: k.source || null
      })),
    pours: (Array.isArray(L.pours) ? L.pours : []).filter((p) => isObj(p) && p.net && Array.isArray(p.outline) && p.outline.length === 4)
      .map((p) => ({
        net: String(p.net),
        layers: Array.isArray(p.layers) ? p.layers.map(Number) : [Number(p.layer) || 1],
        rect: G.rect(...p.outline.map(Number)),
        ...(p.polygon && { polygon: p.polygon }),
        neck: Number(p.neck_mil) > 0 ? Number(p.neck_mil) : null
      })),
    stitchingPitch: isObj(L.stitching) && Number(L.stitching.pitch_mil) > 0 ? Number(L.stitching.pitch_mil) : 200,
    // 同网络过孔边缘到焊盘边缘的下限（WL-RTE-007）。WishBoard 默认值 6 mil，待按嘉立创工艺核实。
    sameNetViaToPad: Number(L.sameNetViaToPad_mil) > 0 ? Number(L.sameNetViaToPad_mil) : 6,
    sameNetViaToPadDeclared: Number(L.sameNetViaToPad_mil) > 0,
    // 45° 斜线段长度上限（WL-RTE-014，作者布线经验 E9）。WishBoard 默认值 50 mil，待校准；支持 meta.layout.diagMax 或 diagMax_mil 覆盖。
    diagMax: Number(L.diagMax) > 0 ? Number(L.diagMax) : (Number(L.diagMax_mil) > 0 ? Number(L.diagMax_mil) : 50),
    diagMaxDeclared: Number(L.diagMax) > 0 || Number(L.diagMax_mil) > 0,
    diagMaxKey: Number(L.diagMax) > 0 ? 'meta.layout.diagMax' : (Number(L.diagMax_mil) > 0 ? 'meta.layout.diagMax_mil' : null),
    // 短跳线换层长度上限（WL-RTE-015，作者布线经验 E11）。WishBoard 默认值 300 mil，待校准；支持 meta.layout.jumpMax 或 jumpMax_mil 覆盖。
    jumpMax: Number(L.jumpMax) > 0 ? Number(L.jumpMax) : (Number(L.jumpMax_mil) > 0 ? Number(L.jumpMax_mil) : 300),
    jumpMaxDeclared: Number(L.jumpMax) > 0 || Number(L.jumpMax_mil) > 0,
    jumpMaxKey: Number(L.jumpMax) > 0 ? 'meta.layout.jumpMax' : (Number(L.jumpMax_mil) > 0 ? 'meta.layout.jumpMax_mil' : null),
    // 无源件整齐摆放阈值（WL-PART-005～007，作者布线经验 E10）。全部为 WishBoard 默认值，待校准；支持 meta.layout.passiveAlign.*（或 meta.layout.*）覆盖。
    passiveAlign: (() => {
      const pa = isObj(L.passiveAlign) ? L.passiveAlign : {};
      const opt = (k1, k2, def, allowZero = false) => {
        const ok = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && (allowZero ? Number(v) >= 0 : Number(v) > 0);
        for (const [obj, pre] of [[pa, 'meta.layout.passiveAlign'], [L, 'meta.layout']]) {
          if (ok(obj[k1])) return { v: Number(obj[k1]), declared: true, key: `${pre}.${k1}` };
          if (k2 && ok(obj[k2])) return { v: Number(obj[k2]), declared: true, key: `${pre}.${k2}` };
        }
        return { v: def, declared: false, key: null };
      };
      return {
        pairMaxDist: opt('pairMaxDist_mil', 'pairMaxDist', 150),
        alignTol: opt('alignTol_mil', 'alignTol', 0.5, true),
        nearAlignMax: opt('nearAlignMax_mil', 'nearAlignMax', 15),
        pitchTol: opt('pitchTol_mil', 'pitchTol', 2, true),
        minBodyGap: opt('minBodyGap_mil', 'minBodyGap', 20, true),
        minFillRatio: opt('minFillRatio', 'minFill', 0.25),
        stragglerDist: opt('stragglerDist_mil', 'stragglerDist', 150)
      };
    })(),
    // 布线美观阈值（WL-RTE-016、WL-RTE-017，作者布线经验 E12、E13）。全部为 WishBoard 默认值，待校准；支持 meta.layout.* 或 meta.layout.routeBeauty.* 覆盖。
    routeBeauty: (() => {
      const rb = isObj(L.routeBeauty) ? L.routeBeauty : {};
      const opt = (keys, def, allowZero = false) => {
        const ok = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && (allowZero ? Number(v) >= 0 : Number(v) > 0);
        for (const [obj, pre] of [[rb, 'meta.layout.routeBeauty'], [L, 'meta.layout']]) {
          for (const k of keys) if (ok(obj[k])) return { v: Number(obj[k]), declared: true, key: `${pre}.${k}` };
        }
        return { v: def, declared: false, key: null };
      };
      return {
        stepMax: opt(['stepMax_mil', 'stepMax'], 30),
        zigzagWindow: opt(['zigzagWindow_mil', 'zigzagWindow'], 150),
        zigzagTurns: opt(['zigzagTurns'], 3),
        teardropTol: opt(['teardropTol_mil', 'teardropTol'], 2, true)
      };
    })(),
    teardrops: (Array.isArray(L.teardrops) ? L.teardrops : [])
      .filter((t) => isObj(t) && Array.isArray(t.at) && t.at.length === 2 && t.at.every((v) => Number.isFinite(Number(v))) && t.net)
      .map((t) => ({
        at: [Number(t.at[0]), Number(t.at[1])],
        net: String(t.net),
        layer: Number(t.layer) || 1,
        trunkWidth: Number(t.trunkWidth) > 0 ? Number(t.trunkWidth) : null,
        branchWidth: Number(t.branchWidth) > 0 ? Number(t.branchWidth) : null,
        note: t.note ? String(t.note) : null
      })),
    throughHole: list(L.throughHole),
    testPoints: Array.isArray(L.testPoints) ? L.testPoints.filter((t) => isObj(t) && t.net) : []
  };
}

export function buildContext({ design, geometry = null }) {
  const notes = [];
  const board = isObj(design.board) ? design.board : {};
  const W = Number(board.width) || 0;
  const H = Number(board.height) || 0;
  const layers = Number(board.layers) || 2;
  const pcb = isObj(design.pcb) ? design.pcb : {};
  const pcbRules = { ...PCB_RULE_DEFAULTS, ...(isObj(pcb.rules) ? pcb.rules : {}) };
  const place = isObj(pcb.place) ? pcb.place : {};
  const meta = isObj(design.meta) ? design.meta : {};
  const layout = normLayout(meta);

  // 电源网络与地网络：powers 加 nets[].power（与官方 design.js 一致）
  const powers = { ...(isObj(design.powers) ? design.powers : {}) };
  for (const [name, spec] of Object.entries(isObj(design.nets) ? design.nets : {})) {
    if (isObj(spec) && (spec.power === 'up' || spec.power === 'down')) powers[name] = spec.power;
  }
  const powerUp = new Set(Object.keys(powers).filter((n) => powers[n] === 'up'));
  const grounds = new Set(Object.keys(powers).filter((n) => powers[n] === 'down'));
  if (!grounds.size) grounds.add('GND');

  const fpByRef = new Map();
  if (geometry) {
    for (const fp of geometry.footprints || []) if (fp && fp.ref) fpByRef.set(String(fp.ref), fp);
  }

  const connectorDecl = new Map(layout.connectors.map((c) => [String(c.ref), c]));
  const parts = new Map();
  const allPads = [];
  const netMismatch = [];
  let missingFp = 0;

  for (const p of design.parts) {
    if (!isObj(p) || !p.id) continue;
    const id = String(p.id);
    let kind = classify(p);
    const decl = connectorDecl.get(id);
    if (decl && kind !== 'switch' && kind !== 'connector') kind = /^(SW|KEY|BTN|S)/i.test(id) ? 'switch' : 'connector';
    const pl = Array.isArray(place[id]) && place[id].length >= 2 && place[id].slice(0, 2).every(Number.isFinite)
      ? [Number(place[id][0]), Number(place[id][1]), Number(place[id][2]) || 0] : null;
    const fp = fpByRef.get(id) || null;
    const pins = isObj(p.pins) ? p.pins : {};
    const part = {
      id, kind, ic: p.ic ? String(p.ic) : '', value: p.value ? String(p.value) : '', lcsc: p.lcsc || null,
      pins, polarity: isObj(p.polarity) ? p.polarity : null, place: pl, fp: fp && !fp.missing ? fp : null,
      bbox: null, localBBox: null, localPadEnv: null, padEnv: null, pads: [], bboxIsPadsOnly: false,
      antennaModule: isAntennaModule(p), decl: decl || null
    };
    if (geometry && !part.fp) missingFp += 1;
    if (part.fp && pl) {
      const padsLocal = (part.fp.pads || []).map((pd) => {
        const w = Number(pd.width) || 0;
        const h = Number(pd.height) || 0;
        const at = Array.isArray(pd.at) ? pd.at.map(Number) : [0, 0];
        return { pd, w, h, at, localRect: G.rect(at[0] - w / 2, at[1] - h / 2, at[0] + w / 2, at[1] + h / 2) };
      });
      part.localPadEnv = G.unionRect(padsLocal.map((x) => x.localRect));
      part.localBBox = G.rectFromBBox(part.fp.bbox) || part.localPadEnv;
      part.bbox = clearanceBox(pl, part.localBBox);
      part.padEnv = part.localPadEnv ? G.placeRect(pl, part.localPadEnv) : null;
      if (part.localBBox && part.localPadEnv) {
        const a = part.localBBox; const b = part.localPadEnv;
        part.bboxIsPadsOnly = Math.abs(a.x1 - b.x1) <= 1 && Math.abs(a.y1 - b.y1) <= 1 && Math.abs(a.x2 - b.x2) <= 1 && Math.abs(a.y2 - b.y2) <= 1;
      }
      for (const { pd, w, h, at } of padsLocal) {
        const num = String(pd.num);
        const [x, y] = G.placePoint(pl, at);
        const hole = holeOf(pd);
        // holeKnown：geometry 是否给出了钻孔信息（官方 --geometry 对库器件不输出 hole）。
        // meta.layout.throughHole 可以声明整颗器件（"SW1"）或单个焊盘（"J1.1"）是通孔，用来补上这个缺口。
        const holeKnown = Object.prototype.hasOwnProperty.call(pd, 'hole') || Number(pd.layer) === 12;
        const thtDeclared = layout.throughHole.includes(id) || layout.throughHole.includes(`${id}.${num}`);
        const tht = thtDeclared ? true : holeKnown ? (hole > 0 || Number(pd.layer) === 12) : null;
        const net = Object.prototype.hasOwnProperty.call(pins, num) ? pins[num] : null;
        if (pd.net !== undefined && pd.net !== null && net !== null && String(pd.net) !== String(net)) {
          netMismatch.push(`${id}.${num}：geometry ${pd.net} → design ${net}`);
        }
        const pad = {
          ref: id, part, num, net: isNC(net) ? null : String(net), rawNet: net, x, y, at: [x, y], w, h,
          rect: G.padRect(x, y, w, h, pl[2]), hole: hole || null, holeKnown, tht, thtDeclared,
          layers: tht ? copperLayers(design) : [Number(pd.layer) === 2 ? 2 : 1]
        };
        part.pads.push(pad);
        allPads.push(pad);
      }
    }
    if (isHeaderPart(part)) part.kind = 'header';
    parts.set(id, part);
  }

  if (geometry && missingFp) notes.push(`geometry 中缺少 ${missingFp} 个器件的封装数据，相关规则按“无法判断”处理`);
  if (netMismatch.length) {
    notes.push(`geometry 中 ${netMismatch.length} 个焊盘的网络名与 design.json 的 parts[].pins 不一致，lint 以 design.json 为准（geometry 可能是在 design.json 修改连接之前导出的；焊盘位置只取决于封装，不受影响）：${netMismatch.join('；')}`);
  }
  const unplaced = [...parts.values()].filter((p) => !p.place).map((p) => p.id);
  if (unplaced.length) notes.push(`pcb.place 中没有坐标的器件：${unplaced.join('、')}`);

  const tracks = (Array.isArray(pcb.tracks) ? pcb.tracks : []).map((t, index) => ({
    index,
    net: t && t.net ? String(t.net) : null,
    layer: Number(t && t.layer) || 1,
    width: Number(t && t.width) || 0,
    points: Array.isArray(t && t.points) ? t.points.filter((p) => Array.isArray(p) && p.length >= 2).map((p) => [Number(p[0]), Number(p[1])]) : []
  }));
  const segments = [];
  for (const t of tracks) {
    for (let i = 1; i < t.points.length; i += 1) {
      const a = t.points[i - 1];
      const b = t.points[i];
      if (G.dist(a, b) < G.EPS) continue;
      segments.push({ track: t, ti: t.index, si: i - 1, net: t.net, layer: t.layer, width: t.width, a, b });
    }
  }
  const vias = (Array.isArray(pcb.vias) ? pcb.vias : []).map((v, index) => ({
    index,
    net: v && v.net ? String(v.net) : null,
    at: Array.isArray(v && v.at) ? [Number(v.at[0]), Number(v.at[1])] : [0, 0],
    diameter: Number(v && v.diameter) || 24,
    drill: Number(v && v.drill) || 12
  }));

  const ctx = {
    design, geometry, hasGeometry: !!geometry,
    board: { width: W, height: H, layers, rect: { x1: 0, y1: 0, x2: W, y2: H }, valid: W > 0 && H > 0, cornerRadius: G.cornerRadiusOf(design) },
    pcbRules, mode: pcb.mode || 'routed', layout, meta,
    parts, partList: [...parts.values()], pads: allPads, tracks, segments, vias,
    blocks: (Array.isArray(design.blocks) ? design.blocks : []).filter(isObj).map((b, i) => ({
      index: i, title: String(b.title || `block${i + 1}`), parts: Array.isArray(b.parts) ? b.parts.map(String) : []
    })),
    powers, powerUp, grounds, notes, expect: isObj(design.expect) ? design.expect : {}
  };

  ctx.isGround = (net) => !!net && (grounds.has(net) || /^(A|D|P)?GND\d*$/i.test(net));
  ctx.padsOfNet = (net) => allPads.filter((p) => p.net === net);
  ctx.netsOfPart = (part) => new Set(part.pads.length ? part.pads.map((p) => p.net).filter(Boolean)
    : Object.values(part.pins).filter((n) => !isNC(n)).map(String));
  ctx.partsOnNet = (net) => ctx.partList.filter((p) => Object.values(p.pins).some((n) => String(n) === net));
  ctx.pinNets = (part) => Object.values(part.pins).filter((n) => !isNC(n)).map(String);
  ctx.pourOf = (net) => layout.pours.filter((p) => p.net === net);

  /** 某个网络的持续电流（mA）及来源。 */
  ctx.currentOf = (net) => {
    const paths = layout.powerPaths.filter((p) => p.net === net && Number(p.current_mA) > 0);
    if (paths.length) return { mA: Math.max(...paths.map((p) => Number(p.current_mA))), source: 'meta.layout.powerPaths' };
    if (!layout.powerPaths.length && Number(meta.current_mA) > 0 && (powerUp.has(net) || grounds.has(net) || /BAT/i.test(net))) {
      return { mA: Number(meta.current_mA), source: WHOLE_BOARD_SHORT, inferred: true };
    }
    return null;
  };

  /** 连接器或开关的插口朝向：声明优先，其次按外框相对焊盘包络的伸出方向推断。 */
  ctx.facingOf = (part) => {
    const d = part.decl;
    if (d && typeof d.facing === 'string' && G.DIRS[d.facing.toUpperCase()]) {
      return { facing: d.facing.toUpperCase(), how: '声明' };
    }
    if (d && typeof d.facing === 'string' && /^\+?Z$|^TOP$/i.test(d.facing)) return { facing: '+Z', how: '声明' };
    if (!part.localBBox || !part.localPadEnv || part.bboxIsPadsOnly) return { facing: null, how: part.bboxIsPadsOnly ? '外框只包住焊盘' : '缺少外框' };
    const b = part.localBBox; const e = part.localPadEnv;
    const ext = [['-Y', e.y1 - b.y1], ['+Y', b.y2 - e.y2], ['-X', e.x1 - b.x1], ['+X', b.x2 - e.x2]].sort((x, y) => y[1] - x[1]);
    if (ext[0][1] >= 20 && ext[0][1] >= 2 * Math.max(ext[1][1], 0.001)) {
      const facing = G.rotateDir(ext[0][0], part.place[2]);
      return { facing, how: `推断：封装外框在封装坐标 ${ext[0][0]} 方向伸出焊盘包络 ${ext[0][1].toFixed(1)} mil，旋转 ${part.place[2]}° 后朝 ${facing}` };
    }
    return { facing: null, how: '外框没有明显的伸出方向' };
  };

  return ctx;
}
