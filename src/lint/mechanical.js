// 机械类规则：WL-MECH-001～008。
import { reach } from '../geom/overhang.js';
import * as G from '../geom/index.js';
import {
  fail, unknown, na, needGeometry, combine, itemEvidence, listText, f1, pt, rectText, nearestEdge, EDGE_CN,
  screwSpec, mountingHoles, holeCenter, segCopperDistToRect, trackName, PASS, FAIL, UNKNOWN
} from './common.js';

export const EDGE_THRESHOLD = 20; // WL-MECH-001 边缘连接器，mil
const SWITCH_THRESHOLD = 30; // WL-MECH-006 操作侧，mil

function connectors(ctx) {
  return ctx.partList.filter((p) => p.kind === 'connector');
}
function switches(ctx) {
  return ctx.partList.filter((p) => p.kind === 'switch');
}

/** WL-MECH-001 边缘连接器贴板边，开口朝外 */
function mech001(ctx) {
  const list = connectors(ctx);
  if (!list.length) return na(['板上没有连接器（位号 J、CN、USB，或 meta.layout.connectors 中声明的器件）']);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  for (const p of list) {
    if (!p.bbox) { items.push([UNKNOWN, `${p.id}：没有坐标或封装数据`]); continue; }
    const role = p.decl?.role || 'user-facing';
    const roleHow = p.decl?.role ? '声明' : '未声明，按对外处理';
    const outside = p.pads.filter((pd) => !G.rectInRect(pd.rect, ctx.board.rect, 0.01) || G.rectCornerDistance(pd.rect, ctx.board.width, ctx.board.height, ctx.board.cornerRadius || 0) < -0.01).map((pd) => `${p.id}.${pd.num}`);
    if (outside.length) { items.push([FAIL, `${p.id}：焊盘 ${outside.join('、')} 超出板框`]); continue; }
    const f = ctx.facingOf(p);
    if (role === 'internal') {
      const cable = p.decl?.cableFrom ? String(p.decl.cableFrom).toUpperCase() : null;
      if (!f.facing || !cable) {
        items.push([UNKNOWN, `${p.id}（对内，${roleHow}）：${!f.facing ? `插口朝向未知（${f.how}）` : `插口朝 ${f.facing}`}，${cable ? `线缆来向 ${cable}` : '没有声明线缆来向 cableFrom'}，无法判断插口是否朝向线缆`]);
      } else if (f.facing === cable) {
        items.push([PASS, `${p.id}（对内）：插口朝 ${f.facing}（${f.how}），与线缆来向一致`]);
      } else {
        items.push([FAIL, `${p.id}（对内）：插口朝 ${f.facing}（${f.how}），线缆来向 ${cable}，不一致`]);
      }
      continue;
    }
    const ne = nearestEdge(ctx, p.bbox);
    if (f.facing && G.NORMAL_EDGE[f.facing]) {
      const edge = G.NORMAL_EDGE[f.facing];
      const d = ne.all[edge];
      const msg = `${p.id}（对外，${roleHow}）：外框 ${rectText(p.bbox)}，插口朝 ${f.facing}（${f.how}），距${EDGE_CN[edge]}板边 ${f1(d)} mil`;
      items.push(d <= EDGE_THRESHOLD ? [PASS, `${msg} ≤ ${EDGE_THRESHOLD} mil`] : [FAIL, `${msg} > ${EDGE_THRESHOLD} mil${ne.edge !== edge ? `（离它最近的是${EDGE_CN[ne.edge]}板边 ${f1(ne.dist)} mil，插口没有朝向最近的板边）` : ''}`]);
    } else if (ne.dist > EDGE_THRESHOLD) {
      items.push([FAIL, `${p.id}（对外，${roleHow}）：外框距最近的${EDGE_CN[ne.edge]}板边 ${f1(ne.dist)} mil > ${EDGE_THRESHOLD} mil，没有贴边`]);
    } else {
      items.push([UNKNOWN, `${p.id}（对外，${roleHow}）：外框 ${rectText(p.bbox)}，距${EDGE_CN[ne.edge]}板边 ${f1(ne.dist)} mil，已贴边；插口朝向无法确定（${f.how}），meta.layout.connectors 中没有 facing`]);
    }
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: itemEvidence(ctx, items), fix: status === PASS ? null : '对照规格书确定插口方向，写进 meta.layout.connectors（role、edge、facing）；对外连接器贴最近的板边、插口朝外，焊盘留在板框内' };
}

