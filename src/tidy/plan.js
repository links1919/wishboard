// wish tidy 的摆放规划模块：功能块内聚类、朝向与极性统一、行列判断、引脚对齐、等间距、约束核对与丝印位号侧规划。
// 完全确定性：不使用随机数、不依赖时间戳，所有排序都有确定的次级键。
import * as G from '../geom/index.js';
import { screwSpec, mountingHoles, holeCenter } from '../lint/common.js';
import { isTwoPinPassive, passiveCenter, alignedLines } from '../lint/partition.js';

const BIG_KINDS = new Set(['connector', 'switch', 'ic']);
const ANCHOR_KINDS = new Set(['ic', 'transistor']);
const SUPPLY_NET = /(^|_)(V(CC|DD)\w*|AVDD|DVDD|VIN|VBUS|VBAT|VSYS|VREG|VDDIO|\dV\d?|\dV\dA?)(_|$)/i;
const CC_NET = /(^|_)CC\d?$/i;

export const r1 = (v) => Math.round(v * 10) / 10;
export const r2 = (v) => Math.round(v * 100) / 100;
export const snap5 = (v) => Math.round(v / 5) * 5;
export const ceil5 = (v) => Math.ceil((v - 1e-6) / 5) * 5;
const byId = (a, b) => a.id.localeCompare(b.id, 'en', { numeric: true });

/** 计算器件 p 摆在 [x, y, rot] 时的几何（bbox、padEnv、center、pads），不修改原对象。 */
export function geomAt(p, place) {
  const pl = [r2(place[0]), r2(place[1]), G.normAngle(place[2] || 0)];
  const bbox = p.localBBox ? G.placeRect(pl, p.localBBox) : p.bbox;
  const padEnv = p.localPadEnv ? G.placeRect(pl, p.localPadEnv) : bbox;
  const rawC = padEnv ? G.rectCenter(padEnv) : [pl[0], pl[1]];
  const center = [r2(rawC[0]), r2(rawC[1])];
  const pads = (p.fp && p.fp.pads ? p.fp.pads : []).map((pd) => {
    const num = String(pd.num);
    const localAt = Array.isArray(pd.at) ? pd.at.map(Number) : [0, 0];
    const [x, y] = G.placePoint(pl, localAt);
    const w = Number(pd.width) || 0;
    const h = Number(pd.height) || 0;
    const orig = p.pads.find((q) => q.num === num);
    return {
      num,
      net: orig ? orig.net : null,
      at: [x, y],
      x,
      y,
      w,
      h,
      rect: G.padRect(x, y, w, h, pl[2]),
      localAt
    };
  });
  return { part: p, place: pl, bbox, padEnv, center, pads };
}

/** 二极管阴极或有极性电容正极的引脚编号；无极性器件返回 null（与 WL-DFM-003 一致）。 */
export function polarityPin(p) {
  if (!p.polarity) return null;
  if (p.kind === 'diode') return Object.keys(p.polarity).find((k) => /^(-|K|cathode|neg)/i.test(String(p.polarity[k]))) || null;
  if (p.kind === 'capacitor') return Object.keys(p.polarity).find((k) => /^(\+|A|anode|pos)/i.test(String(p.polarity[k]))) || null;
  return null;
}

/** 极性器件在给定角度下的极性方向（+X/-X/+Y/-Y），无法判断时返回 null。 */
export function polarityDirAt(p, rot) {
  const num = polarityPin(p);
  if (!num) return null;
  const g = geomAt(p, [0, 0, rot]);
  const pad = g.pads.find((x) => x.num === String(num));
  if (!pad || !g.padEnv) return null;
  const c = G.rectCenter(g.padEnv);
  const v = [pad.x - c[0], pad.y - c[1]];
  if (Math.hypot(v[0], v[1]) < 1) return null;
  return G.axisDir(v);
}

/** 全板同类极性器件的目标方向：取现有多数方向，平局按 -X、+Y、+X、-Y 决定。 */
export function targetPolarityDirs(ctx) {
  const pref = ['-X', '+Y', '+X', '-Y'];
  const out = {};
  for (const kind of ['diode', 'capacitor']) {
    const counts = new Map();
    for (const p of ctx.partList) {
      if (p.kind !== kind || !p.place || !polarityPin(p)) continue;
      const d = polarityDirAt(p, p.place[2]);
      if (d) counts.set(d, (counts.get(d) || 0) + 1);
    }
    if (!counts.size) continue;
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || pref.indexOf(a[0]) - pref.indexOf(b[0]))[0][0];
    out[kind] = best;
  }
  return out;
}

/** 器件在指定块主方向（0 或 90）和目标极性方向下应取的角度。 */
export function angleForPart(p, blockOrient, polDirs) {
  const pPin = polarityPin(p);
  if (pPin) {
    const want = polDirs[p.kind] || polarityDirAt(p, p.place[2]);
    if (want) {
      const cands = [0, 90, 180, 270].filter((a) => polarityDirAt(p, a) === want);
      if (cands.length) {
        const sameAxis = cands.find((a) => (a % 180) === (blockOrient % 180));
        return sameAxis !== undefined ? sameAxis : cands[0];
      }
    }
    return G.normAngle(p.place[2]);
  }
  return blockOrient === 90 ? 90 : 0;
}

/** 旋转后的局部外框宽高。 */
function rotSize(p, rot) {
  const g = geomAt(p, [0, 0, rot]);
  return { w: G.rectWidth(g.bbox), h: G.rectHeight(g.bbox), bbox: g.bbox };
}

/** 提取全部硬性约束：去耦距离（WL-PWR-001/004）、支撑距离（WL-PART-003）、禁布区、安装孔禁布圆、板边与块外框。 */
export function extractConstraints(ctx, { blockBounds = null } = {}) {
  const decLimit = ctx.board.layers >= 4 ? 250 : 150;
  const decoupling = [];
  const caps = ctx.partList.filter((p) => p.kind === 'capacitor' && p.pads.length === 2);
  for (const ic of ctx.partList.filter((p) => p.kind === 'ic' && p.pads.length)) {
    const icNets = new Set(ctx.pinNets(ic));
    const supNets = [...new Set(ctx.pinNets(ic))].filter((n) => !ctx.isGround(n) && (ctx.powerUp.has(n) || SUPPLY_NET.test(n)));
    // 也覆盖保护 IC（DW01A）的 VCC 滤波电容（WL-PWR-004，回流接 BAT_N）
    const extraNets = /DW01/i.test(ic.ic) ? [...icNets].filter((n) => !ctx.isGround(n) && !supNets.includes(n)) : [];
    for (const net of [...new Set([...supNets, ...extraNets])]) {
      const icPads = ic.pads.filter((p) => p.net === net);
      if (!icPads.length) continue;
      for (const c of caps) {
        const [p1, p2] = c.pads;
        for (const [a, b] of [[p1, p2], [p2, p1]]) {
          if (a.net !== net || !b.net || b.net === net) continue;
          if (!(ctx.isGround(b.net) || icNets.has(b.net))) continue;
          const origDist = Math.min(...icPads.map((ip) => G.dist(a.at, ip.at)));
          decoupling.push({ capId: c.id, padNum: a.num, icId: ic.id, net, icPads, limit: decLimit, origDist, mustHold: origDist <= decLimit + 1e-6 });
        }
      }
    }
  }

  // 支撑器件（WL-PART-003）
  const support = new Map();
  for (const b of ctx.blocks) {
    const ms = b.parts.map((id) => ctx.parts.get(id)).filter((p) => p && p.bbox);
    const anchors = ms.filter((p) => ANCHOR_KINDS.has(p.kind));
    if (!anchors.length) continue;
    for (const p of ms) {
      if (!isTwoPinPassive(p)) continue;
      const origGap = Math.min(...anchors.map((a) => G.rectGap(p.bbox, a.bbox)));
      support.set(p.id, { anchors, limit: 250, origGap, mustHold: origGap <= 250 + 1e-6 });
    }
  }

  // Type-C CC 下拉电阻（WL-PART-003）
  const cc = new Map();
  for (const p of ctx.partList) {
    if (p.kind !== 'resistor' || !p.pads.length) continue;
    for (const pd of p.pads) {
      if (!pd.net || !CC_NET.test(pd.net)) continue;
      const conns = ctx.pads.filter((q) => q.net === pd.net && q.part.kind === 'connector');
      if (!conns.length) continue;
      const origDist = Math.min(...conns.map((q) => G.dist(pd.at, q.at)));
      cc.set(p.id, { padNum: pd.num, net: pd.net, connPads: conns, limit: 150, origDist, mustHold: origDist <= 150 + 1e-6 });
    }
  }

  // 禁布区与安装孔禁布圆
  const keepoutRects = ctx.layout.keepouts
    .filter((k) => k.rect && (k.prohibit.includes('COMPONENT') || k.kind === 'antenna' || k.kind === 'mounting'))
    .map((k) => k.rect);
  const spec = screwSpec(ctx);
  const holeCircles = mountingHoles(ctx).map((h) => ({ at: holeCenter(h), r: spec.radius })).filter((h) => h.at);

  // 块外框（优先使用传入的 blockBounds，否则若 floorplan 存在则用之）
  const fpBlocks = ctx.meta && ctx.meta.wishboard && ctx.meta.wishboard.floorplan && ctx.meta.wishboard.floorplan.blocks;
  const partBlockRect = new Map();
  if (blockBounds) {
    const r = Array.isArray(blockBounds) ? G.rect(...blockBounds) : blockBounds;
    for (const p of ctx.partList) if (isTwoPinPassive(p)) partBlockRect.set(p.id, r);
  } else if (fpBlocks) {
    const instMap = (ctx.meta.wishboard && ctx.meta.wishboard.refMap) || {};
    const refToInst = new Map();
    for (const [k, ref] of Object.entries(instMap)) refToInst.set(ref, k.split('.')[0]);
    for (const p of ctx.partList) {
      const inst = refToInst.get(p.id);
      if (inst && fpBlocks[inst] && Array.isArray(fpBlocks[inst].bbox)) {
        partBlockRect.set(p.id, G.rect(...fpBlocks[inst].bbox));
      }
    }
  }

  // 其他功能块的初始外接矩形（避免闯入原本分离的其他块）
  const blockInitialRects = ctx.blocks.map((b) => {
    const ms = b.parts.map((id) => ctx.parts.get(id)).filter((p) => p && p.bbox);
    return { title: b.title, parts: new Set(b.parts), rect: G.unionRect(ms.map((p) => p.bbox)) };
  }).filter((b) => b.rect);

  return {
    decoupling,
    support,
    cc,
    keepoutRects,
    holeCircles,
    partBlockRect,
    blockInitialRects,
    board: ctx.board,
    edgeClearance: Number(ctx.pcbRules.edgeClearance) || 12
  };
}

