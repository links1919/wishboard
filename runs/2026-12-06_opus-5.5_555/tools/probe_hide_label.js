// probe_hide_label.js - one-off probe: hide one wire NET label through the
// canvas API (the source API's updateAttribute only addresses components:
// probe 1 returned PRIMITIVE_NOT_FOUND for a wire id).
// Run: node scripts/eda.js run --dir <project> --file probe_hide_label.js --args '{"attr":"<ATTR id>"}'
const pages = await pagesOf();
const page = pages[0];
const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
const out = { page: page.name, tab };
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = String((e && e.message) || e); }
const id = __args.attr;
try {
  const a = await eda.sch_PrimitiveAttribute.get(id);
  out.before = a ? { key: a.getState_Key(), value: a.getState_Value(), visible: a.getState_ValueVisible(), x: a.getState_X(), y: a.getState_Y() } : null;
  const m = await eda.sch_PrimitiveAttribute.modify(id, { valueVisible: false });
  out.modified = !!m;
  const b = await eda.sch_PrimitiveAttribute.get(id);
  out.after = b ? { visible: b.getState_ValueVisible() } : null;
} catch (e) { out.err = String((e && e.message) || e); }
try { out.saved = await eda.sch_Document.save(); } catch (e) { out.saveErr = String((e && e.message) || e); }
return out;