/**
 * WL-MECH-002 板上设置安装孔
 * 分级（作者确认 2026-12-12：must = 功能缺陷）：板上完全没有安装孔 = must；孔数不足、孔径超出该规格的可接受范围 = should。
 */
function mech002(ctx) {
  const Wmm = G.mil2mm(ctx.board.width);
  const Hmm = G.mil2mm(ctx.board.height);
  const handled = ctx.partList.filter((p) => p.kind === 'connector' || p.kind === 'switch').map((p) => p.id);
  const longMm = Math.max(Wmm, Hmm);
  if (longMm < 30 && !handled.length) return na([`板子 ${Wmm.toFixed(2)} × ${Hmm.toFixed(2)} mm，最长边 < 30 mm，也没有插拔或操作器件`]);
  const why = `板子 ${Wmm.toFixed(2)} × ${Hmm.toFixed(2)} mm${longMm >= 30 ? '，最长边 ≥ 30 mm' : ''}${handled.length ? `，有插拔或操作器件 ${handled.join('、')}` : ''}`;
  const holes = mountingHoles(ctx);
  const spec = screwSpec(ctx);
  const ev = [why];
  if (!holes.length) {
    ev.push('parts 中没有位号以 H、MH 开头的器件，也没有只有一个钻孔焊盘的器件');
    return fail(ctx.placementOnly ? ev.slice(1) : ev, `按 ${spec.name}（${spec.how}）在四角各放一个 Φ${spec.clearanceMm} mm 的安装孔，作为 parts[] 中的器件 H1…H4；空间不够时至少对角放两个，并在 meta.layout.mounting.count 中写明`);
  }
  // 每项 [状态, 文字, 级别]；级别 'should' 的不通过只算 should
  const items = [];
  const n = holes.length;
  const declaredCount = ctx.layout.mounting.count;
  if (n >= 4) items.push([PASS, `安装孔 ${n} 个：${holes.map((h) => h.id).join('、')}`]);
  else if (n >= 2 && declaredCount === n) items.push([PASS, `安装孔 ${n} 个（meta.layout.mounting.count 声明为 ${declaredCount}，少于默认 4 个）`]);
  else if (n >= 2) items.push([FAIL, `安装孔只有 ${n} 个，默认要求四角各一个；确实放不下时在 meta.layout.mounting.count 中声明数量并说明（should 级）`, 'should']);
  else items.push([FAIL, `安装孔只有 ${n} 个，至少需要 2 个（should 级；板上有安装孔，功能上已能固定）`, 'should']);
  const range = `${spec.name} 可接受 Φ${spec.holeMinMm}–${spec.holeMaxMm} mm（Φ3.0 为作者实物验证，Φ${spec.clearanceMm} 为 ISO 273 精密级）`;
  for (const h of holes) {
    const pad = [...h.pads].sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
    if (!ctx.hasGeometry || !pad) { items.push([UNKNOWN, `${h.id}：缺少焊盘几何数据，无法核对孔径`]); continue; }
    if (!pad.holeKnown) { items.push([UNKNOWN, `${h.id}：geometry 没有钻孔信息（库器件的 --geometry 输出不含钻孔），无法核对孔径`]); continue; }
    const holeMm = G.mil2mm(pad.hole || 0);
    if (holeMm >= spec.holeMinMm - 0.005 && holeMm <= spec.holeMaxMm + 0.005) items.push([PASS, `${h.id}：钻孔 Φ${holeMm.toFixed(2)} mm，在 ${range} 内`]);
    else items.push([FAIL, `${h.id}：钻孔 Φ${holeMm.toFixed(2)} mm，超出 ${range}（should 级）`, 'should']);
  }
  const status = combine(items.map((i) => i[0]));
  const mustFail = items.some((i) => i[0] === FAIL && i[2] !== 'should');
  const out = { status, evidence: ctx.placementOnly ? itemEvidence(ctx, items) : ev.concat(items.map((i) => i[1])), fix: status === PASS ? null : `孔数和孔径按 ${spec.name} 修正` };
  if (status === FAIL && !mustFail) out.severity = 'should';
  return out;
}