/**
 * 核对候选摆放 placements（Map<id, [x, y, rot]>）是否满足全部硬性约束。
 * 返回 { ok, reason, metrics }。
 */
export function validateCandidate(placements, ctx, constraints, { blockTitle = null, minPassiveGap = 12, minBigGap = 20 } = {}) {
  const geomMap = new Map();
  for (const p of ctx.partList) {
    if (!p.place || !p.bbox) continue;
    const pl = placements.has(p.id) ? placements.get(p.id) : p.place;
    geomMap.set(p.id, placements.has(p.id) ? geomAt(p, pl) : { part: p, place: p.place, bbox: p.bbox, padEnv: p.padEnv, center: passiveCenter(p), pads: p.pads });
  }
  const movedIds = [...placements.keys()];
  const W = constraints.board.width;
  const H = constraints.board.height;
  const edgeMin = constraints.edgeClearance;

  // 1. 板框、离板边（WL-OUT-003）与块外框
  let edgeViol = 0;
  for (const id of movedIds) {
    const g = geomMap.get(id);
    const orig = ctx.parts.get(id);
    const origEdge = Math.min(...Object.values(G.edgeDistances(orig.bbox, W, H, constraints.board.cornerRadius || 0)));
    const newEdge = Math.min(...Object.values(G.edgeDistances(g.bbox, W, H, constraints.board.cornerRadius || 0)));
    const floorEdge = origEdge >= 40 - 1e-6 ? 40 : Math.max(edgeMin, origEdge - 0.5);
    if (newEdge < floorEdge - 1e-6) return { ok: false, reason: `${id} 距板边 ${r1(newEdge)} mil < ${r1(floorEdge)} mil` };
    if (newEdge < 40 - 1e-6) edgeViol += 1;
    const bRect = constraints.partBlockRect.get(id);
    if (bRect && !G.rectInRect(g.bbox, bRect, 0.5)) {
      return { ok: false, reason: `${id} 超出块外框` };
    }
    // 禁布区与安装孔禁布圆
    for (const kr of constraints.keepoutRects) {
      if (G.rectsOverlap(g.bbox, kr)) return { ok: false, reason: `${id} 进入禁布区` };
    }
    for (const hc of constraints.holeCircles) {
      if (G.circleHitsRect(hc.at, hc.r, g.bbox)) return { ok: false, reason: `${id} 进入安装孔禁布圆` };
    }
  }

  // 2. 不压到别的器件，且不恶化 WL-DFM-001 间距
  let dfm1Viol = 0;
  const all = [...geomMap.values()];
  for (const id of movedIds) {
    const a = geomMap.get(id);
    const origA = ctx.parts.get(id);
    for (const b of all) {
      if (b.part.id === id) continue;
      if (G.rectsOverlap(a.bbox, b.bbox)) return { ok: false, reason: `${id} 与 ${b.part.id} 外框重叠` };
      const gap = G.rectGap(a.bbox, b.bbox);
      const origB = ctx.parts.get(b.part.id);
      const origGap = G.rectGap(origA.bbox, origB.bbox);
      const isBig = BIG_KINDS.has(b.part.kind);
      const req = isBig ? minBigGap : minPassiveGap;
      const bothMoved = placements.has(b.part.id);
      // 两个都挪动的器件严格满足 req；对固定大件或未挪动器件，若原本就合格则严格守住，原本已过密则至少不恶化且 ≥ 12 mil（若原本 ≥ 12）
      const hardMin = bothMoved ? req : (origGap >= req - 1e-6 ? req : Math.max(origGap - 0.1, Math.min(origGap, 12)));
      if (gap < hardMin - 1e-6) return { ok: false, reason: `${id} 与 ${b.part.id} 间距 ${r1(gap)} mil < ${r1(hardMin)} mil` };
      if (gap < (isBig ? 20 : 12) - 1e-6) dfm1Viol += 1;
    }
  }

  // 3. 不闯入原本与本块不重叠的其他功能块（WL-PART-001）
  if (blockTitle && constraints.blockInitialRects.length >= 2) {
    const mine = constraints.blockInitialRects.find((b) => b.title === blockTitle);
    if (mine) {
      const movedRects = [...mine.parts].map((pid) => (geomMap.get(pid) ? geomMap.get(pid).bbox : null)).filter(Boolean);
      const newMineRect = G.unionRect(movedRects);
      for (const other of constraints.blockInitialRects) {
        if (other.title === blockTitle) continue;
        const origGap = G.intersectRect(mine.rect, other.rect) ? -1 : G.rectGap(mine.rect, other.rect);
        if (origGap < 50 - 1e-6) continue;
        if (G.intersectRect(newMineRect, other.rect) || G.rectGap(newMineRect, other.rect) < 50 - 1e-6) {
          return { ok: false, reason: `挪动后与功能块 ${other.title} 间隔不足 50 mil（WL-PART-001）` };
        }
      }
    }
  }

  // 4. 去耦电容距离（WL-PWR-001 / WL-PWR-004）
  for (const dc of constraints.decoupling) {
    if (!placements.has(dc.capId)) continue;
    const g = geomMap.get(dc.capId);
    const pd = g.pads.find((x) => x.num === dc.padNum);
    if (!pd) continue;
    const d = Math.min(...dc.icPads.map((ip) => G.dist(pd.at, ip.at)));
    const maxD = dc.mustHold ? dc.limit : dc.origDist + 1;
    if (d > maxD + 1e-6) return { ok: false, reason: `去耦电容 ${dc.capId} 到 ${dc.icId} ${r1(d)} mil > ${r1(maxD)} mil（WL-PWR-001）` };
  }

  // 5. 支撑器件距离与 CC 电阻距离（WL-PART-003）
  for (const id of movedIds) {
    const sup = constraints.support.get(id);
    if (sup) {
      const g = geomMap.get(id);
      const d = Math.min(...sup.anchors.map((a) => G.rectGap(g.bbox, a.bbox)));
      const maxD = sup.mustHold ? sup.limit : sup.origGap + 1;
      if (d > maxD + 1e-6) return { ok: false, reason: `支撑器件 ${id} 距芯片 ${r1(d)} mil > ${r1(maxD)} mil（WL-PART-003）` };
    }
    const c = constraints.cc.get(id);
    if (c) {
      const g = geomMap.get(id);
      const pd = g.pads.find((x) => x.num === c.padNum);
      if (pd) {
        const d = Math.min(...c.connPads.map((q) => G.dist(pd.at, q.at)));
        // 原本就紧贴 Type-C 接口的 CC 下拉电阻不要被拉远超过 +25 mil（下限 85 mil），避免在接口与电阻间留出宽缝被 VBUS 横穿切断 CC1/CC2
        const maxD = c.mustHold ? Math.min(c.limit, Math.max(c.origDist + 25, 85)) : c.origDist + 1;
        if (d > maxD + 1e-6) return { ok: false, reason: `CC 电阻 ${id} 距连接器 ${r1(d)} mil > ${r1(maxD)} mil（WL-PART-003）` };
      }
    }
  }

  return { ok: true, reason: null, metrics: { edgeViol, dfm1Viol }, geomMap };
}

/** 找出一个无源件在块内直接相连的非无源（芯片/晶体管/连接器/开关）焊盘。 */
export function connectedFixedPins(part, ctx) {
  const out = [];
  for (const pd of part.pads) {
    if (!pd.net || ctx.isGround(pd.net)) continue;
    for (const q of ctx.pads) {
      if (q.ref === part.id || q.net !== pd.net) continue;
      if (isTwoPinPassive(q.part)) continue;
      out.push({ padNum: pd.num, net: pd.net, target: q });
    }
  }
  return out;
}

