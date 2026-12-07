// pour_gnd.js - GND copper pour on both layers, with an explicit border.
// Body of an async function for:
//   node scripts/eda.js run --dir <project> --file tools/pour_gnd.js --pcb --args '{"inset":20}'
//
// Why not `eda.js pour`: its border is ['R', minX, minY, w, h], but in this
// client an 'R' polygon is anchored at the min-x / MAX-y corner and extends
// toward -y (the board outline is ['R', 0, 1100, 1900, 1100]; API coordinates
// equal file coordinates, logs probe-coords). With minY as the anchor the
// border lands below the board and the fill is empty (logs pour-gnd/pour-fill-2).
//
// Steps: delete every existing pour border, create one GND border per copper
// layer inset `inset` mil from the board outline, rebuild all copper regions,
// read back border + fill, save.
const out = {};
const err = (e) => String((e && e.message) || e);
const inset = Number((__args && __args.inset) || 20);
const pcbDocs = await pcbsOf();
const tab = await eda.dmt_EditorControl.openDocument(pcbDocs[0].uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = err(e); }

// board outline -> border rectangle
const outline = (await eda.pcb_PrimitivePolyline.getAll()).find((p) => p.getState_Layer() === 11);
const src = outline.getState_Polygon().getSource();   // ['R', x, yTop, w, h, rot, round]
if (src[0] !== 'R') throw new Error('board outline is not a rectangle: ' + JSON.stringify(src));
const [ , bx, byTop, bw, bh] = src;
const border = ['R', bx + inset, byTop - inset, bw - 2 * inset, bh - 2 * inset, 0, 0];
out.boardOutline = src;
out.border = border;

const old = await eda.pcb_PrimitivePour.getAll();
out.deleted = old && old.length ? await eda.pcb_PrimitivePour.delete(old.map((p) => p.getState_PrimitiveId())) : 'none';

out.created = [];
for (const layer of [1, 2]) {
  try {
    const poly = eda.pcb_MathPolygon.createPolygon(border);
    const p = await eda.pcb_PrimitivePour.create('GND', layer, poly, 'solid', false, `GND pour L${layer}`, layer === 1 ? 0 : 0, 10, false);
    out.created.push({ layer, id: p && p.getState_PrimitiveId(), src: p && p.getState_ComplexPolygon().getSource() });
  } catch (e) { out.created.push({ layer, err: err(e) }); }
}
try {
  const poured = await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
  out.rebuilt = (poured || []).length;
} catch (e) { out.rebuildErr = err(e); }

// read back the fills
try {
  const fills = await eda.pcb_PrimitivePoured.getAll();
  out.fills = (fills || []).map((q) => {
    const r = { id: q.getState_PrimitiveId() };
    for (const k of ['getState_PourPrimitiveId', 'getState_Layer', 'getState_Net']) {
      try { r[k.replace('getState_', '')] = q[k](); } catch (e) { /* optional */ }
    }
    try { const f = q.getState_PourFills(); r.regions = (f || []).length; } catch (e) { r.regionsErr = err(e); }
    return r;
  });
} catch (e) { out.fillsErr = err(e); }
try { out.saved = await eda.pcb_Document.save(); } catch (e) { out.saveErr = err(e); }
return out;