/** 一个禁布圆内有哪些东西。GND 铜（走线、过孔、焊盘）单独列出，由调用方按孔类型决定算不算越界。 */
function circleIntruders(ctx, center, R, { selfId = null } = {}) {
  const parts = [];
  for (const p of ctx.partList) {
    if (p.id === selfId || !p.bbox) continue;
    if (G.circleHitsRect(center, R, p.bbox)) parts.push(p.id);
  }
  const tracks = [];
  const groundTracks = [];
  for (const s of ctx.segments) {
    if (G.pointSegDist(center, s.a, s.b) - s.width / 2 >= R) continue;
    if (ctx.isGround(s.net)) groundTracks.push(s.track);
    else tracks.push(s.track);
  }
  const vias = [];
  const groundVias = [];
  for (const v of ctx.vias) {
    if (G.dist(center, v.at) - v.diameter / 2 >= R) continue;
    if (ctx.isGround(v.net)) groundVias.push(v);
    else vias.push(v);
  }
  const pads = [];
  const groundPads = [];
  for (const pd of ctx.pads) {
    if (pd.ref === selfId || !pd.rect) continue;
    if (!G.circleHitsRect(center, R, pd.rect)) continue;
    if (pd.net && ctx.isGround(pd.net)) groundPads.push(pd);
    else pads.push(pd);
  }
  const uniq = (arr) => [...new Map(arr.map((t) => [t.index, t])).values()];
  return { parts, tracks: uniq(tracks), groundTracks: uniq(groundTracks), vias, groundVias, pads, groundPads };
}

const padText = (pd) => `${pd.ref}.${pd.num}（${pd.net || '无网络'}）`;