/** 在功能块内把两脚无源件按位置与连接聚成若干子组。 */
export function clusterBlockPassives(block, ctx) {
  const ps = [...block.passives].sort(byId);
  const n = ps.length;
  if (n <= 1) return ps.map((p) => [p]);
  const parent = ps.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const nonGndNets = ps.map((p) => new Set(p.pads.map((x) => x.net).filter((net) => net && !ctx.isGround(net) && !ctx.powerUp.has(net))));
  const hasGnd = ps.map((p) => p.pads.some((x) => x.net && ctx.isGround(x.net)));
  const centers = ps.map(passiveCenter);

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const a = ps[i];
      const b = ps[j];
      const gap = G.rectGap(a.bbox, b.bbox);
      if (gap > 65) continue;
      const blocked = block.nonPassives.some((o) => G.segmentLengthInRect(centers[i], centers[j], o.bbox) > 1e-6);
      if (blocked) continue;
      const shareSig = [...nonGndNets[i]].some((net) => nonGndNets[j].has(net));
      const dx = Math.abs(centers[i][0] - centers[j][0]);
      const dy = Math.abs(centers[i][1] - centers[j][1]);
      const minOff = Math.min(dx, dy);
      const shareGnd = hasGnd[i] && hasGnd[j];
      const samePair = a.kind === b.kind && a.ic && a.ic === b.ic;
      if (shareSig || minOff <= 15 || (samePair && shareGnd && minOff <= 45)) {
        const ra = find(i);
        const rb = find(j);
        if (ra !== rb) parent[ra] = rb;
      }
    }
  }
  const map = new Map();
  ps.forEach((p, i) => {
    const r = find(i);
    if (!map.has(r)) map.set(r, []);
    map.get(r).push(p);
  });
  // 大组优先整理，让成排的无源件先占位，再整理单颗去耦/滤波件
  return [...map.values()].map((g) => g.sort(byId)).sort((a, b) => b.length - a.length || byId(a[0], b[0]));
}

/** 判断一个子组倾向排成行（row）还是列（col）：综合现有主方向与所连引脚排列方向。 */
export function preferredAxis(group, ctx) {
  const cs = group.map(passiveCenter);
  const xs = cs.map((c) => c[0]);
  const ys = cs.map((c) => c[1]);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  let rowScore = 0;
  let colScore = 0;
  if (spanX > spanY * 1.15) rowScore += 2;
  else if (spanY > spanX * 1.15) colScore += 2;

  const pins = group.flatMap((p) => connectedFixedPins(p, ctx).map((x) => x.target.at));
  if (pins.length >= 2) {
    const pxs = pins.map((q) => q[0]);
    const pys = pins.map((q) => q[1]);
    const pSpanX = Math.max(...pxs) - Math.min(...pxs);
    const pSpanY = Math.max(...pys) - Math.min(...pys);
    if (pSpanX > pSpanY * 1.15) rowScore += 2;
    else if (pSpanY > pSpanX * 1.15) colScore += 2;
  } else if (pins.length === 1) {
    // 单个锚点引脚时，如果器件在引脚左侧或右侧则倾向竖列，在上方或下方则倾向横行
    const avgX = xs.reduce((a, b) => a + b, 0) / xs.length;
    const avgY = ys.reduce((a, b) => a + b, 0) / ys.length;
    if (Math.abs(avgX - pins[0][0]) > Math.abs(avgY - pins[0][1])) colScore += 1;
    else rowScore += 1;
  }
  return rowScore >= colScore ? 'row' : 'col';
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 检查单个器件在当前摆放是否满足 WL-DFM-004（原点落 5 mil 网格，或至少一个焊盘与同网络其他焊盘 X/Y 差 ≤ 0.5 mil）。 */
function passesDfm004(g, geomMap, ctx) {
  const on5 = (v) => Math.abs(v / 5 - Math.round(v / 5)) < 1e-6;
  if (on5(g.place[0]) && on5(g.place[1])) return true;
  for (const pd of g.pads) {
    if (!pd.net) continue;
    for (const o of geomMap.values()) {
      if (o.part.id === g.part.id) continue;
      if (o.pads.some((q) => q.net === pd.net && (Math.abs(q.x - pd.x) <= 0.5 + 1e-6 || Math.abs(q.y - pd.y) <= 0.5 + 1e-6))) return true;
    }
  }
  return false;
}

/** 选出一个子组在线轴上的候选对齐坐标（优先所连引脚坐标，其次组内中位数及 5 mil 网格偏移）。 */
function lineCoordCandidates(group, axis, rots, ctx, extraAlignCoords = []) {
  const k = axis === 'row' ? 1 : 0; // row 对齐 Y，col 对齐 X
  const orig = group.map((p) => passiveCenter(p)[k]);
  const med = snap5(median(orig));
  const pinScores = new Map();
  for (let i = 0; i < group.length; i += 1) {
    const p = group[i];
    const g0 = geomAt(p, [0, 0, rots[i]]);
    for (const link of connectedFixedPins(p, ctx)) {
      const pd = g0.pads.find((x) => x.num === link.padNum);
      if (!pd) continue;
      const aligned = r1(link.target.at[k] - pd.at[k]);
      const sn = snap5(aligned);
      // 多件同排时，如果引脚坐标不在 5 mil 网格上且其他件未接该引脚，直接用非网格坐标会让同排其余件触发 WL-DFM-004；
      // 因此若离 5 mil 网格 ≤ 0.5 mil 则优先取 5 mil 网格值（兼顾引脚对齐与 5 mil 网格），否则仍保留精确引脚坐标供全排均对齐时使用
      const addPin = (v) => {
        if (Math.abs(v - med) > 90) return;
        const key = v.toFixed(1);
        const cur = pinScores.get(key) || { v, count: 0, dist: Math.abs(v - med), pin: true };
        cur.count += 1;
        pinScores.set(key, cur);
      };
      if (Math.abs(sn - aligned) <= 0.5) addPin(sn);
      addPin(aligned);
      if (Math.abs(sn - aligned) > 0.5) addPin(sn);
    }
  }
  const list = [...pinScores.values()].sort((a, b) => b.count - a.count || a.dist - b.dist || a.v - b.v).map((x) => ({ v: x.v, pin: true }));
  const seen = new Set(list.map((x) => x.v.toFixed(1)));
  const add = (v, pin = false) => {
    const rv = r1(v);
    const key = rv.toFixed(1);
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ v: rv, pin });
  };
  for (const ec of extraAlignCoords) if (Math.abs(ec - med) <= 30) add(ec, false);
  add(med, false);
  for (const o of orig) add(snap5(o), false);
  for (let d = 5; d <= 120; d += 5) {
    add(med + d, false);
    add(med - d, false);
  }
  return list;
}

/** 计算等间距（间距 = 最大本体宽度 + 至少 minGap，落在 5 mil 网格上；也给出紧贴相邻半宽之和的备选等间距）。 */
function pitchCandidates(ordered, axis, rots, minGap) {
  const sizes = ordered.map((p, i) => {
    const s = rotSize(p, rots[i]);
    return axis === 'row' ? s.w : s.h;
  });
  const maxBody = Math.max(...sizes);
  const pPrimary = ceil5(maxBody + minGap);
  const out = [pPrimary];
  let maxPair = 0;
  for (let i = 1; i < sizes.length; i += 1) maxPair = Math.max(maxPair, (sizes[i - 1] + sizes[i]) / 2);
  const pTight = ceil5(maxPair + minGap);
  if (pTight < pPrimary && pTight > 0) out.push(pTight);
  out.push(pPrimary + 5, pPrimary + 10);
  return [...new Set(out)];
}

/** 2D 叉积 (b - a) × (c - a)。 */
function cross2(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** 两条线段是否严格内部相交（不含共享端点，也不把端点落在线段上的 T 形连接误判为交叉）。 */
export function segmentsCross(a1, a2, b1, b2) {
  if (G.dist(a1, b1) <= 0.5 || G.dist(a1, b2) <= 0.5 || G.dist(a2, b1) <= 0.5 || G.dist(a2, b2) <= 0.5) return false;
  // 外包框快速排斥
  if (Math.max(a1[0], a2[0]) < Math.min(b1[0], b2[0]) - 1 || Math.max(b1[0], b2[0]) < Math.min(a1[0], a2[0]) - 1) return false;
  if (Math.max(a1[1], a2[1]) < Math.min(b1[1], b2[1]) - 1 || Math.max(b1[1], b2[1]) < Math.min(a1[1], a2[1]) - 1) return false;
  const o1 = cross2(a1, a2, b1);
  const o2 = cross2(a1, a2, b2);
  const o3 = cross2(b1, b2, a1);
  const o4 = cross2(b1, b2, a2);
  const eps = 1e-3;
  // 严格 X 形相交，且交点距离两端点至少 2 mil（避免贴焊盘边的微小擦边）
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps))
    && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    if (G.pointSegDist(b1, a1, a2) < 2 || G.pointSegDist(b2, a1, a2) < 2
      || G.pointSegDist(a1, b1, b2) < 2 || G.pointSegDist(a2, b1, b2) < 2) return false;
    return true;
  }
  return false;
}

/** 生成顺序排列：≤ 4 个器件给全排列（k!），更多时给原顺序 + 相邻两两交换。 */
export function orderPermutations(arr) {
  if (arr.length <= 1) return [arr];
  if (arr.length <= 4) {
    const out = [];
    const rec = (cur, rest) => {
      if (!rest.length) { out.push(cur); return; }
      for (let i = 0; i < rest.length; i += 1) {
        rec([...cur, rest[i]], [...rest.slice(0, i), ...rest.slice(i + 1)]);
      }
    };
    rec([], arr);
    return out;
  }
  const out = [arr];
  for (let i = 1; i < arr.length; i += 1) {
    const swapped = [...arr];
    [swapped[i - 1], swapped[i]] = [swapped[i], swapped[i - 1]];
    out.push(swapped);
  }
  return out;
}

/**
 * 几何预检：判断功能块内（或 focusIds 关注子组内）两脚无源件的飞线是否存在跨网交叉、穿焊盘/穿本体或焊盘顺序反转。
 * 不调用 wish route，纯几何 O(k^2) 评估，用于过滤和排序候选摆放。
 */
