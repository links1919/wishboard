// pcb-drc.js —— 客户端 PCB DRC（任务 04，由基线 tools/pcb_drc.js 改写）。官方 drc.js 是外接框近似，客户端 DRC 才是准的。
// 运行：`eda.js run --pcb`，本文件是一个 async 函数体。args = { includeRules: false }。
// 返回原始数据，由 src/client/parse.js 的 parsePcbDrc 归一成统一格式：
//   ruleName（当前规则集）、passed（check 的布尔结论）、detailed（checkDetailed：state、totalCount、violations、groups），
//   objects：违规里出现的图元 id → { type, net, ref, num, layer }，用来给每条违规补上网络和位号（客户端的违规只给图元 id）。
// checkDetailed 报 INCOMPLETE_RESULT（有规则没跑完）时不能当作通过，parse.js 会把它判为不通过。
const err = (e) => String((e && e.message) || e);
const A = (typeof __args === 'object' && __args) || {};
const out = {};
const step = async (key, fn) => { try { out[key] = await fn(); } catch (e) { out[`${key}Err`] = err(e); } };
await step('ruleName', () => eda.pcb_Drc.getCurrentRuleConfigurationName());
if (A.includeRules) await step('rules', () => eda.pcb_Drc.getCurrentRuleConfiguration());
await step('passed', () => eda.pcb_Drc.check(true, false, false));
await step('detailed', () => eda.pcb_Drc.checkDetailed({ includeGroups: true }));

// 图元 id → 网络、位号
const ids = new Set();
for (const v of (out.detailed && out.detailed.violations) || []) for (const k of ['obj1', 'obj2', 'obj3']) if (v[k]) ids.add(String(v[k]));
const objects = {};
if (ids.size) {
  const refOf = {};
  try {
    for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
      const ref = c.getState_Designator();
      try {
        for (const p of (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.getState_PrimitiveId())) || []) refOf[p.getState_PrimitiveId()] = ref;
      } catch (e) { /* 可选 */ }
    }
  } catch (e) { out.compErr = err(e); }
  const add = (type, list, fn) => { for (const o of list || []) { const id = o.getState_PrimitiveId(); if (ids.has(String(id))) objects[id] = { type, ...fn(o) }; } };
  try { add('pad', await eda.pcb_PrimitivePad.getAll(), (p) => ({ net: p.getState_Net() || null, num: p.getState_PadNumber(), layer: p.getState_Layer(), ref: refOf[p.getState_PrimitiveId()] || null })); } catch (e) { out.padErr = err(e); }
  try { add('via', await eda.pcb_PrimitiveVia.getAll(), (v) => ({ net: v.getState_Net() || null })); } catch (e) { out.viaErr = err(e); }
  try { add('track', await eda.pcb_PrimitiveLine.getAll(), (l) => ({ net: l.getState_Net() || null, layer: l.getState_Layer() })); } catch (e) { out.lineErr = err(e); }
  try { add('fill', await eda.pcb_PrimitiveFill.getAll(), (f) => ({ net: f.getState_Net ? f.getState_Net() || null : null, layer: f.getState_Layer ? f.getState_Layer() : null })); } catch (e) { out.fillErr = err(e); }
}
out.objects = objects;
return out;