/** 非 GND 铜（走线、过孔、焊盘）的文字，must 级。 */
function copperText(x) {
  const bits = [];
  if (x.pads.length) bits.push(`焊盘 ${x.pads.map(padText).join('、')}`);
  if (x.tracks.length) bits.push(`走线 ${x.tracks.map((t) => `#${t.index}（${t.net}）`).join('、')}`);
  if (x.vias.length) bits.push(`过孔 ${x.vias.map((v) => `${v.net}@${pt(v.at)}`).join('、')}`);
  return bits.join('，');
}

/** GND 铜的文字（绝缘孔里算 should 级）。 */
function groundCopperText(x) {
  const bits = [];
  if (x.groundPads.length) bits.push(`GND 焊盘 ${x.groundPads.map(padText).join('、')}`);
  if (x.groundTracks.length) bits.push(`GND 走线 ${x.groundTracks.map((t) => `#${t.index}`).join('、')}`);
  if (x.groundVias.length) bits.push(`GND 过孔 ${x.groundVias.map((v) => pt(v.at)).join('、')}`);
  return bits.join('，');
}

const hasGroundCopper = (x) => x.groundPads.length || x.groundTracks.length || x.groundVias.length;
const hasForeignCopper = (x) => x.pads.length || x.tracks.length || x.vias.length;

/**
 * WL-MECH-003 安装孔的位置与禁布圆
 * 分级（作者确认 2026-12-12：must = 功能缺陷）：
 *   must：禁布圆内有非 GND 铜（焊盘、走线、过孔，GND 允许）——螺钉或铜柱压上去会短路；
 *   should：螺钉头没有整个落在板内（孔心到板边 < 禁布半径）、圆内有器件本体、绝缘孔里有 GND 铜。
 * 禁布半径 = 螺钉头或铜柱半径，M3 默认 3.0 mm（WishBoard 默认值，待校准）；只有声明 washer: true 才按垫圈外径算。
 */
function mech003(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const spec = screwSpec(ctx);
  const type = ctx.layout.mounting.type;
  const typeText = `${type === 'grounded' ? '接地孔' : '绝缘孔'}${ctx.layout.mounting.typeDeclared ? '' : '（默认）'}`;
  const R = spec.radius;
  const c = spec.minEdge;
  const head = `${spec.name}（${spec.how}），${spec.washer ? '带平垫圈（meta.layout.mounting.washer: true）' : '不带垫圈（默认；作者经验 E14：螺钉 + 铜柱）'}，禁布半径 ${f1(R)} mil = ${spec.keepoutMm.toFixed(2)} mm（WishBoard 默认值，待校准），孔心到板边至少 ${f1(c)} mil（螺钉头整个落在板内，should）；${typeText}`;
  const holes = mountingHoles(ctx);
  // 每项 [状态, 文字, 级别]
  const items = [];
  const isolated = type !== 'grounded';
  if (holes.length) {
    for (const h of holes) {
      const center = holeCenter(h);
      if (!center) { items.push([UNKNOWN, `${h.id}：没有坐标`]); continue; }
      const d = G.edgeDistances({ x1: center[0], y1: center[1], x2: center[0], y2: center[1] }, ctx.board.width, ctx.board.height, ctx.board.cornerRadius || 0);
      const minD = Math.min(...Object.values(d));
      const near = Object.entries(d).sort((a, b) => a[1] - b[1]).slice(0, 2).map(([e, v]) => `${EDGE_CN[e]} ${f1(v)}`).join('、');
      const x = circleIntruders(ctx, center, R, { selfId: h.id });
      const msg = `${h.id} 孔心 ${pt(center)}，到相邻板边 ${near} mil`;
      const bad = [];
      if (hasForeignCopper(x)) { items.push([FAIL, `${msg}；禁布圆内有非 GND 铜：${copperText(x)}（must）`, 'must']); bad.push(1); }
      if (minD < c - 0.01) {
        const wb = ctx.design.meta?.wishboard;
        const fixed = wb?.fixedHoles || wb?.import || ctx.layout.mounting?.fixed;
        const detail = `${msg}，小于 ${f1(c)} mil，螺钉头伸出板外`;
        if (fixed) items.push([PASS, `${detail}（说明：作者指定孔位，不计失败）`]);
        else { items.push([FAIL, `${detail}（should）`, 'should']); bad.push(1); }
      }
      if (x.parts.length) { items.push([FAIL, `${msg}；禁布圆内有器件 ${x.parts.join('、')}（按 bbox 判断，should）`, 'should']); bad.push(1); }
      if (isolated && hasGroundCopper(x)) { items.push([FAIL, `${msg}；绝缘孔的禁布圆内有 ${groundCopperText(x)}（should）`, 'should']); bad.push(1); }
      if (!bad.length) {
        const gnd = hasGroundCopper(x) ? `（${groundCopperText(x)} 进入，接地孔允许）` : '';
        items.push([PASS, `${msg}，禁布圆内没有非 GND 铜和器件${gnd}`]);
      }
    }
    return mech003Result(items, '移开禁布圆内的非 GND 铜（焊盘、走线、过孔）；移开圆内器件，孔位可调时避免螺钉头伸出板外');
  }
  // 还没有孔：在四角放假想的禁布圆
  const W = ctx.board.width; const H = ctx.board.height;
  if (W < 2 * c || H < 2 * c) return unknown([head, '板子太小，四角放不下假想的禁布圆']);
  const corners = [['左下', [c, c]], ['右下', [W - c, c]], ['左上', [c, H - c]], ['右上', [W - c, H - c]]];
  const ev = [head, '板上还没有安装孔，在四角放假想的禁布圆检查是否已被占用：'];
  let occupied = 0;
  for (const [name, center] of corners) {
    const x = circleIntruders(ctx, center, R);
    const bad = hasForeignCopper(x) || x.parts.length || (isolated && hasGroundCopper(x));
    if (bad) occupied += 1;
    const what = [hasForeignCopper(x) ? copperText(x) : '', x.parts.length ? `器件 ${x.parts.join('、')}` : '', isolated && hasGroundCopper(x) ? groundCopperText(x) : ''].filter(Boolean).join('，');
    const gnd = !isolated && hasGroundCopper(x) ? `；另有 ${groundCopperText(x)} 经过（接地孔允许 GND 铜，但孔会把走线截断，需要改走）` : '';
    ev.push(`${name} ${pt(center)}：${bad ? `被占用——${what}` : '空'}${gnd}`);
  }
  if (occupied) return fail(ev, '先腾出四角再补安装孔：移开角上的器件和非 GND 铜');
  return fail(ev.concat('四角都空着，但板上仍然没有安装孔（见 WL-MECH-002）'), '在四角放安装孔');

  function mech003Result(list, fix) {
    const status = combine(list.map((i) => i[0]));
    const mustFail = list.some((i) => i[0] === FAIL && i[2] === 'must');
    const out = { status, evidence: ctx.placementOnly ? itemEvidence(ctx, list) : [head, ...list.map((i) => i[1])], fix: status === PASS ? null : fix };
    if (status === FAIL && !mustFail) out.severity = 'should';
    return out;
  }
}

/** WL-MECH-004 连接器固定脚附近和本体下方不穿线 */
function mech004(ctx) {
  const targets = ctx.partList.filter((p) => (p.kind === 'connector' || p.kind === 'switch'));
  if (!targets.length) return na(['没有连接器、开关或按键']);
  const g = needGeometry(ctx);
  if (g) return g;
  const LIMIT = 40;
  const withFix = targets.filter((p) => p.pads.some((pd) => !pd.net));
  if (!withFix.length) return na([`${targets.map((p) => p.id).join('、')} 没有不接网络的焊盘（固定脚或未用触点）`]);
  const items = [];
  for (const p of withFix) {
    const fixPads = p.pads.filter((pd) => !pd.net);
    const sigPads = p.pads.filter((pd) => pd.net);
    const ownNets = new Set(sigPads.map((pd) => pd.net));
    // 1. 固定脚铜边外 40 mil 内不走线（所有层、所有网络均受约束：固定脚承受插拔应力与返修受热）
    const near = [];
    const minByPad = [];
    for (const fpad of fixPads) {
      let best = null;
      for (const s of ctx.segments) {
        const d = segCopperDistToRect(s, fpad.rect);
        if (best === null || d < best.d) best = { d, s };
        if (d < LIMIT) near.push({ fpad, s, d });
      }
      if (best) minByPad.push(`${p.id}.${fpad.num} 最近 ${f1(best.d)} mil（${trackName(best.s.track)}）`);
    }
    const nearByKey = new Map();
    for (const n of near) {
      const k = `${n.fpad.num}|${n.s.ti}`;
      if (!nearByKey.has(k) || n.d < nearByKey.get(k).d) nearByKey.set(k, n);
    }
    const nearList = [...nearByKey.values()].sort((a, b) => a.d - b.d);
    // 2. 焊盘包络（近似本体）内只禁止不接这个连接器的网络穿过；
    //    接在本连接器信号焊盘上的网络允许经由本体内接入自身焊盘（仍受上方固定脚 40 mil 禁区约束），与布线器 cost.connectorBody 口径一致
    const env = p.padEnv;
    const inside = [];
    for (const s of ctx.segments) {
      const len = G.segmentLengthInRect(s.a, s.b, env);
      if (len <= 1) continue;
      if (s.track.net && ownNets.has(s.track.net)) continue;
      const leadOut = sigPads.some((sp) => G.pointInRect(s.a, sp.rect, 0.01) || G.pointInRect(s.b, sp.rect, 0.01));
      if (leadOut) continue;
      inside.push({ s, len });
    }
    const pre = `${p.id} 不接网络的焊盘（固定脚或未用触点）${fixPads.map((x) => x.num).join('、')}${fixPads.some((x) => x.tht === null) ? '（geometry 没有钻孔信息，按所有层检查）' : ''}`;
    if (nearList.length) {
      items.push([FAIL, `${pre}：${listText(nearList.map((n) => `${trackName(n.s.track)} 铜边距 ${p.id}.${n.fpad.num} ${f1(n.d)} mil < ${LIMIT} mil`), 6)}`]);
    }
    if (inside.length) {
      const byTrack = new Map();
      for (const x of inside) byTrack.set(x.s.ti, (byTrack.get(x.s.ti) || { t: x.s.track, len: 0 }));
      for (const x of inside) byTrack.get(x.s.ti).len += x.len;
      items.push([FAIL, `${pre}：焊盘包络 ${rectText(env)} 内有不接本器件的网络穿过：${[...byTrack.values()].map((x) => `${trackName(x.t)} ${f1(x.len)} mil`).join('；')}`]);
    }
    if (!nearList.length && !inside.length) items.push([PASS, `${pre}：${minByPad.join('；') || '附近没有走线'}，都 ≥ ${LIMIT} mil；焊盘包络内没有不接本器件的网络穿过`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : '固定脚 40 mil 内不走任何网络的线，本体下方不穿不接本器件的网络；本器件信号线从远离固定脚的一侧接入，无关网络绕到本体外侧或换层并保持同样的距离' };
}

/** 插拔走廊：从外框沿 facing 方向伸出的矩形。 */
function corridorRect(part, facing, width, depth) {
  const b = part.bbox;
  const cx = (b.x1 + b.x2) / 2; const cy = (b.y1 + b.y2) / 2;
  switch (facing) {
    case '-X': return G.rect(b.x1 - depth, cy - width / 2, b.x1, cy + width / 2);
    case '+X': return G.rect(b.x2, cy - width / 2, b.x2 + depth, cy + width / 2);
    case '-Y': return G.rect(cx - width / 2, b.y1 - depth, cx + width / 2, b.y1);
    default: return G.rect(cx - width / 2, b.y2, cx + width / 2, b.y2 + depth);
  }
}

/** WL-MECH-005 插拔和操作走廊留空 */
function mech005(ctx) {
  const list = ctx.partList.filter((p) => p.kind === 'connector' || p.kind === 'switch');
  if (!list.length) return na(['没有对外连接器、开关或按键']);
  const g = needGeometry(ctx);
  if (g) return g;
  const DEPTH = G.mm2mil(5);
  const items = [];
  for (const p of list) {
    if (!p.bbox) { items.push([UNKNOWN, `${p.id}：没有坐标或封装数据`]); continue; }
    const f = ctx.facingOf(p);
    if (!f.facing) { items.push([UNKNOWN, `${p.id}：插口或拨杆朝向未知（${f.how}），无法确定走廊位置`]); continue; }
    if (f.facing === '+Z') { items.push([UNKNOWN, `${p.id}：顶面操作器件，需要对照外壳开孔人工确认`]); continue; }
    const along = f.facing.endsWith('X') ? G.rectHeight(p.bbox) : G.rectWidth(p.bbox);
    const plug = Number(p.decl?.plugWidth_mil) > 0 ? Number(p.decl.plugWidth_mil) : along + G.mm2mil(2);
    const cor = corridorRect(p, f.facing, plug, DEPTH);
    const inBoard = G.intersectRect(cor, ctx.board.rect);
    const hits = inBoard ? ctx.partList.filter((o) => o !== p && o.bbox && G.rectsOverlap(o.bbox, inBoard)).map((o) => o.id) : [];
    const depthIn = inBoard ? (f.facing.endsWith('X') ? G.rectWidth(inBoard) : G.rectHeight(inBoard)) : 0;
    const base = `${p.id}：朝 ${f.facing}（${f.how}），走廊宽 ${f1(plug)} mil、深 ${f1(DEPTH)} mil，板内部分深 ${f1(depthIn)} mil`;
    if (hits.length) items.push([FAIL, `${base}，与 ${hits.join('、')} 的外框重叠`]);
    else items.push([PASS, `${base}${depthIn <= 20 ? '，基本落在板外' : '，板内部分没有其他器件'}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: itemEvidence(ctx, items), fix: status === PASS ? null : '确认朝向（写进 meta.layout.connectors[].facing）；插口前方 5 mm 内不放器件' };
}

/** WL-MECH-006 开关和按键朝外，可以操作 */
function mech006(ctx) {
  const list = switches(ctx);
  if (!list.length) return na(['没有拨动开关或按键（位号 SW、KEY、BTN、S）']);
  const g = needGeometry(ctx);
  if (g) return g;
  const items = [];
  for (const p of list) {
    if (!p.bbox) { items.push([UNKNOWN, `${p.id}：没有坐标或封装数据`]); continue; }
    const model = `${p.ic} ${p.value} ${p.fp?.title || ''}`;
    const side = /侧按|侧贴|侧向|拨动|滑动|right[-_ ]?angle|side|slide|toggle|\bSS[-_]?\d/i.test(model);
    const top = !side && /顶按|正按|顶面|立式轻触|轻触(?:按键|开关)\s*\d+\s*[×*x]\s*\d+|top[-_ ]?(?:push|actuat|press)|vertical|tact[-_ ]?6[x*]6/i.test(model);
    const f = !p.decl?.facing && top ? { facing: '+Z' } : ctx.facingOf(p);
    if (!side && !f.facing) { items.push([UNKNOWN, `${p.id}：按压方式未知，不判断贴边`]); continue; }
    const ne = nearestEdge(ctx, p.bbox);
    if (f.facing === '+Z') { items.push([UNKNOWN, `${p.id}：顶面操作，需要对照外壳开孔人工确认周围没有更高的器件`]); continue; }
    if (f.facing) {
      const edge = G.NORMAL_EDGE[f.facing];
      const d = ne.all[edge];
      const msg = `${p.id}：朝 ${f.facing}（${f.how}），外框距${EDGE_CN[edge]}板边 ${f1(d)} mil`;
      items.push(d <= SWITCH_THRESHOLD ? [PASS, `${msg} ≤ ${SWITCH_THRESHOLD} mil`] : [FAIL, `${msg} > ${SWITCH_THRESHOLD} mil`]);
    } else {
      const msg = `${p.id}：朝向未声明（${f.how}），只判断是否贴边：距${EDGE_CN[ne.edge]}板边 ${f1(ne.dist)} mil`;
      items.push(ne.dist <= SWITCH_THRESHOLD ? [PASS, `${msg} ≤ ${SWITCH_THRESHOLD} mil`] : [FAIL, `${msg} > ${SWITCH_THRESHOLD} mil`]);
    }
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: itemEvidence(ctx, items), fix: status !== FAIL ? null : '把侧拨开关、侧按键贴到操作一侧的板边，拨杆或按键朝外，并在 meta.layout.connectors 中写明 facing' };
}

/** WL-MECH-007 接地安装孔的过孔环 */
function mech007(ctx) {
  const holes = mountingHoles(ctx);
  if (!holes.length) return na(['板上没有安装孔（是否需要安装孔见 WL-MECH-002）']);
  if (ctx.layout.mounting.type === 'isolated') return na(['meta.layout.mounting.type = "isolated"（绝缘孔），不需要过孔环']);
  const g = needGeometry(ctx);
  if (g) return g;
  const spec = screwSpec(ctx);
  const items = [];
  for (const h of holes) {
    const pad = [...h.pads].sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
    const center = holeCenter(h);
    if (!pad || !center) { items.push([UNKNOWN, `${h.id}：缺少焊盘数据`]); continue; }
    const sub = [];
    if (!pad.net || !ctx.isGround(pad.net)) sub.push([FAIL, `焊盘网络为 ${pad.net || '无'}，接地孔应接 GND`]);
    const od = Math.min(pad.w, pad.h);
    if (od + 0.01 < spec.od) sub.push([FAIL, `焊盘外径 ${f1(od)} mil < ${spec.washer ? '垫圈' : '螺钉头'}外径 ${f1(spec.od)} mil（${spec.odMm} mm）`]);
    else sub.push([PASS, `焊盘外径 ${f1(od)} mil ≥ ${f1(spec.od)} mil`]);
    if (!pad.holeKnown) sub.push([UNKNOWN, 'geometry 没有钻孔信息，无法确认是金属化孔']);
    else if (!(pad.hole > 0)) sub.push([FAIL, '焊盘没有钻孔']);
    const holeR = (pad.hole > 0 ? pad.hole : G.mm2mil(spec.clearanceMm)) / 2;
    const padR = od / 2;
    const ring = ctx.vias.filter((v) => ctx.isGround(v.net)).map((v) => ({ v, d: G.dist(center, v.at) }))
      .filter(({ v, d }) => d > holeR + v.drill / 2 && d <= padR + v.diameter);
    const angles = ring.map(({ v }) => (Math.atan2(v.at[1] - center[1], v.at[0] - center[0]) * 180) / Math.PI).sort((a, b) => a - b);
    let maxGap = 360;
    if (angles.length >= 2) {
      maxGap = 0;
      for (let i = 0; i < angles.length; i += 1) {
        const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + 360;
        maxGap = Math.max(maxGap, next - angles[i]);
      }
    }
    if (ring.length >= 6 && maxGap <= 90) sub.push([PASS, `焊盘环上或紧贴外侧有 ${ring.length} 个 GND 过孔，最大角间隔 ${f1(maxGap)}°`]);
    else sub.push([FAIL, `焊盘环上或紧贴外侧只有 ${ring.length} 个 GND 过孔${ring.length >= 2 ? `，最大角间隔 ${f1(maxGap)}°` : ''}（要求 6–8 个均匀分布，最大角间隔 ≤ 90°）`]);
    const st = combine(sub.map((s) => s[0]));
    items.push([st, `${h.id} ${pt(center)}：${sub.map((s) => s[1]).join('；')}`]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]), fix: status === PASS ? null : '安装孔焊盘接 GND，外径不小于垫圈外径；在焊盘环上均匀打 6–8 个 GND 过孔（写进 pcb.vias）' };
}

function mech008(ctx) {
  const list = ctx.layout.connectors.filter((c) => c.role === 'user-facing' && c.overhang);
  if (!list.length) return na(['没有声明伸出量的用户操作件']);
  const items = list.map((c) => {
    const r = reach(ctx.parts.get(c.ref)?.place, c.facing, c.overhang, ctx.board.width, ctx.board.height);
    return [r.ok ? PASS : FAIL, `${c.ref}：${r.text}`];
  });
  const status = combine(items.map(([s]) => s));
  return { status, evidence: itemEvidence(ctx, items), fix: status === PASS ? null : '按封装本体前沿定位，再检查拨杆伸出量和铜边距' };
}

export const rules = {
  'WL-MECH-008': mech008,
  'WL-MECH-001': mech001,
  'WL-MECH-002': mech002,
  'WL-MECH-003': mech003,
  'WL-MECH-004': mech004,
  'WL-MECH-005': mech005,
  'WL-MECH-006': mech006,
  'WL-MECH-007': mech007
};