export function evaluateCrossings(block, geomMap, ctx, { blockAnchors = [], focusIds = null } = {}) {
  const passiveIds = new Set(block.passives.map((p) => p.id));
  const focusSet = focusIds && focusIds.size ? focusIds : passiveIds;
  const memberIds = new Set(block.members ? block.members.map((p) => p.id) : [...passiveIds, ...(block.nonPassives || []).map((p) => p.id)]);
  const touchedNets = new Set();
  const passiveGeoms = [];
  const focusGeoms = [];
  for (const p of block.passives) {
    const g = geomMap.get(p.id);
    if (!g) continue;
    passiveGeoms.push(g);
    if (focusSet.has(p.id)) focusGeoms.push(g);
    for (const pd of g.pads) {
      if (pd.net && !ctx.isGround(pd.net)) touchedNets.add(pd.net);
    }
  }
  // 也纳入块内固定器件（IC/晶体管/连接器）之间直连的非地网络（如 DW01A→FS8205A 的 DW_OC/DW_OD），防止无源件横放挡住芯片间通道
  const fixedNetParts = new Map();
  for (const np of block.nonPassives || []) {
    const g = geomMap.get(np.id);
    if (!g) continue;
    for (const pd of g.pads) {
      if (!pd.net || ctx.isGround(pd.net)) continue;
      if (!fixedNetParts.has(pd.net)) fixedNetParts.set(pd.net, new Set());
      fixedNetParts.get(pd.net).add(np.id);
    }
  }
  for (const [net, refs] of fixedNetParts.entries()) {
    if (refs.size >= 2) touchedNets.add(net);
  }
  if (!touchedNets.size) {
    return { segCrossings: 0, padBlocks: 0, bodyBlocks: 0, padOrderRev: 0, crossings: 0, reversedParts: new Set(), airwireLen: 0 };
  }

  // 对每个非地网络用 Prim 最小生成树构建块内飞线段（包含块端口锚点；若块内仅 1 个端点则连到板外最近同网焊盘）
  const segs = [];
  const padNeighbors = new Map(); // "ref:padNum" -> [{ pt, isAnchor }, ...]
  const addNeighbor = (ref, padNum, pt, isAnchor) => {
    const k = `${ref}:${padNum}`;
    if (!padNeighbors.has(k)) padNeighbors.set(k, []);
    padNeighbors.get(k).push({ pt, isAnchor });
  };
  let airwireLen = 0;

  for (const net of [...touchedNets].sort()) {
    const isPower = ctx.powerUp.has(net) || SUPPLY_NET.test(net);
    const terms = [];
    for (const id of memberIds) {
      const g = geomMap.get(id);
      if (!g) continue;
      const isConn = g.part.kind === 'connector';
      for (const pd of g.pads) {
        if (pd.net !== net) continue;
        terms.push({ ref: id, padNum: pd.num, at: pd.at, isPassive: passiveIds.has(id), isFocus: focusSet.has(id), isAnchor: false, isConn, label: `${id}.${pd.num}` });
      }
    }
    for (const a of blockAnchors) {
      if (a.net === net) {
        terms.push({ ref: `__ANCHOR_${a.name}`, padNum: '1', at: a.at, isPassive: false, isFocus: false, isAnchor: true, label: `__ANCHOR_${a.name}` });
      }
    }
    if (terms.length === 1) {
      let best = null;
      let bestD = Infinity;
      for (const g of geomMap.values()) {
        if (memberIds.has(g.part.id)) continue;
        for (const pd of g.pads) {
          if (pd.net !== net) continue;
          const d = G.dist(terms[0].at, pd.at);
          if (d < bestD - 1e-6 || (Math.abs(d - bestD) <= 1e-6 && (!best || g.part.id < best.ref))) {
            bestD = d;
            best = { ref: g.part.id, padNum: pd.num, at: pd.at, isPassive: false, isFocus: false, isAnchor: false, label: `${g.part.id}.${pd.num}` };
          }
        }
      }
      if (best) terms.push(best);
    }
    if (terms.length < 2) continue;
    terms.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));

    // Prim MST（完全确定性）
    const inTree = new Set([0]);
    while (inTree.size < terms.length) {
      let bestU = -1; let bestV = -1; let bestD = Infinity;
      for (const u of inTree) {
        for (let v = 0; v < terms.length; v += 1) {
          if (inTree.has(v)) continue;
          const d = G.dist(terms[u].at, terms[v].at);
          if (d < bestD - 1e-6 || (Math.abs(d - bestD) <= 1e-6 && (u < bestU || (u === bestU && v < bestV)))) {
            bestD = d; bestU = u; bestV = v;
          }
        }
      }
      if (bestV < 0) break;
      inTree.add(bestV);
      const tu = terms[bestU];
      const tv = terms[bestV];
      const touchesPassive = tu.isPassive || tv.isPassive;
      const touchesFocus = tu.isFocus || tv.isFocus;
      segs.push({
        net, isPower, a: tu.at, b: tv.at,
        refA: tu.ref, padA: tu.padNum, refB: tv.ref, padB: tv.padNum,
        isAnchorSeg: tu.isAnchor || tv.isAnchor,
        touchesConn: !!(tu.isConn || tv.isConn),
        touchesPassive, touchesFocus
      });
      if (touchesFocus) airwireLen += bestD;
      if (tu.isPassive) addNeighbor(tu.ref, tu.padNum, tv.at, tv.isAnchor);
      if (tv.isPassive) addNeighbor(tv.ref, tv.padNum, tu.at, tu.isAnchor);
    }
  }

  // 1. 跨网飞线严格 X 形相交（至少一条涉及当前关注子组 focusSet）
  let segCrossings = 0;
  for (let i = 0; i < segs.length; i += 1) {
    for (let j = i + 1; j < segs.length; j += 1) {
      const s1 = segs[i]; const s2 = segs[j];
      if (s1.net === s2.net) continue;
      if (!s1.touchesFocus && !s2.touchesFocus) continue;
      if (segmentsCross(s1.a, s1.b, s2.a, s2.b)) segCrossings += 1;
    }
  }

  // 2. 飞线穿过异网焊盘或异网器件本体：
  //    - 信号网飞线穿过任何异网焊盘（包括自身另一脚，如反装 180° 或 R1/R2 竖放互相挡路、D3/R12 横排穿 R12.1）；
  //    - 涉及当前子组的飞线穿过本块 IC/连接器/晶体管的异网焊盘（例如 U2.5→C3.1 横穿 U2.6）；
  //    - 电源干线跳过“贴着同排并行焊盘边缘绕过”和“去耦电容经由块边电源锚点绕过地脚”这两种单层可绕开的假阳性。
  let padBlocks = 0;
  let bodyBlocks = 0;
  const nonPassiveGeoms = (block.nonPassives || []).map((p) => geomMap.get(p.id)).filter(Boolean);
  for (const s of segs) {
    const isFixedInterconnect = !s.touchesPassive && !s.isAnchorSeg && s.refA !== s.refB && !s.isPower;
    const isConnPower = s.isPower && s.touchesConn && !s.isAnchorSeg;
    if (!s.touchesFocus && !s.isAnchorSeg && !isFixedInterconnect && !isConnPower) continue;
    for (const g of focusGeoms) {
      let hitPad = false;
      const isOwnPart = g.part.id === s.refA || g.part.id === s.refB;
      if (!s.touchesFocus && !isOwnPart && s.isPower && !s.isAnchorSeg && !isConnPower) continue;
      for (const pd of g.pads) {
        if (pd.net === s.net) continue;
        if (G.dist(pd.at, s.a) < 1 || G.dist(pd.at, s.b) < 1) continue;
        // 多点电源干线（如 VIN）连接同排器件或从 IC 绕向块外锚点时可自然从外侧绕过，不按穿焊盘重罚
        if (s.isPower && (s.isAnchorSeg || !isOwnPart)) continue;
        if (s.isPower && isOwnPart && (!pd.net || ctx.isGround(pd.net)) && s.isAnchorSeg) continue;
        if (G.segRectDist(s.a, s.b, pd.rect) < 2) {
          padBlocks += 1;
          hitPad = true;
        }
      }
      if (!hitPad && (!s.isPower || isConnPower) && !isOwnPart && !g.pads.some((pd) => pd.net === s.net)) {
        if (G.segmentLengthInRect(s.a, s.b, g.bbox) > 8) bodyBlocks += 1;
      }
    }
    if (s.touchesFocus && !s.isAnchorSeg) {
      for (const g of nonPassiveGeoms) {
        for (const pd of g.pads) {
          if (pd.net === s.net) continue;
          if (G.dist(pd.at, s.a) < 1 || G.dist(pd.at, s.b) < 1) continue;
          if (G.segRectDist(s.a, s.b, pd.rect) < 2) padBlocks += 1;
        }
      }
    }
  }

  // 3. 两脚件焊盘空间先后顺序与所连引脚先后顺序相反（转 180° 可理顺）
  let padOrderRev = 0;
  const reversedParts = new Set();
  const avgPt = (items) => {
    if (!items || !items.length) return null;
    // 若同一焊盘既连块内器件又连远端锚点（如去耦电容 C2.1 接 U1.5 和 __A_BAT），优先按块内非锚点邻居判断朝向
    const nonAnchor = items.filter((x) => !x.isAnchor);
    const list = nonAnchor.length ? nonAnchor : items;
    return [list.reduce((s, q) => s + q.pt[0], 0) / list.length, list.reduce((s, q) => s + q.pt[1], 0) / list.length];
  };
  for (const g of focusGeoms) {
    if (g.pads.length !== 2) continue;
    const [p1, p2] = g.pads;
    const t1 = avgPt(padNeighbors.get(`${g.part.id}:${p1.num}`));
    const t2 = avgPt(padNeighbors.get(`${g.part.id}:${p2.num}`));
    if (t1 && t2 && p1.net !== p2.net) {
      const ux = p2.x - p1.x;
      const uy = p2.y - p1.y;
      const dot = (t2[0] - t1[0]) * ux + (t2[1] - t1[1]) * uy;
      const dNorm = G.dist(p1.at, t1) + G.dist(p2.at, t2);
      const dFlip = G.dist(p2.at, t1) + G.dist(p1.at, t2);
      if (dot < -1e-3 && dFlip < dNorm - 2) {
        padOrderRev += 1;
        reversedParts.add(g.part.id);
      }
    } else if (t1 && (!p2.net || ctx.isGround(p2.net))) {
      if (G.dist(p2.at, t1) < G.dist(p1.at, t1) - 5) {
        padOrderRev += 1;
        reversedParts.add(g.part.id);
      }
    } else if (t2 && (!p1.net || ctx.isGround(p1.net))) {
      if (G.dist(p1.at, t2) < G.dist(p2.at, t2) - 5) {
        padOrderRev += 1;
        reversedParts.add(g.part.id);
      }
    }
  }

  return {
    segCrossings,
    padBlocks,
    bodyBlocks,
    padOrderRev,
    crossings: segCrossings + padBlocks + bodyBlocks,
    reversedParts,
    airwireLen
  };
}

