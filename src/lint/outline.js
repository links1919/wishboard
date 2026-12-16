// 板框类规则：WL-OUT-002、WL-OUT-003（WL-OUT-001 圆角只能人工检查）。
import { copperAtEdge } from '../geom/overhang.js';
import * as G from '../geom/index.js';
import { pass, fail, na, needGeometry, listText, f1, nearestEdge, EDGE_CN, unknown } from './common.js';

/** WL-OUT-002 板子尺寸取整 */
function out002(ctx) {
  if (!ctx.board.valid) return unknown(['design.json 没有有效的 board.width、board.height']);
  const ev = [];
  let bad = false;
  for (const [name, mil] of [['宽', ctx.board.width], ['高', ctx.board.height]]) {
    const mm = G.mil2mm(mil);
    const near = Math.round(mm * 2) / 2;
    const diff = Math.abs(mm - near);
    const ok = diff <= 0.01 + 1e-9;
    if (!ok) bad = true;
    if (!ok || !ctx.placementOnly) ev.push(`${name} ${f1(mil)} mil = ${mm.toFixed(3)} mm，最近的 0.5 mm 整数倍是 ${near} mm，相差 ${diff.toFixed(3)} mm${ok ? ' ≤ 0.01 mm' : ' > 0.01 mm'}`);
  }
  if (bad) return fail(ev, '把 board.width、board.height 先按毫米取整（步长 0.5 mm）再换算成 mil，例如 48 mm = 1889.76 mil，28 mm = 1102.36 mil');
  return pass(ev);
}

/** WL-OUT-003 器件离板边至少 1 mm */
function out003(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  if (ctx.layout.connectors.some((c) => c.overhang) && copperAtEdge(ctx.design, ctx.geometry)) {
    return fail(['操作件伸出豁免不包括焊盘、走线或过孔'], '按 drc-lite DL-05 修正铜到板边的间距');
  }
  const LIMIT = 40;
  // 仅面向操作端的那一边允许贴边；本体退距由 WL-MECH-008 约束。
  const moving = new Map(ctx.layout.connectors.filter((c) => c.overhang).map((c) => [c.ref, G.NORMAL_EDGE[c.facing]]));
  const declared = new Set(ctx.layout.connectors.map((c) => String(c.ref)));
  const exempt = (p) => declared.has(p.id) || p.kind === 'connector' || p.kind === 'switch' || p.kind === 'mountingHole' || p.kind === 'header';
  const list = ctx.partList.filter((p) => p.bbox && (moving.has(p.id) || !exempt(p)));
  if (!list.length) return na(['没有需要检查的非边缘器件']);
  const bad = [];
  let minAll = null;
  for (const p of list) {
    const ne = nearestEdge(ctx, p.bbox);
    if (moving.has(p.id)) {
      const sides = Object.entries(ne.all).filter(([side]) => side !== moving.get(p.id));
      [ne.edge, ne.dist] = sides.sort((a, b) => a[1] - b[1])[0];
    }
    if (minAll === null || ne.dist < minAll.dist) minAll = { id: p.id, ...ne };
    if (ne.dist < LIMIT) bad.push({ id: p.id, ...ne });
  }
  const exemptIds = ctx.partList.filter((p) => p.bbox && !moving.has(p.id) && exempt(p)).map((p) => p.id);
  const head = `检查 ${list.length} 个器件${moving.size ? `（${[...moving.keys()].join("、")} 仅操作侧豁免）` : ""}；豁免 ${exemptIds.length ? exemptIds.join('、') : '无'}（${ctx.layout.connectors.length ? 'meta.layout.connectors 声明与' : ''}位号 J、SW 等边缘器件、安装孔、排针 header）`;
  if (bad.length) {
    bad.sort((a, b) => a.dist - b.dist);
    return fail([ctx.placementOnly ? null : head, listText(bad.map((b) => `${b.id} 外框距${EDGE_CN[b.edge]}板边 ${f1(b.dist)} mil < ${LIMIT} mil`))], `把这些器件向板内移动，外框到板边 ≥ ${LIMIT} mil`);
  }
  return pass([head, `最小的是 ${minAll.id} 距${EDGE_CN[minAll.edge]}板边 ${f1(minAll.dist)} mil ≥ ${LIMIT} mil`]);
}

export const rules = { 'WL-OUT-002': out002, 'WL-OUT-003': out003 };
