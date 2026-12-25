// parts.js —— 立创器件库：搜索，或把一批编号放到载体工程上再导出。async 函数体。
// args = { mode:'search', words } | { mode:'fetch', codes, save }
const A = (typeof __args === 'object' && __args) || {};
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (e) => String((e && e.message) || e);
const retry = async (fn) => {
  let last;
  for (let i = 0; i < 10; i += 1) {
    try { return await fn(); } catch (e) { last = e; await nap(1000); }
  }
  throw last;
};
const sys = await eda.lib_LibrariesList.getSystemLibraryUuid();
// 库列表是懒加载的，新会话要等几秒：先列一次库、空查一次，之后重试
try { await eda.lib_LibrariesList.getAllLibrariesList(); } catch (e) { /* 预热 */ }
try { await eda.lib_Device.searchByProperties({ supplierId: 'C7950' }, sys, undefined, undefined, 1, 1); } catch (e) { /* 预热 */ }
const prop = (d) => d.otherProperty || {};
const codeOf = (d) => prop(d)['Supplier Part'] || d.supplierId || '';

if (A.mode === 'search') {
  const pick = (d) => ({
    code: codeOf(d), name: prop(d)['Manufacturer Part'] || d.name,
    package: prop(d)['Supplier Footprint'] || d.footprintName || (d.footprint && d.footprint.name) || '',
    maker: prop(d).Manufacturer || d.manufacturer || '',
    description: d.description || prop(d)['LCSC Part Name'] || '',
    tags: JSON.stringify(d.classification || ''),
    class: prop(d)['JLCPCB Part Class'] || ''
  });
  const out = [];
  for (const word of A.words) {
    // 关键字里带 basic，库会只返回基础库件；两次结果合起来
    const all = [];
    const keys = [`${word} basic`, word];
    // 带数字的小词单独再搜一次：“LDO 3.3V SOT-23-5”里的类别词常让库搜不到东西
    const numbered = word.split(/\s+/).filter((t) => /\d/.test(t)).join(' ');
    if (numbered && numbered !== word) keys.push(numbered);
    for (const key of keys) all.push(...(await retry(() => eda.lib_Device.search(key, sys, undefined, undefined, 100, 1)) || []));
    out.push(all.map(pick));
  }
  return out;
}

try { await eda.dmt_Project.waitForReady(); } catch (e) { /* 旧版本没有 */ }
let schs = [], pages = [];
for (let i = 0; i < 30 && !(schs.length && pages.length); i += 1) {
  if (i) await nap(700);
  schs = await eda.dmt_Schematic.getAllSchematicsInfo() || [];
  pages = await eda.dmt_Schematic.getAllSchematicPagesInfo() || [];
}
if (!schs.length || !pages.length) throw new Error('载体工程里没有原理图页');
const projectId = schs[0].parentProjectUuid;
const errors = {};
let added = 0;
// 同一编号可能返回两条，其中一条只有名字没有属性
const exact = (list, code) => [].concat(list || []).filter((d) => d && codeOf(d) === code)
  .sort((x, y) => !!prop(y)['Manufacturer Part'] - !!prop(x)['Manufacturer Part'])[0];
// 一次问全部编号，比逐个查快得多；这批偶尔漏几个，漏掉的下面单独再查
let batch = [];
try { batch = await retry(() => eda.lib_Device.getByLcscIds(A.codes, sys, true)); } catch (e) { /* 逐个查 */ }
for (const [i, code] of A.codes.entries()) {
  try {
    let d = exact(batch, code);
    if (!d) d = exact(await retry(() => eda.lib_Device.searchByProperties({ supplierId: code }, sys, undefined, undefined, 5, 1)), code);
    if (!d) d = exact(await retry(() => eda.lib_Device.getByLcscIds([code], sys, true)), code);
    if (!d) { errors[code] = { kind: 'none' }; continue; }
    const r = await eda.sch_SourcePrimitiveComponent.add({ projectId, schematicName: schs[0].name, pageName: pages[0].name,
      libraryUuid: sys, name: d.name, x: 200 + 300 * (i % 5), y: -200 - 300 * Math.floor(i / 5), rotation: 0 });
    if (r && r.ok === false) errors[code] = { kind: 'add', text: (r.error && r.error.message) || JSON.stringify(r.error) };
    else added += 1;
  } catch (e) { errors[code] = { kind: 'net', text: err(e) }; }
}
if (added) {
  await eda.sch_SourceDocument.waitForPersistReady({ projectId });
  const file = await eda.sys_FileManager.getProjectFile('parts', undefined, 'epro2');
  if (!file) throw new Error('客户端没有导出工程');
  await eda.sys_FileSystem.saveFileToFileSystem(A.save, file);
}
return { errors, added };