/** 评估整个功能块在给定摆放下的整齐指标（用于候选取优，完全确定性）。 */
export function evaluateBlockTidy(block, geomMap, ctx, { blockAnchors = [], focusIds = null } = {}) {
  const pa = ctx.layout.passiveAlign;
  const passives = block.passives.map((p) => {
    const g = geomMap.get(p.id);
    return { ...p, place: g.place, bbox: g.bbox, padEnv: g.padEnv, pads: g.pads };
  });
  const fakeBlock = { ...block, passives, nonPassives: block.nonPassives };
  // WL-PART-005 违规对数
  let nearMiss = 0;
  for (let i = 0; i < passives.length; i += 1) {
    for (let j = i + 1; j < passives.length; j += 1) {
      const a = passives[i]; const b = passives[j];
      if (G.rectGap(a.bbox, b.bbox) > pa.pairMaxDist.v + 1e-6) continue;
      const ca = passiveCenter(a); const cb = passiveCenter(b);
      const dx = Math.abs(ca[0] - cb[0]); const dy = Math.abs(ca[1] - cb[1]);
      if ((dx > pa.alignTol.v + 1e-6 && dx <= pa.nearAlignMax.v + 1e-6)
        || (dy > pa.alignTol.v + 1e-6 && dy <= pa.nearAlignMax.v + 1e-6)) nearMiss += 1;
    }
  }
  // WL-PART-006 连续 ≥ 3 排
  const lines = alignedLines(fakeBlock, { alignTol: pa.alignTol.v, breakGap: pa.pairMaxDist.v });
  const lines3 = lines.filter((l) => l.parts.length >= 3);
  let line6Fail = 0;
  let line6Pass = 0;
  for (const l of lines3) {
    const spread = Math.max(...l.pitches) - Math.min(...l.pitches);
    const minG = Math.min(...l.gaps);
    if (spread > pa.pitchTol.v + 1e-6 || minG < pa.minBodyGap.v - 1e-6) line6Fail += 1;
    else line6Pass += 1;
  }
  // 2 颗对齐排中本体间隙 < 20 mil 的个数（作为次级优化项，让 2 颗排也留足 20 mil）
  let pairGapUnder20 = 0;
  for (const l of lines.filter((x) => x.parts.length === 2)) {
    if (l.gaps[0] < pa.minBodyGap.v - 1e-6) pairGapUnder20 += 1;
  }
  // WL-PART-007 填充率与掉队
  let fill = 1;
  let stragglers = 0;
  if (passives.length >= 2) {
    const sumArea = passives.reduce((s, p) => s + G.rectArea(p.bbox), 0);
    const env = G.unionRect(passives.map((p) => p.bbox));
    fill = env && G.rectArea(env) > 0 ? sumArea / G.rectArea(env) : 1;
    for (const p of passives) {
      const minG = Math.min(...passives.filter((q) => q !== p).map((q) => G.rectGap(p.bbox, q.bbox)));
      if (minG > pa.stragglerDist.v + 1e-6) stragglers += 1;
    }
  }
  const fillOk = passives.length < 2 || fill >= pa.minFillRatio.v - 1e-9;

  // 引脚对齐数（焊盘与所连固定器件焊盘 X 或 Y 差 ≤ 0.5 mil；若对方是离网固定件则加权，避免拆散其 WL-DFM-004 依赖）
  const on5 = (v) => Math.abs(v / 5 - Math.round(v / 5)) < 1e-6;
  let pinAligned = 0;
  let offGridPinAligned = 0;
  let wireEstimate = 0;
  for (const p of passives) {
    for (const pd of p.pads) {
      if (!pd.net || ctx.isGround(pd.net)) continue;
      for (const q of ctx.pads) {
        if (q.ref === p.id || q.net !== pd.net || isTwoPinPassive(q.part)) continue;
        wireEstimate += G.manhattan(pd.at, q.at);
        if (Math.abs(pd.x - q.x) <= 0.5 + 1e-6 || Math.abs(pd.y - q.y) <= 0.5 + 1e-6) {
          pinAligned += 1;
          if (q.part.place && (!on5(q.part.place[0]) || !on5(q.part.place[1]))) offGridPinAligned += 1;
        }
      }
    }
  }
  // 块内朝向一致（WL-DFM-002）、全板同类极性一致（WL-DFM-003）与网格/焊盘对齐（WL-DFM-004）
  const np = passives.filter((p) => ['resistor', 'capacitor', 'inductor', 'ferrite'].includes(p.kind));
  const flipped = np.filter((p) => [180, 270].includes(Math.round(G.normAngle(p.place[2])))).length;
  const hCount = np.filter((p) => Math.round(G.normAngle(p.place[2])) % 180 === 0).length;
  const mixed = Math.min(hCount, np.length - hCount);
  let polConflict = 0;
  for (const kind of ['diode', 'capacitor']) {
    const dirs = new Set();
    for (const g of geomMap.values()) {
      if (g.part.kind !== kind || !polarityPin(g.part)) continue;
      const d = polarityDirAt(g.part, g.place[2]);
      if (d) dirs.add(d);
    }
    if (dirs.size > 1) polConflict += dirs.size - 1;
  }
  let dfm4Viol = passives.filter((p) => !passesDfm004(geomMap.get(p.id), geomMap, ctx)).length;
  for (const g of geomMap.values()) {
    if (isTwoPinPassive(g.part)) continue;
    if (!passesDfm004(g, geomMap, ctx)) dfm4Viol += 1;
  }

  // 几何交叉预检（只聚焦当前待整理子组 focusIds，避免被块内其他未整理子组干扰）
  const cx = evaluateCrossings(block, geomMap, ctx, { blockAnchors, focusIds });

  return {
    nearMiss, line6Fail, line6Pass, pairGapUnder20, fill, fillOk, stragglers,
    pinAligned, offGridPinAligned, wireEstimate, flipped, mixed, polConflict, dfm4Viol,
    segCrossings: cx.segCrossings, padBlocks: cx.padBlocks, bodyBlocks: cx.bodyBlocks,
    padOrderRev: cx.padOrderRev, crossings: cx.crossings, reversedParts: cx.reversedParts,
    airwireLen: cx.airwireLen
  };
}

/** 把块级指标折算为可比较的分数（越大越好）。 */
function scoreCandidate(ev, valMetrics, disp, axisMatched, { preserveDfm002 = false } = {}) {
  let s = 0;
  s -= (ev.segCrossings || 0) * 115000;
  s -= (ev.padBlocks || 0) * 105000;
  s -= ev.nearMiss * 100000;
  s -= ev.line6Fail * 80000;
  s -= ev.stragglers * 60000;
  s += (ev.fillOk ? 50000 : -50000);
  s -= (ev.bodyBlocks || 0) * 55000;
  s -= (ev.polConflict || 0) * 45000;
  // 若整理前全板 WL-DFM-002 已无 180°/270° 无极性件，则新引入 180° 翻转会令 WL-DFM-002 退化，应排在 0°/90° 无交叉解之后
  s -= ev.flipped * (preserveDfm002 ? 150000 : 40000);
  s -= ev.mixed * 40000;
  s -= ev.dfm4Viol * 30000;
  s -= (ev.padOrderRev || 0) * 25000;
  s -= valMetrics.edgeViol * 20000;
  s -= valMetrics.dfm1Viol * 15000;
  s += ev.line6Pass * 8000;
  s -= ev.pairGapUnder20 * 4000;
  s += ev.fill * 1500;
  s += ev.pinAligned * 1200;
  s += (ev.offGridPinAligned || 0) * 600;
  s += axisMatched ? 800 : 0;
  s -= (ev.airwireLen != null ? ev.airwireLen : ev.wireEstimate) * 0.8;
  s -= disp * 0.5;
  return s;
}

