// pour_fill.js - fill the pour borders created by `eda.js pour` (its per-pour
// rebuildCopperRegion() returned nothing in lceda-pro 4.1.126) and report what
// copper resulted. Body of an async function for:
//   node scripts/eda.js run --dir <project> --file tools/pour_fill.js --pcb
const out = {};
const err = (e) => String((e && e.message) || e);
const pcbDocs = await pcbsOf();   // (the --pcb preamble already declares `pcbs`)
const tab = await eda.dmt_EditorControl.openDocument(pcbDocs[0].uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = err(e); }
try {
  const borders = await eda.pcb_PrimitivePour.getAll();
  out.borders = (borders || []).map((p) => {
    let src = null;
    try { src = p.getState_ComplexPolygon().getSource(); } catch (e) { src = err(e); }
    return { id: p.getState_PrimitiveId(), net: p.getState_Net(), layer: p.getState_Layer(), name: p.getState_PourName(),
             priority: p.getState_PourPriority(), preserveSilos: p.getState_PreserveSilos(), polygon: src };
  });
} catch (e) { out.bordersErr = err(e); }
try {
  const poured = await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
  out.poured = (poured || []).map((q) => {
    const r = { id: q.getState_PrimitiveId() };
    try { r.pourId = q.getState_PourPrimitiveId(); } catch (e) { /* optional */ }
    try { r.layer = q.getState_Layer(); } catch (e) { /* optional */ }
    try { r.net = q.getState_Net(); } catch (e) { /* optional */ }
    try {
      const fills = q.getState_PourFills();
      r.fills = (fills || []).length;
      r.fillPathLens = (fills || []).slice(0, 12).map((f) => {
        try { const s = f.path || (f.getSource && f.getSource()); return Array.isArray(s) ? s.length : (s ? JSON.stringify(s).length : 0); } catch (e) { return -1; }
      });
    } catch (e) { r.fillsErr = err(e); }
    return r;
  });
} catch (e) { out.rebuildErr = err(e); }
try { out.saved = await eda.pcb_Document.save(); } catch (e) { out.saveErr = err(e); }
return out;
