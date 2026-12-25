// readback.js —— 构建后回读（任务 04）：把客户端 PCB 上的器件、焊盘（含钻孔）、走线、圆弧、过孔、填充区、铺铜和飞线全部读出来。
// 运行：`eda.js run --pcb`，本文件是一个 async 函数体。args = { ratlines: true }。
// 返回原始数据，由 src/client/readback.js 转成 design.json 的 pcb.tracks / pcb.vias，或提取通孔焊盘的钻孔数据。
// 用途：第 6 节客户端自动布线回读（基准 B4）；任务 05 的增量修订（用户在客户端里手动改过走线后读回来）；
//       第 3 节钻孔信息（官方 --geometry 对库器件不输出钻孔，工程文件里有）。
// 坐标与工程文件一致：mil，Y 向上。
const err = (e) => String((e && e.message) || e);
const A = (typeof __args === 'object' && __args) || {};
const out = { errors: [] };
const r3 = (v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
const plain = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; } };
const tryGet = (o, m) => { try { return typeof o[m] === 'function' ? o[m]() : undefined; } catch (e) { return undefined; } };

try {
  const outlines = (await eda.pcb_PrimitivePolyline.getAll()).filter((p) => p.getState_Layer() === 11);
  out.boardOutline = outlines.map((p) => plain(p.getState_Polygon().getSource()));
} catch (e) { out.errors.push(`板框：${err(e)}`); }

try {
  out.copperLayers = (await eda.pcb_Layer.getAllLayers()).filter((l) => (l.id === 1 || l.id === 2 || (l.id >= 15 && l.id <= 46)) && l.layerStatus !== 0).length;
} catch (e) { out.errors.push(`层数：${err(e)}`); }

const refOf = {};
out.components = [];
try {
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
    const id = c.getState_PrimitiveId();
    const rec = { id, ref: tryGet(c, 'getState_Designator') || null, x: r3(tryGet(c, 'getState_X')), y: r3(tryGet(c, 'getState_Y')), rotation: tryGet(c, 'getState_Rotation'), layer: tryGet(c, 'getState_Layer'), pads: [] };
    try {
      for (const p of (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)) || []) refOf[p.getState_PrimitiveId()] = rec.ref;
    } catch (e) { out.errors.push(`${rec.ref} 的焊盘：${err(e)}`); }
    out.components.push(rec);
  }
} catch (e) { out.errors.push(`器件：${err(e)}`); }
const byRef = new Map(out.components.map((c) => [c.ref, c]));

out.freePads = [];
try {
  for (const p of await eda.pcb_PrimitivePad.getAll()) {
    const pid = p.getState_PrimitiveId();
    const rec = {
      id: pid, num: tryGet(p, 'getState_PadNumber'), net: tryGet(p, 'getState_Net') || null,
      x: r3(tryGet(p, 'getState_X')), y: r3(tryGet(p, 'getState_Y')), layer: tryGet(p, 'getState_Layer'), rotation: tryGet(p, 'getState_Rotation'),
      pad: plain(tryGet(p, 'getState_Pad')), hole: plain(tryGet(p, 'getState_Hole')), plated: tryGet(p, 'getState_Metallization')
    };
    const ref = refOf[pid];
    if (ref && byRef.has(ref)) byRef.get(ref).pads.push(rec); else out.freePads.push(rec);
  }
} catch (e) { out.errors.push(`焊盘：${err(e)}`); }

try {
  out.lines = ((await eda.pcb_PrimitiveLine.getAll()) || []).map((l) => ({
    id: l.getState_PrimitiveId(), net: l.getState_Net() || null, layer: l.getState_Layer(), width: r3(l.getState_LineWidth()),
    from: [r3(l.getState_StartX()), r3(l.getState_StartY())], to: [r3(l.getState_EndX()), r3(l.getState_EndY())]
  }));
} catch (e) { out.errors.push(`走线：${err(e)}`); }
try {
  out.arcs = ((await eda.pcb_PrimitiveArc.getAll()) || []).map((a) => ({
    id: a.getState_PrimitiveId(), net: tryGet(a, 'getState_Net') || null, layer: tryGet(a, 'getState_Layer'), width: r3(tryGet(a, 'getState_LineWidth')),
    from: [r3(tryGet(a, 'getState_StartX')), r3(tryGet(a, 'getState_StartY'))], to: [r3(tryGet(a, 'getState_EndX')), r3(tryGet(a, 'getState_EndY'))], angle: tryGet(a, 'getState_ArcAngle')
  }));
} catch (e) { out.errors.push(`圆弧：${err(e)}`); }
try {
  out.vias = ((await eda.pcb_PrimitiveVia.getAll()) || []).map((v) => ({
    id: v.getState_PrimitiveId(), net: v.getState_Net() || null, at: [r3(v.getState_X()), r3(v.getState_Y())],
    diameter: r3(v.getState_Diameter()), drill: r3(v.getState_HoleDiameter())
  }));
} catch (e) { out.errors.push(`过孔：${err(e)}`); }
try {
  out.fills = ((await eda.pcb_PrimitiveFill.getAll()) || []).map((f) => ({ id: f.getState_PrimitiveId(), net: tryGet(f, 'getState_Net') || null, layer: tryGet(f, 'getState_Layer') }));
} catch (e) { out.errors.push(`填充区：${err(e)}`); }
try {
  out.pours = ((await eda.pcb_PrimitivePour.getAll()) || []).map((p) => ({ id: p.getState_PrimitiveId(), net: tryGet(p, 'getState_Net') || null, layer: tryGet(p, 'getState_Layer') }));
} catch (e) { out.errors.push(`铺铜：${err(e)}`); }
if (A.ratlines !== false) {
  try {
    try { await eda.pcb_Document.startCalculatingRatline(); } catch (e) { /* 可选 */ }
    const r = await eda.pcb_Document.getRatlines();
    const items = (r && r.items) || [];
    const byNet = {};
    for (const it of items) byNet[it.net || ''] = (byNet[it.net || ''] || 0) + 1;
    out.ratlines = { total: r && typeof r.total === 'number' ? r.total : items.length, byNet };
  } catch (e) { out.errors.push(`飞线：${err(e)}`); }
}
return out;