/**
 * 为已通过几何约束但仍有交叉或焊盘反转的摆放生成 180° 翻转候选：
 * - 有极性的器件按同类整组一起转 180°（保持极性一致）；
 * - 无极性两脚件在 ≤ 4 个时试全部非空翻转组合，更多时试反转件与单颗翻转。
 */
function addFlipVariants(baseCand, partsList, ctx, constraints, block, minGap, blockAnchors, focusIds, seenSig, out) {
  if (!baseCand || (baseCand.ev.crossings === 0 && baseCand.ev.padOrderRev === 0)) return;
  const polByKind = new Map();
  const nonPolIds = [];
  for (const p of partsList) {
    if (polarityPin(p)) {
      if (!polByKind.has(p.kind)) polByKind.set(p.kind, []);
      polByKind.get(p.kind).push(p.id);
    } else {
      nonPolIds.push(p.id);
    }
  }
  const masks = [];
  const maskKeys = new Set();
  const addMask = (ids) => {
    if (!ids.length) return;
    const sorted = [...new Set(ids)].sort();
    const k = sorted.join(',');
    if (maskKeys.has(k)) return;
    maskKeys.add(k);
    masks.push(sorted);
  };
  // 1. 有极性器件同类整组一起转 180°
  const allPol = [];
  for (const ids of polByKind.values()) {
    addMask(ids);
    allPol.push(...ids);
  }
  if (polByKind.size > 1) addMask(allPol);
  // 2. 无极性两脚件 180° 翻转
  const revNonPol = nonPolIds.filter((id) => baseCand.ev.reversedParts && baseCand.ev.reversedParts.has(id));
  if (nonPolIds.length > 0 && nonPolIds.length <= 4) {
    const total = 1 << nonPolIds.length;
    for (let m = 1; m < total; m += 1) {
      const sub = [];
      for (let i = 0; i < nonPolIds.length; i += 1) if (m & (1 << i)) sub.push(nonPolIds[i]);
      addMask(sub);
    }
  } else if (nonPolIds.length > 4) {
    addMask(revNonPol);
    for (const id of nonPolIds) addMask([id]);
    addMask(nonPolIds);
  }
  // 3. 极性组与无极性反转件联合翻转（例如 [D3, R12] 混合组）
  if (allPol.length && revNonPol.length) {
    for (const ids of polByKind.values()) addMask([...ids, ...revNonPol]);
  }

  for (const flipIds of masks) {
    const flipSet = new Set(flipIds);
    const map = new Map();
    for (const [id, pl] of baseCand.map.entries()) {
      map.set(id, flipSet.has(id) ? [pl[0], pl[1], G.normAngle(pl[2] + 180)] : pl);
    }
    const sig = [...map.entries()].map(([id, pl]) => `${id}:${pl.join(',')}`).join('|');
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    const v = validateCandidate(map, ctx, constraints, { blockTitle: block.title, minPassiveGap: minGap });
    if (!v.ok) continue;
    const ev = evaluateBlockTidy(block, v.geomMap, ctx, { blockAnchors, focusIds });
    out.push({
      ...baseCand,
      map,
      ev,
      valMetrics: v.metrics,
      flipped180: flipIds
    });
  }
}

/** 给一个 1D 行或列生成若干合格的摆放候选（含顺序排列与 180° 翻转候选）。 */
function candidates1D(group, axis, blockOrient, polDirs, ctx, constraints, block, extraAlignCoords, minGap, blockAnchors, focusIds) {
  const k = axis === 'row' ? 1 : 0;
  const along = axis === 'row' ? 0 : 1;
  const baseOrder = [...group].sort((a, b) => passiveCenter(a)[along] - passiveCenter(b)[along] || byId(a, b));
  const orderings = orderPermutations(baseOrder);
  const perPitchCap = orderings.length <= 6 ? 24 : 10;
  // WL-PART-006（≥ 20 mil）只针对 ≥ 3 颗成排；2 颗子组优先试 20 mil，空间紧张时也允许退到 WL-DFM-001 下限 12 mil（例如 D3/R12 在 Q2 与块顶之间）
  const hardGap = group.length >= 3 ? minGap : Math.min(minGap, 12);

  const results = [];
  const seenSig = new Set();
  for (const ordered of orderings) {
    const baseRots = ordered.map((p) => angleForPart(p, blockOrient, polDirs));
    // 若组内含有极性器件，也直接用整组极性转 180° 后的角度计算引脚对齐坐标
    const rotSets = [baseRots];
    if (ordered.some((p) => polarityPin(p))) {
      rotSets.push(ordered.map((p, i) => (polarityPin(p) ? G.normAngle(baseRots[i] + 180) : baseRots[i])));
    }

    for (const rots of rotSets) {
      const pitches = [...pitchCandidates(ordered, axis, rots, minGap)];
      if (group.length === 2 && hardGap < minGap) {
        const s0 = rotSize(ordered[0], rots[0]);
        const s1 = rotSize(ordered[1], rots[1]);
        const sumHalf = axis === 'row' ? (s0.w + s1.w) / 2 : (s0.h + s1.h) / 2;
        const pFlex = ceil5(sumHalf + hardGap);
        for (let p = pFlex; p < Math.min(...pitches); p += 5) pitches.push(p);
      }
      const uniqPitches = [...new Set(pitches)];
      const lineCands = lineCoordCandidates(ordered, axis, rots, ctx, extraAlignCoords);
      const origAlong = ordered.map((p) => passiveCenter(p)[along]);
      const meanAlong = origAlong.reduce((a, b) => a + b, 0) / ordered.length;

      // 沿排列方向的引脚对齐锚点
      const pinStartsFor = (pitch) => {
        const out = [];
        const seen = new Set();
        const push = (v) => {
          const rv = r1(v);
          const key = rv.toFixed(1);
          if (seen.has(key)) return;
          seen.add(key);
          out.push(rv);
        };
        for (let i = 0; i < ordered.length; i += 1) {
          const p = ordered[i];
          const g0 = geomAt(p, [0, 0, rots[i]]);
          for (const link of connectedFixedPins(p, ctx)) {
            const pd = g0.pads.find((x) => x.num === link.padNum);
            if (!pd) continue;
            const alignedStart = link.target.at[along] - pd.at[along] - i * pitch;
            if (Math.abs(alignedStart - (meanAlong - ((ordered.length - 1) / 2) * pitch)) <= 120) {
              push(alignedStart);
              if (Math.abs(snap5(alignedStart) - alignedStart) <= 0.5) push(snap5(alignedStart));
            }
          }
        }
        const base = snap5(meanAlong - ((ordered.length - 1) / 2) * pitch);
        push(base);
        for (let d = 5; d <= 160; d += 5) { push(base + d); push(base - d); }
        return out;
      };

      for (const pitch of uniqPitches) {
        const starts = pinStartsFor(pitch);
        let foundForPitch = 0;
        for (const lc of lineCands.slice(0, 24)) {
          let foundForLine = 0;
          for (const st of starts.slice(0, 28)) {
            const map = new Map();
            let disp = 0;
            for (let i = 0; i < ordered.length; i += 1) {
              const p = ordered[i];
              const pos = [0, 0];
              pos[k] = lc.v;
              pos[along] = r1(st + i * pitch);
              map.set(p.id, [pos[0], pos[1], rots[i]]);
              disp += Math.abs(pos[0] - p.place[0]) + Math.abs(pos[1] - p.place[1]);
            }
            const sig = [...map.entries()].map(([id, pl]) => `${id}:${pl.join(',')}`).join('|');
            if (seenSig.has(sig)) continue;
            seenSig.add(sig);
            const v = validateCandidate(map, ctx, constraints, { blockTitle: block.title, minPassiveGap: hardGap });
            if (!v.ok) continue;
            const ev = evaluateBlockTidy(block, v.geomMap, ctx, { blockAnchors, focusIds });
            const cand = { map, axis, shape: 'line', pitch, orient: blockOrient, ev, valMetrics: v.metrics, disp, pinAlignedLine: lc.pin, orderKey: ordered.map((p) => p.id).join(',') };
            results.push(cand);
            addFlipVariants(cand, ordered, ctx, constraints, block, hardGap, blockAnchors, focusIds, seenSig, results);
            foundForLine += 1;
            foundForPitch += 1;
            if (foundForLine >= 3 || foundForPitch >= perPitchCap) break;
          }
          if (foundForPitch >= perPitchCap) break;
        }
      }
    }
  }
  return results;
}

