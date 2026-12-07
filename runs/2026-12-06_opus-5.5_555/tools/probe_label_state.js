// probe_label_state.js - one-off probe: in a FRESH session, what visibility does the
// client report for wire NET attributes that are hidden on disk, and does the
// PNG export of the same page draw them? Args: {"ids": ["<ATTR id>", ...]}
const pages = await pagesOf();
const page = pages[0];
const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
const out = { ready: await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000), attrs: [] };
for (const id of __args.ids) {
  try {
    const a = await eda.sch_PrimitiveAttribute.get(id);
    out.attrs.push(a ? { id, key: a.getState_Key(), value: a.getState_Value(), visible: a.getState_ValueVisible(), x: a.getState_X(), y: a.getState_Y() } : { id, missing: true });
  } catch (e) { out.attrs.push({ id, err: String((e && e.message) || e) }); }
}
const f = await eda.sch_ManufactureData.getPngFile('probe');
const buf = new Uint8Array(await f.arrayBuffer());
let s = '';
for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
out.png = btoa(s);
return out;
