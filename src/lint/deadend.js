// WL-RTE-018 走线不留死头（通用 DFM 做法：悬空走线相当于天线；作者经验 E13“焊盘到焊盘”的延伸）。
// 导出 inspectDeadEnds 与 attachedAt 供清理（src/route/trim.js）、基准脚本和测试共用，保证“什么叫死头”只有一个口径：
//   走线的一个端点，必须落在 ① 同网络、同层焊盘的铜皮内，② 同网络过孔环内，或 ③ 同层同网络另一条走线上（容差为半个线宽），
//   三者都不是就是死头。检查对象是所有网络，含 GND；没有网络名的走线无法判断，不检查。
import * as G from '../geom/index.js';
import { pass, fail, na, needGeometry, listText, f1, pt } from './common.js';

/** 焊盘铜皮、过孔环的容差（mil）：端点离铜皮边缘不超过它就算落在铜上。 */
export const COPPER_TOL = 0.5;

/**
 * 点 p 是否接在同网络的铜上（焊盘、过孔、同层另一条走线）。
 * @param {object} ctx buildContext 的结果
 * @param {{net: string, layer: number, width: number, index: number}} track 点所属的走线（它自己不算）
 * @param {number[]} p 板坐标
 * @returns {null|{kind: 'pad'|'via'|'track', ref: string}} 接着什么；null 表示悬空
 */
export function attachedAt(ctx, track, p) {
  const { net, layer } = track;
  for (const q of ctx.pads) {
    if (q.net === net && q.layers.includes(layer) && G.pointRectDist(p, q.rect) <= COPPER_TOL) return { kind: 'pad', ref: `${q.ref}.${q.num}` };
  }
  for (const v of ctx.vias) {
    if (v.net === net && G.dist(p, v.at) <= (v.diameter || 24) / 2 + COPPER_TOL) return { kind: 'via', ref: `via ${v.index}` };
  }
  const tol = Math.max(COPPER_TOL, (Number(track.width) || 0) / 2);
  for (const s of ctx.segments) {
    if (s.net !== net || s.layer !== layer || s.ti === track.index) continue;
    if (G.pointSegDist(p, s.a, s.b) <= tol) return { kind: 'track', ref: `#${s.ti}` };
  }
  return null;
}

/**
 * 找出所有悬空的走线端点。
 * @returns {{deadEnds: Array<{ti: number, net: string, layer: number, width: number, end: 'first'|'last', at: number[], points: number[][]}>, checked: number, ends: number, noNet: number}}
 */
export function inspectDeadEnds(ctx) {
  const deadEnds = [];
  let checked = 0;
  let ends = 0;
  let noNet = 0;
  for (const t of ctx.tracks) {
    if (t.points.length < 2) continue;
    if (!t.net) { noNet += 1; continue; }
    checked += 1;
    for (const [end, p] of [['first', t.points[0]], ['last', t.points[t.points.length - 1]]]) {
      ends += 1;
      if (!attachedAt(ctx, t, p)) deadEnds.push({ ti: t.index, net: t.net, layer: t.layer, width: t.width, end, at: [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10], points: t.points });
    }
  }
  deadEnds.sort((a, b) => a.ti - b.ti || (a.end === b.end ? 0 : a.end === 'first' ? -1 : 1));
  return { deadEnds, checked, ends, noNet };
}

/** WL-RTE-018 走线不留死头 */
export function rte018(ctx) {
  if (!ctx.segments.length) return na(['pcb.tracks 为空']);
  const g = needGeometry(ctx);
  if (g) return g;
  const info = inspectDeadEnds(ctx);
  const ev = [
    `检查 ${info.checked} 条走线的 ${info.ends} 个端点：每个端点要落在同网络、同层的焊盘铜皮内，或同网络过孔环内，或同层同网络另一条走线上（容差为半个线宽，焊盘和过孔的容差 ${COPPER_TOL} mil）；含 GND`
      + `${info.noNet ? `；另有 ${info.noNet} 条走线没有网络名，无法判断` : ''}`
  ];
  if (!info.deadEnds.length) return pass(ev.concat('没有悬空的走线端点（死头）'));
  const fmt = (d) => `${d.net} 层 ${d.layer} 端点 ${pt(d.at)}（走线 #${d.ti}，${f1(d.width)} mil，${d.points.length} 个点）`;
  ev.push(`死头 ${info.deadEnds.length} 个：${listText(info.deadEnds.map(fmt), 10)}`);
  return fail(ev, '把悬空的一段剪掉（剪到最近一个仍接着同网络铜的点）；或把端点连到同网络的焊盘、过孔、走线上。块模板的锚点引线没有被用到时，由布线之后的“清理死头”自动剪掉（流水线第 7 步、板模板展开都会做）');
}