/** 2D 网格/双排候选：用于 2×2 阵列（如 D1/R4/D2/R5）、3 件错列/L 形对齐（如 R8/R9/C6）、或多列并排。 */
function candidates2D(group, blockOrient, polDirs, ctx, constraints, block, minGap, blockAnchors, focusIds) {
  if (group.length < 3) return [];
  const results = [];
  const seenSig = new Set();
  // 按 Y 分两行（2-row）或按 X 分两列（2-col）
  for (const splitAxis of ['y', 'x']) {
    const splitK = splitAxis === 'y' ? 1 : 0;
    const alongK = 1 - splitK;
    const sorted = [...group].sort((a, b) => passiveCenter(a)[splitK] - passiveCenter(b)[splitK] || passiveCenter(a)[alongK] - passiveCenter(b)[alongK] || byId(a, b));
    // 找最大坐标断层分成两组
    let cut = Math.floor(sorted.length / 2);
    let maxJump = -1;
    for (let i = 1; i < sorted.length; i += 1) {
      const jump = passiveCenter(sorted[i])[splitK] - passiveCenter(sorted[i - 1])[splitK];
      if (jump > maxJump) { maxJump = jump; cut = i; }
    }
    if (cut <= 0 || cut >= sorted.length) continue;
    const g1Base = sorted.slice(0, cut).sort((a, b) => passiveCenter(a)[alongK] - passiveCenter(b)[alongK] || byId(a, b));
    const g2Base = sorted.slice(cut).sort((a, b) => passiveCenter(a)[alongK] - passiveCenter(b)[alongK] || byId(a, b));
    const g1Perms = g1Base.length <= 3 ? orderPermutations(g1Base) : [g1Base];
    const g2Perms = g2Base.length <= 3 ? orderPermutations(g2Base) : [g2Base];
    const rowPairs = [];
    for (const a of g1Perms) {
      for (const b of g2Perms) {
        rowPairs.push([a, b]);
        if (rowPairs.length >= 6) break;
      }
      if (rowPairs.length >= 6) break;
    }

    for (const [g1, g2] of rowPairs) {
      const rots1 = g1.map((p) => angleForPart(p, blockOrient, polDirs));
      const rots2 = g2.map((p) => angleForPart(p, blockOrient, polDirs));

      const maxSplitSize = (grp, rots) => Math.max(...grp.map((p, i) => {
        const s = rotSize(p, rots[i]);
        return splitK === 1 ? s.h : s.w;
      }));
      const maxAlongSize = (grp, rots) => Math.max(...grp.map((p, i) => {
        const s = rotSize(p, rots[i]);
        return alongK === 0 ? s.w : s.h;
      }));
      const splitPitch = ceil5((maxSplitSize(g1, rots1) + maxSplitSize(g2, rots2)) / 2 + minGap);
      const alongPitchAll = ceil5(Math.max(maxAlongSize(g1, rots1), maxAlongSize(g2, rots2)) + minGap);
      const alongPitchPair = (() => {
        let mx = 0;
        for (const [grp, rots] of [[g1, rots1], [g2, rots2]]) {
          const sz = grp.map((p, i) => (alongK === 0 ? rotSize(p, rots[i]).w : rotSize(p, rots[i]).h));
          for (let i = 1; i < sz.length; i += 1) mx = Math.max(mx, (sz[i - 1] + sz[i]) / 2);
        }
        return mx > 0 ? ceil5(mx + minGap) : alongPitchAll;
      })();

      const c1 = snap5(median(g1.map((p) => passiveCenter(p)[splitK])));
      const c2 = snap5(median(g2.map((p) => passiveCenter(p)[splitK])));
      const baseSplit1 = Math.abs(c2 - c1) >= splitPitch ? c1 : snap5((c1 + c2 - splitPitch) / 2);
      const actualSplitPitch = Math.max(splitPitch, Math.abs(c2 - c1) >= splitPitch && Math.abs(c2 - c1) <= splitPitch + 20 ? snap5(c2 - c1) : splitPitch);

      const baseAlong = snap5(Math.min(...g1.map((p) => passiveCenter(p)[alongK]), ...g2.map((p) => passiveCenter(p)[alongK])));
      const pitchOpts = [...new Set([alongPitchAll, alongPitchPair])];
      const splitPitches = [...new Set([splitPitch, actualSplitPitch])];
      const uneven = g1.length !== g2.length;
      const alignModes = uneven ? ['slot', 'keep'] : ['slot'];

      for (const sp of splitPitches) {
        for (const ap of pitchOpts) {
          for (const mode of alignModes) {
            let found = 0;
            for (const ds of [0, 5, -5, 10, -10, 15, -15, 20, -20, 30, -30, 40, -40, 50, -50, 60, -60]) {
              for (const da of [0, 5, -5, 10, -10, 15, -15, 20, -20, 30, -30, 40, -40, 50, -50, 60, -60]) {
                const s1 = baseSplit1 + ds;
                const s2 = s1 + sp;
                const map = new Map();
                let disp = 0;
                const placeSub = (grp, rots, sv) => {
                  const maxLen = Math.max(g1.length, g2.length);
                  if (mode === 'keep' && grp.length === 1 && maxLen >= 2) {
                    // 短排单颗件保留其原有/连线对齐的沿线坐标（避免硬并到某列把电源/信号线堵死，如 astable 的 R9）
                    const p = grp[0];
                    const pos = [0, 0];
                    pos[splitK] = sv;
                    pos[alongK] = snap5(passiveCenter(p)[alongK]) + da;
                    map.set(p.id, [r1(pos[0]), r1(pos[1]), rots[0]]);
                    disp += Math.abs(pos[0] - p.place[0]) + Math.abs(pos[1] - p.place[1]);
                    return;
                  }
                  const slots = [];
                  if (grp.length === maxLen) {
                    for (let i = 0; i < grp.length; i += 1) slots.push(i);
                  } else {
                    const used = new Set();
                    for (const p of grp) {
                      let best = 0; let bestD = Infinity;
                      for (let k0 = 0; k0 < maxLen; k0 += 1) {
                        if (used.has(k0)) continue;
                        const d = Math.abs(passiveCenter(p)[alongK] - (baseAlong + da + k0 * ap));
                        if (d < bestD) { bestD = d; best = k0; }
                      }
                      used.add(best);
                      slots.push(best);
                    }
                    slots.sort((a, b) => a - b);
                  }
                  for (let i = 0; i < grp.length; i += 1) {
                    const p = grp[i];
                    const pos = [0, 0];
                    pos[splitK] = sv;
                    pos[alongK] = baseAlong + da + slots[i] * ap;
                    map.set(p.id, [r1(pos[0]), r1(pos[1]), rots[i]]);
                    disp += Math.abs(pos[0] - p.place[0]) + Math.abs(pos[1] - p.place[1]);
                  }
                };
                placeSub(g1, rots1, s1);
                placeSub(g2, rots2, s2);
                const sig = [...map.entries()].map(([id, pl]) => `${id}:${pl.join(',')}`).join('|');
                if (seenSig.has(sig)) continue;
                seenSig.add(sig);
                const v = validateCandidate(map, ctx, constraints, { blockTitle: block.title, minPassiveGap: minGap });
                if (!v.ok) continue;
                const ev = evaluateBlockTidy(block, v.geomMap, ctx, { blockAnchors, focusIds });
                const cand = { map, axis: splitAxis === 'y' ? 'grid-rows' : 'grid-cols', shape: 'grid', pitch: ap, orient: blockOrient, ev, valMetrics: v.metrics, disp, pinAlignedLine: false };
                results.push(cand);
                addFlipVariants(cand, [...g1, ...g2], ctx, constraints, block, minGap, blockAnchors, focusIds, seenSig, results);
                found += 1;
                if (found >= 6) break;
              }
              if (found >= 6) break;
            }
          }
        }
      }
    }
  }
  return results;
}

