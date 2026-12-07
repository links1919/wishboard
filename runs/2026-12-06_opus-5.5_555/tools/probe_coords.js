// probe_coords.js - one-off probe: how do API coordinates relate to the .epcb2
// file coordinates (via / track / board outline / pour border)?
// Run: node scripts/eda.js run --dir <project> --file tools/probe_coords.js --pcb
const out = {};
const err = (e) => String((e && e.message) || e);
const docs = await pcbsOf();
const tab = await eda.dmt_EditorControl.openDocument(docs[0].uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = err(e); }
try {
  const vias = await eda.pcb_PrimitiveVia.getAll();
  out.vias = (vias || []).slice(0, 3).map((v) => ({ id: v.getState_PrimitiveId(), x: v.getState_X(), y: v.getState_Y(), net: v.getState_Net() }));
} catch (e) { out.viasErr = err(e); }
try {
  const lines = await eda.pcb_PrimitiveLine.getAll();
  out.lines = (lines || []).slice(0, 2).map((l) => ({ id: l.getState_PrimitiveId(), net: l.getState_Net(), sx: l.getState_StartX(), sy: l.getState_StartY(), ex: l.getState_EndX(), ey: l.getState_EndY() }));
} catch (e) { out.linesErr = err(e); }
try {
  const polys = await eda.pcb_PrimitivePolyline.getAll();
  out.polylines = (polys || []).filter((p) => p.getState_Layer() === 11).slice(0, 2).map((p) => {
    let src = null; try { src = p.getState_Polygon().getSource(); } catch (e) { src = err(e); }
    return { id: p.getState_PrimitiveId(), layer: p.getState_Layer(), src };
  });
} catch (e) { out.polylinesErr = err(e); }
try {
  const pours = await eda.pcb_PrimitivePour.getAll();
  out.pours = (pours || []).map((p) => ({ id: p.getState_PrimitiveId(), layer: p.getState_Layer(), src: p.getState_ComplexPolygon().getSource() }));
} catch (e) { out.poursErr = err(e); }
try {
  const comps = await eda.pcb_PrimitiveComponent.getAll();
  out.comps = (comps || []).filter((c) => ['J1', 'J2', 'U1'].includes(c.getState_Designator())).map((c) => ({ ref: c.getState_Designator(), x: c.getState_X(), y: c.getState_Y(), rot: c.getState_Rotation() }));
} catch (e) { out.compsErr = err(e); }
return out;
