// sch_polish.tmpl.js (v3) - client half of tools/sch_polish.py (PLAN is prepended).
// Run through: node scripts/eda.js run --dir <project> --file tools/sch_polish.gen.js
// 1) component text rows through the SOURCE API (sch_SourcePrimitiveComponent.updateAttribute,
//    the call the builder itself uses);
// 2) SOURCE remove of every wire that must lose its name, SOURCE add (no net) of
//    the one wire per power-flag group that ends on the flag;
// 3) wait for persistence, open the page and draw the remaining wires with the
//    CANVAS API (no net) in BFS order: each lands on its group and merges into it
//    (separate wire groups are not connected in this client unless named alike);
// 4) move the kept wire names (CANVAS attribute API: x, y, rotation), save.
const pages = await pagesOf();
const page = pages[0];
const projectId = (await eda.dmt_Project.getCurrentProjectInfo()).uuid;
const schs = await eda.dmt_Schematic.getAllSchematicsInfo();
const sch = schs.find((s) => s.uuid === page.parentSchematicUuid) || schs[0];
const identity = { projectId, schematicName: sch.name, pageName: page.name };
const out = { identity, attrs: [], remove: [], readd: [], merges: [], labels: [] };
const err = (e) => String((e && e.message) || e);

for (const a of PLAN.attrs) {
  const rec = { ref: a.ref, key: a.key };
  try {
    const g = await eda.sch_SourcePrimitiveComponent.get({ ...identity, designator: a.ref });
    const detail = g && g.ok !== false ? (g.value || g) : null;
    const id = detail && (detail.primitiveId || detail.id);
    if (!id) { rec.err = (g && g.error && g.error.message) || 'component not found'; out.attrs.push(rec); continue; }
    const opt = { ...identity, primitiveId: id, key: a.key, valueVisible: a.visible };
    if (a.x !== undefined) { opt.x = a.x; opt.y = a.y; opt.rotation = a.rotation || 0; }
    const r = await eda.sch_SourcePrimitiveComponent.updateAttribute(opt);
    rec.ok = !!(r && r.ok !== false);
    if (!rec.ok) rec.err = JSON.stringify((r && r.error) || 'updateAttribute failed');
  } catch (e) { rec.err = err(e); }
  out.attrs.push(rec);
}

for (const s of PLAN.remove) {
  const rec = { wire: s.wire, net: s.net, id: s.wid };
  try {
    const r = await eda.sch_SourcePrimitiveWire.remove({ ...identity, primitiveId: s.wid });
    rec.ok = !!(r && r.ok !== false);
    if (!rec.ok) rec.err = JSON.stringify(r && r.error);
  } catch (e) { rec.err = err(e); }
  out.remove.push(rec);
}
for (const s of PLAN.readd) {
  const rec = { wire: s.wire, net: s.net };
  try {
    const r = await eda.sch_SourcePrimitiveWire.add({ ...identity, line: s.line });
    rec.ok = !!(r && r.ok !== false);
    if (rec.ok) { rec.id = r.value && r.value.primitiveId; rec.newNet = r.value ? r.value.net : null; }
    else rec.err = JSON.stringify(r && r.error);
  } catch (e) { rec.err = err(e); }
  out.readd.push(rec);
}
try { out.persist = await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 60000 }); }
catch (e) { out.persistErr = err(e); }

const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); }
catch (e) { out.readyErr = err(e); }
for (const m of PLAN.merges) {
  const rec = { wire: m.wire, net: m.net };
  try {
    const w = await eda.sch_PrimitiveWire.create(m.flat);
    rec.ok = !!w;
    if (w) { rec.id = w.getState_PrimitiveId(); rec.groupNet = w.getState_Net(); }
  } catch (e) { rec.err = err(e); }
  out.merges.push(rec);
}
for (const l of PLAN.labels) {
  const rec = { id: l.id, net: l.net, want: [l.x, l.y, l.rotation || 0] };
  try {
    const m = await eda.sch_PrimitiveAttribute.modify(l.id, { x: l.x, y: l.y, rotation: l.rotation || 0 });
    rec.ok = !!m;
    if (m) rec.got = [m.getState_X(), m.getState_Y(), m.getState_Rotation()];
  } catch (e) { rec.err = err(e); }
  out.labels.push(rec);
}
try { out.saved = await eda.sch_Document.save(); } catch (e) { out.saveErr = err(e); }
const okCount = (k) => out[k].filter((r) => r.ok).length;
out.summary = {
  attrs: `${okCount('attrs')}/${out.attrs.length}`, remove: `${okCount('remove')}/${out.remove.length}`,
  readd: `${okCount('readd')}/${out.readd.length}`, merges: `${okCount('merges')}/${out.merges.length}`,
  labels: `${okCount('labels')}/${out.labels.length}`
};
return out;