/** 单个器件的整理候选（统一朝向、优先对齐所连引脚、远离板边/过密间隙、必要时试 180° 翻转）。 */
function candidatesSingle(part, blockOrient, polDirs, ctx, constraints, block, extraAlignX, extraAlignY, minGap, blockAnchors, focusIds) {
  const rot = angleForPart(part, blockOrient, polDirs);
  const g0 = geomAt(part, [0, 0, rot]);
  const [ox, oy] = passiveCenter(part);
  const cands = [];
  const seen = new Set();
  const tryPos = (x, y, pin = false) => {
    const rx = r1(x); const ry = r1(y);
    const sig = `${part.id}:${rx},${ry},${rot}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    const map = new Map([[part.id, [rx, ry, rot]]]);
    const v = validateCandidate(map, ctx, constraints, { blockTitle: block.title, minPassiveGap: minGap });
    if (!v.ok) return;
    const ev = evaluateBlockTidy(block, v.geomMap, ctx, { blockAnchors, focusIds });
    const disp = Math.abs(rx - part.place[0]) + Math.abs(ry - part.place[1]);
    const cand = { map, axis: 'single', shape: 'single', pitch: null, orient: blockOrient, ev, valMetrics: v.metrics, disp, pinAlignedLine: pin };
    cands.push(cand);
    addFlipVariants(cand, [part], ctx, constraints, block, minGap, blockAnchors, focusIds, seen, cands);
  };
  // 1. 对齐所连芯片引脚
  for (const link of connectedFixedPins(part, ctx)) {
    const pd = g0.pads.find((x) => x.num === link.padNum);
    if (!pd) continue;
    const ax = link.target.at[0] - pd.at[0];
    const ay = link.target.at[1] - pd.at[1];
    if (Math.abs(ax - ox) <= 60) { tryPos(ax, snap5(oy), true); if (Math.abs(snap5(ax) - ax) <= 0.5) tryPos(snap5(ax), snap5(oy), true); }
    if (Math.abs(ay - oy) <= 60) { tryPos(snap5(ox), ay, true); if (Math.abs(snap5(ay) - ay) <= 0.5) tryPos(snap5(ox), snap5(ay), true); }
  }
  // 2. 与块内其他无源件对齐（消除差一点对齐）
  for (const ex of extraAlignX) if (Math.abs(ex - ox) <= 25) tryPos(ex, snap5(oy), false);
  for (const ey of extraAlignY) if (Math.abs(ey - oy) <= 25) tryPos(snap5(ox), ey, false);
  // 3. 原位及附近 5 mil 网格（先 1D 轴向搜索到 ±100 mil，若无可行解再做 2D 网格搜索以容纳旋转后的去耦电容）
  tryPos(snap5(ox), snap5(oy), false);
  tryPos(part.place[0], part.place[1], false);
  for (let d = 5; d <= 100; d += 5) {
    tryPos(snap5(ox) + d, snap5(oy), false);
    tryPos(snap5(ox) - d, snap5(oy), false);
    tryPos(snap5(ox), snap5(oy) + d, false);
    tryPos(snap5(ox), snap5(oy) - d, false);
  }
  if (!cands.length) {
    for (const dx of [0, 10, -10, 20, -20, 30, -30, 40, -40, 50, -50, 60, -60, 80, -80]) {
      for (const dy of [0, 10, -10, 20, -20, 30, -30, 40, -40, 50, -50, 60, -60, 80, -80, 100, -100]) {
        tryPos(snap5(ox) + dx, snap5(oy) + dy, false);
      }
    }
  }
  return cands;
}

/** 为一个子组生成排好序的候选摆放列表（几何不交叉的优先在前）。 */
export function planGroupCandidates(group, block, ctx, constraints, { blockOrient, polDirs, minGap = 20, blockAnchors = [], protectedTracks = [] } = {}) {
  const pref = preferredAxis(group, ctx);
  const groupSet = new Set(group.map((p) => p.id));
  const others = block.passives.filter((p) => !groupSet.has(p.id));
  const extraX = others.map((p) => passiveCenter(p)[0]);
  const extraY = others.map((p) => passiveCenter(p)[1]);
  const preserveDfm002 = !ctx.partList.some((p) => ['resistor', 'capacitor', 'inductor', 'ferrite'].includes(p.kind)
    && p.place && [180, 270].includes(Math.round(G.normAngle(p.place[2]))));
  const raw = [];
  if (group.length === 1) {
    raw.push(...candidatesSingle(group[0], blockOrient, polDirs, ctx, constraints, block, extraX, extraY, minGap, blockAnchors, groupSet));
    // 若主朝向下无可行解（常见于紧贴芯片的去耦电容，WL-DFM-002 明确允许为去耦转向例外），退而尝试另一正交朝向（只用 0°/90°）
    if (!raw.length && !polarityPin(group[0])) {
      const altOrient = blockOrient === 90 ? 0 : 90;
      raw.push(...candidatesSingle(group[0], altOrient, polDirs, ctx, constraints, block, extraX, extraY, minGap, blockAnchors, groupSet));
    }
  } else {
    const axes = pref === 'row' ? ['row', 'col'] : ['col', 'row'];
    for (const ax of axes) {
      raw.push(...candidates1D(group, ax, blockOrient, polDirs, ctx, constraints, block, ax === 'row' ? extraY : extraX, minGap, blockAnchors, groupSet));
    }
    raw.push(...candidates2D(group, blockOrient, polDirs, ctx, constraints, block, minGap, blockAnchors, groupSet));
  }
  // 把手动走线（model/author）作为固定障碍：剔除新焊盘会撞到异网手动走线的候选（任务 04d1 第 4.2.3 节）
  const clr = Number(ctx.pcbRules && ctx.pcbRules.clearance) || 10;
  const collidesProtected = (c) => {
    if (!protectedTracks.length) return false;
    for (const p of group) {
      const pl = c.map.get(p.id);
      if (!pl) continue;
      const pads = geomAt(p, pl).pads;
      for (const pd of pads) {
        const pdLayers = pd.layers || (pd.tht ? [1, 2] : [1]);
        for (const t of protectedTracks) {
          if (!pdLayers.includes(t.layer) || t.net === pd.net) continue;
          const pts = t.points || [];
          const half = (Number(t.width) || 0) / 2;
          for (let i = 1; i < pts.length; i += 1) {
            if (G.segRectDist(pts[i - 1], pts[i], pd.rect) - half < clr - 1e-6) return true;
          }
        }
      }
    }
    return false;
  };
  const filteredRaw = protectedTracks.length ? raw.filter((c) => !collidesProtected(c)) : raw;
  const workRaw = filteredRaw.length ? filteredRaw : raw;
  for (const c of workRaw) {
    c.score = scoreCandidate(c.ev, c.valMetrics, c.disp, c.axis === pref, { preserveDfm002 });
  }
  workRaw.sort((a, b) => b.score - a.score || a.disp - b.disp || a.axis.localeCompare(b.axis));
  // 几何预检筛选：优先挑不交叉（crossings === 0）的候选并覆盖不同形状/排列/翻转，避免把明显交叉的候选送给 wish route
  const top = [];
  const seen = new Set();
  const push = (c) => {
    const sig = [...c.map.entries()].map(([id, pl]) => `${id}:${pl.join(',')}`).join('|');
    if (seen.has(sig)) return false;
    seen.add(sig);
    top.push(c);
    return true;
  };
  const dfmPool = preserveDfm002 ? workRaw.filter((c) => c.ev.flipped === 0) : workRaw;
  const active = dfmPool.length ? dfmPool : workRaw;
  const minCx = active.length ? Math.min(...active.map((c) => c.ev.crossings)) : 0;
  const crossingFree = active.filter((c) => c.ev.crossings === 0);
  const pool = active.filter((c) => c.ev.crossings === minCx);
  const seenAxes = new Set();
  for (const c of pool) {
    if (!seenAxes.has(c.axis)) { seenAxes.add(c.axis); push(c); }
  }
  for (const c of pool) {
    if (top.length >= 6) break;
    push(c);
  }
  // 若最优交叉层候选不足 6 个，最多补 2 个高分备选（仍须通过 wish route 与过孔数不增复核）
  if (pool.length && top.length < 6) {
    let extra = 0;
    for (const c of workRaw) {
      if (top.length >= 8 || extra >= 2) break;
      if (push(c)) extra += 1;
    }
  }
  top.sort((a, b) => (b.score - a.score) || (a.ev.crossings - b.ev.crossings) || (a.disp - b.disp) || a.axis.localeCompare(b.axis));
  return { preferredAxis: pref, candidates: top, crossingFreeCount: crossingFree.length };
}

/** 选出一个功能块的无极性无源件统一朝向候选列表（优先现有主方向；若只有单方向则优先保持）。 */
export function blockOrientCandidates(block) {
  const np = block.passives.filter((p) => ['resistor', 'capacitor', 'inductor', 'ferrite'].includes(p.kind));
  if (!np.length) return [0];
  const h = np.filter((p) => Math.round(G.normAngle(p.place[2])) % 180 === 0).length;
  const v = np.length - h;
  const primary = h >= v ? 0 : 90;
  const secondary = primary === 0 ? 90 : 0;
  return [primary, secondary];
}

/** 为一组排整齐的无源件规划统一一侧的位号丝印（WL-SILK-005、E10 第 6 条）。 */
export function planGroupSilk(groupIds, axis, ctx, { blockBounds = null } = {}) {
  const parts = groupIds.map((id) => ctx.parts.get(id)).filter((p) => p && p.bbox);
  if (!parts.length) return { side: 'top', entries: [] };
  const env = G.unionRect(parts.map((p) => p.bbox));
  const W = ctx.board.width;
  const H = ctx.board.height;
  const bounds = blockBounds ? (Array.isArray(blockBounds) ? G.rect(...blockBounds) : blockBounds) : { x1: 0, y1: 0, x2: W, y2: H };
  const idSet = new Set(groupIds);
  const others = ctx.partList.filter((p) => p.bbox && !idSet.has(p.id));
  const vias = ctx.vias || [];
  const isGrid = axis === 'grid-rows' || axis === 'grid-cols';
  const OFFSET = isGrid ? 10 : 18;
  // 竖列只在左/右侧放位号，横行只在上/下侧放位号，避免同一排多个位号叠在同一坐标
  const sideChoices = parts.length === 1
    ? ['top', 'bottom', 'right', 'left']
    : axis === 'col'
      ? ['right', 'left']
      : axis === 'row'
        ? ['top', 'bottom']
        : ['top', 'bottom', 'right', 'left'];

  const posFor = (p, side) => {
    const c = passiveCenter(p);
    const refBox = isGrid ? p.bbox : env;
    if (side === 'top') return [r1(c[0]), r1(refBox.y2 + OFFSET)];
    if (side === 'bottom') return [r1(c[0]), r1(refBox.y1 - OFFSET)];
    if (side === 'right') return [r1(refBox.x2 + OFFSET), r1(c[1])];
    return [r1(refBox.x1 - OFFSET), r1(c[1])];
  };

  const scoreSide = (side) => {
    let penalty = 0;
    const pts = [];
    for (const p of parts) {
      const at = posFor(p, side);
      const probe = G.rect(at[0] - 12, at[1] - 8, at[0] + 12, at[1] + 8);
      if (!G.rectInRect(probe, bounds, 0)) penalty += 1000;
      for (const o of others) if (G.rectsOverlap(probe, o.bbox)) penalty += 200;
      for (const q of parts) if (q !== p && G.rectsOverlap(probe, q.bbox)) penalty += 300;
      for (const v of vias) {
        if (v && Array.isArray(v.at) && G.circleHitsRect(v.at, (Number(v.diameter) || 24) / 2 + 2, probe)) penalty += 150;
      }
      for (const prev of pts) if (G.dist(prev, at) < 20) penalty += 500;
      pts.push(at);
    }
    return penalty;
  };
  const chosen = [...sideChoices].sort((a, b) => scoreSide(a) - scoreSide(b) || sideChoices.indexOf(a) - sideChoices.indexOf(b))[0];
  const entries = parts.map((p) => ({
    kind: 'designator',
    ref: p.id,
    near: p.id,
    text: p.id,
    side: chosen,
    at: posFor(p, chosen),
    angle: 0,
    layer: 3
  }));
  return { side: chosen, entries };
}
