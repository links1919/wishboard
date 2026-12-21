// pour.js —— 在客户端里按 design.json 的 meta.layout.pours 铺铜（任务 04，由基线 tools/pour_gnd.js 改写）。
// 运行：经 src/client/index.js 的 run(project, 'pour', args) 调用 `eda.js run --pcb`；本文件是一个 async 函数体。
//
// args = {
//   pours: [{ net: 'GND', layers: [1, 2], outline: [x1, y1, x2, y2] | null }],   // 板坐标，mil，Y 向上
//   inset: 20,            // 铺铜边界离板框的距离（mil），与声明的 outline 取交集
//   removeIslands: true,  // 先“保留孤岛”铺一次数出全部填充块，再改成“删除孤岛”重铺；两次之差就是孤岛
//   save: true
// }
// 返回（原始数据，由 src/client/parse.js 的 parsePour 归一）：
//   before / after：每个铺铜边界的填充块（regions，每块的外接框，单位 mil）；
//   ratlines：铺铜后剩余的飞线（按网络计数）——某网络飞线为 0 才说明它的焊盘全部连通。
//
// 孤岛以客户端自己的判定为准：“删除孤岛”（preserveSilos = false）之后消失的填充块就是孤岛。
// 自己用“块内有没有同网络焊盘中心”判断会误报：热焊盘的中心落在铺铜的避让缺口里，不在填充块的外框内（任务 04 实测）。
//
// 为什么不用官方 `eda.js pour`：它用 ['R', minX, minY, w, h] 作边界，而客户端的 'R' 以 min-x / max-y 角为锚点、
// 向 −y 延伸（基线日志 #077 实测），边界会落到板外、铺不出铜（基线 #074、#076）。这里显式按 max-y 锚点生成。
const err = (e) => String((e && e.message) || e);
const A = (typeof __args === 'object' && __args) || {};
const inset = Number(A.inset ?? 20);
const removeIslands = A.removeIslands !== false;
const out = { inset, removeIslands, errors: [] };

// ---- 板框
const outlines = (await eda.pcb_PrimitivePolyline.getAll()).filter((p) => p.getState_Layer() === 11);
if (!outlines.length) throw new Error('PCB 没有板框（layer 11）');
const src = outlines[0].getState_Polygon().getSource();
out.boardOutline = src;

// ---- 路径 → 顶点。格式 [x0, y0, 'L', x1, y1, …, 'ARC', 角度, x, y, 'C', x1, y1, x2, y2, x, y]；弧线和贝塞尔只取端点
const pathPoints = (s) => {
  const pts = [];
  let i = 0;
  if (typeof s[0] === 'number' && typeof s[1] === 'number') { pts.push([s[0], s[1]]); i = 2; }
  let mode = 'L';
  while (i < s.length) {
    const t = s[i];
    if (typeof t === 'string') { mode = t; i += 1; continue; }
    if (mode === 'ARC' || mode === 'CARC') { if (typeof s[i + 2] === 'number') pts.push([s[i + 1], s[i + 2]]); i += 3; continue; }
    if (mode === 'C') { if (typeof s[i + 5] === 'number') pts.push([s[i + 4], s[i + 5]]); i += 6; continue; }
    if (typeof s[i + 1] === 'number') pts.push([t, s[i + 1]]);
    i += 2;
  }
  return pts;
};
const ringsOf = (s) => {
  if (s && !Array.isArray(s) && Array.isArray(s.complexPolygon)) return s.complexPolygon.flatMap(ringsOf);
  if (!Array.isArray(s)) return [];
  if (Array.isArray(s[0])) return s.flatMap(ringsOf);
  if (s[0] === 'R') { const [, x, y, w, h] = s; return [[[x, y], [x + w, y], [x + w, y - h], [x, y - h]]]; }
  if (s[0] === 'CIRCLE') { const [, cx, cy, r] = s; return [[[cx - r, cy - r], [cx + r, cy - r], [cx + r, cy + r], [cx - r, cy + r]]]; }
  const pts = pathPoints(s);
  return pts.length >= 3 ? [pts] : [];
};
const area = (ring) => { let a = 0; for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]); return Math.abs(a / 2); };
const bboxOf = (pts) => { const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; };

const boardPts = ringsOf(src)[0] || [];
const [bx1, by1, bx2, by2] = bboxOf(boardPts);
out.board = [bx1, by1, bx2, by2];

