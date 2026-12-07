// probe_merge.js - one-off probe: does a CANVAS wire drawn without a net, whose
// vertex lands on an existing (unnamed, flag-connected) wire group, merge into
// that group, and what net / NET attribute does it end up with?
// Args: {"removeId": "<source wire group to replace>", "line": [x1,y1,x2,y2,...], "hostId": "<group it should join>"}
const pages = await pagesOf();
const page = pages[0];
const projectId = (await eda.dmt_Project.getCurrentProjectInfo()).uuid;
const schs = await eda.dmt_Schematic.getAllSchematicsInfo();
const sch = schs.find((s) => s.uuid === page.parentSchematicUuid) || schs[0];
const identity = { projectId, schematicName: sch.name, pageName: page.name };
const out = {};
const err = (e) => String((e && e.message) || e);
out.remove = await eda.sch_SourcePrimitiveWire.remove({ ...identity, primitiveId: __args.removeId });
out.persist = await eda.sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs: 60000 });
const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000);
const attrsOf = async (id) => {
  try {
    const ids = await eda.sch_PrimitiveAttribute.getAllPrimitiveId(id);
    const as = ids && ids.length ? await eda.sch_PrimitiveAttribute.get(ids) : [];
    return (as || []).map((a) => ({ id: a.getState_PrimitiveId(), key: a.getState_Key(), value: a.getState_Value(), visible: a.getState_ValueVisible() }));
  } catch (e) { return err(e); }
};
try {
  const host = await eda.sch_PrimitiveWire.get(__args.hostId);
  out.hostBefore = host ? { id: host.getState_PrimitiveId(), net: host.getState_Net(), line: host.getState_Line() } : null;
} catch (e) { out.hostBeforeErr = err(e); }
try {
  const w = await eda.sch_PrimitiveWire.create(__args.line);
  out.created = w ? { id: w.getState_PrimitiveId(), net: w.getState_Net(), line: w.getState_Line() } : null;
  if (w) out.createdAttrs = await attrsOf(w.getState_PrimitiveId());
} catch (e) { out.createErr = err(e); }
try {
  const host = await eda.sch_PrimitiveWire.get(__args.hostId);
  out.hostAfter = host ? { id: host.getState_PrimitiveId(), net: host.getState_Net(), line: host.getState_Line() } : null;
  out.hostAttrs = await attrsOf(__args.hostId);
} catch (e) { out.hostAfterErr = err(e); }
try { out.saved = await eda.sch_Document.save(); } catch (e) { out.saveErr = err(e); }
return out;
