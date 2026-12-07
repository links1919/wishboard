// pcb_drc.js - run the CLIENT's PCB DRC (authoritative; the skill's drc.js is an
// AABB approximation). Body of an async function for:
//   node scripts/eda.js run --dir <project> --file tools/pcb_drc.js --pcb
// Returns the active rule-set name and rules, the boolean gate, and the
// flattened violation list from checkDetailed (v4.1.93+; an INCOMPLETE_RESULT
// error means some rule failed to run and must not be read as a pass).
const out = {};
const step = async (key, fn) => {
  try { out[key] = await fn(); } catch (e) { out[key + 'Err'] = String((e && e.message) || e); }
};
const pcbDocs = await pcbsOf();
const tab = await eda.dmt_EditorControl.openDocument(pcbDocs[0].uuid);
await step('ready', () => eda.dmt_EditorControl.waitForDocumentReady(tab, 60000));
await step('ruleName', () => eda.pcb_Drc.getCurrentRuleConfigurationName());
await step('rules', () => eda.pcb_Drc.getCurrentRuleConfiguration());
await step('passed', () => eda.pcb_Drc.check(true, false, false));
await step('detailed', () => eda.pcb_Drc.checkDetailed({ includeGroups: true }));
if (out.detailed && Array.isArray(out.detailed.violations)) {
  const by = {};
  for (const v of out.detailed.violations) {
    const k = [v.ruleName || v.rule || v.type || '?', v.level || v.severity || ''].join(' | ');
    by[k] = (by[k] || 0) + 1;
  }
  out.byRule = by;
}
return out;