/** 读回填充块：每个铺铜边界 → 填充块列表（外框 = 面积最大的环）。坐标保持客户端原样，单位另外判断。 */
const readFills = async () => {
  const res = [];
  for (const q of (await eda.pcb_PrimitivePoured.getAll()) || []) {
    const rec = { pourId: null, layer: null, regions: [] };
    try { rec.pourId = q.getState_PourPrimitiveId(); } catch (e) { /* 可选 */ }
    try { rec.layer = q.getState_Layer(); } catch (e) { /* 可选 */ }
    let fills = [];
    try { fills = q.getState_PourFills() || []; } catch (e) { rec.fillsErr = err(e); }
    for (const f of fills) {
      const rings = ringsOf(f && f.path !== undefined ? f.path : f);
      if (!rings.length) continue;
      const outer = rings.reduce((a, b) => (area(b) > area(a) ? b : a));
      rec.regions.push({ bbox: bboxOf(outer), area: area(outer), holes: rings.length - 1 });
    }
    res.push(rec);
  }
  return res;
};
/** 填充块坐标的单位：4.1.126 实测是 10 mil（画布单位），而焊盘、板框是 mil。按板框大小判断，换算成 mil。 */
const toMil = (fills) => {
  let mx = 0;
  for (const rec of fills) for (const r of rec.regions) mx = Math.max(mx, ...r.bbox.map(Math.abs));
  const bmax = Math.max(Math.abs(bx2), Math.abs(by2));
  const k = mx > 0 && bmax > 100 && mx < bmax / 4 ? 10 : 1;
  out.fillUnit = k === 10 ? '10 mil（画布单位，已换算成 mil）' : 'mil';
  const r1 = (v) => Math.round(v * 10) / 10;
  return fills.map((rec) => ({ ...rec, regions: rec.regions.map((r) => ({ bbox: r.bbox.map((v) => r1(v * k)), area: Math.round(r.area * k * k), holes: r.holes })) }));
};

const ratlines = async () => {
  try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) { /* 可选 */ }
  try {
    const r = await eda.pcb_Document.getRatlines();
    const items = (r && r.items) || (Array.isArray(r) ? r : []);
    const byNet = {};
    for (const it of items) byNet[it.net || ''] = (byNet[it.net || ''] || 0) + 1;
    return { total: r && typeof r.total === 'number' ? r.total : items.length, byNet, hasMore: !!(r && r.hasMore), sample: items.slice(0, 10).map((it) => ({ net: it.net, start: it.start, end: it.end })) };
  } catch (e) { return { error: err(e) }; }
};

// ---- 删掉已有的铺铜边界（工程由 WishBoard 构建，铺铜都是第 8 步的产物）
const old = (await eda.pcb_PrimitivePour.getAll()) || [];
out.deleted = 0;
if (!A.preserve && old.length) { try { await eda.pcb_PrimitivePour.delete(old.map((p) => p.getState_PrimitiveId())); out.deleted = old.length; } catch (e) { out.errors.push(`删除旧铺铜：${err(e)}`); } }

// ---- 按声明建铺铜边界（先保留孤岛）
const created = A.preserve ? old.map(p => ({id:p.getState_PrimitiveId(), net:p.getState_Net(), layer:p.getState_Layer()})) : [];
for (const decl of A.preserve ? [] : A.pours || []) {
  const o = Array.isArray(decl.outline) && decl.outline.length === 4 ? decl.outline.map(Number) : [bx1, by1, bx2, by2];
  const x1 = Math.max(Math.min(o[0], o[2]), bx1 + inset); const x2 = Math.min(Math.max(o[0], o[2]), bx2 - inset);
  const y1 = Math.max(Math.min(o[1], o[3]), by1 + inset); const y2 = Math.min(Math.max(o[1], o[3]), by2 - inset);
  const border = ['R', x1, y2, x2 - x1, y2 - y1, 0, 0];
  for (const layer of decl.layers || [1, 2]) {
    try {
      const poly = eda.pcb_MathPolygon.createPolygon(border);
      const p = await eda.pcb_PrimitivePour.create(decl.net, layer, poly, 'solid', true, `${decl.net} L${layer}`, 0, 10, false);
      created.push({ id: p && p.getState_PrimitiveId(), net: decl.net, layer, border });
    } catch (e) { out.errors.push(`建铺铜 ${decl.net} L${layer}：${err(e)}`); }
  }
}
out.created = created;
try { await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); } catch (e) { out.errors.push(`重铺：${err(e)}`); }
out.before = toMil(await readFills());

// ---- 删除孤岛：改成不保留孤岛再重铺
if (removeIslands) {
  for (const c of created) {
    try { await eda.pcb_PrimitivePour.modify(c.id, { preserveSilos: false }); } catch (e) { out.errors.push(`改为删除孤岛 ${c.id}：${err(e)}`); }
  }
  try { await eda.pcb_PrimitivePour.rebuildAllCopperRegions(); } catch (e) { out.errors.push(`删除孤岛后重铺：${err(e)}`); }
  out.after = toMil(await readFills());
} else {
  out.after = out.before;
}
out.ratlines = await ratlines();
if (A.save !== false) { try { out.saved = await eda.pcb_Document.save(); } catch (e) { out.errors.push(`保存：${err(e)}`); } }
return out;
