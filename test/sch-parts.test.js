// wish part：从导出工程里抠器件、去个人信息、缓存、错误提示。客户端用假对象，工程是合成的。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeZip } from '../src/client/zip.js';
import { openProject } from '../src/import/project.js';
import { parseEpru } from '../src/import/epru.js';
import { carrierProject, fetchMany, fetchParts, searchParts, searchMany, stockOf, withStock } from '../src/client/parts.js';
import { COMMON, commonParts } from '../src/sch/common-parts.js';
import { partOf, extractParts } from '../src/sch/library.js';
import { command } from '../src/cli/commands/part.js';

process.env.WISHBOARD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-part-test-'));
test.after(() => fs.rmSync(process.env.WISHBOARD_HOME, { recursive: true, force: true }));

const rec = (type, id, body) => `${JSON.stringify({ type, ticket: 1, id })}||${JSON.stringify(body)}|`;
const head = (docType, uuid) => `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, client: 'machine01', uuid, user: { nickname: '某人', username: 'someone' } })}|`;
const attr = (id, parentId, key, value) => rec('ATTR', id, { parentId, key, value });

function exported() {
  const lines = [
    head('SYMBOL', 'sym1'), rec('PART', 'R.1', {}), rec('PART', 'R.2', {}),
    ...[['p10', '10', 'R.2', 20], ['p2', '2', 'R.1', 10]].flatMap(([id, num, part, x]) => [
      rec('PIN', id, { partId: part, x, y: -5 }), attr(`${id}n`, id, 'Pin Number', num), attr(`${id}m`, id, 'Pin Name', `N${num}`)]),
    head('FOOTPRINT', 'fp1'), rec('META', 'META', { title: 'R0603' }),
    head('DEVICE', 'dev1'), rec('META', 'META', { title: 'RES_C1', attributes: {
      'Supplier Part': 'C1', 'Manufacturer Part': 'ABC-10K', Value: '10kΩ', Designator: 'R?', Symbol: 'sym1', Footprint: 'fp1' } })
  ];
  return writeZip([['工程.epru', `${lines.join('\n')}\n`, true]]);
}

const fake = (errors = {}) => {
  const calls = [];
  return { calls, fetch: async (codes) => { calls.push(codes); return { errors, epro2: exported() }; } };
};

test('取器件：缓存、引脚、去个人信息、缓存命中不再启动客户端', async () => {
  const driver = fake();
  assert.deepEqual((await fetchParts(['c1'], { driver })).ok, ['C1']);
  const p = partOf('C1');
  assert.deepEqual([p.name, p.value, p.prefix, p.device, p.symbol, p.footprint], ['ABC-10K', '10kΩ', 'R', 'dev1', 'sym1', 'fp1']);
  assert.deepEqual(p.pins, [{ num: '2', name: 'N2', at: [10, -5], part: 'R.1' }, { num: '10', name: 'N10', at: [20, -5], part: 'R.2' }]);
  assert.deepEqual(p.parts, ['R.1', 'R.2']);
  assert.deepEqual(p.docs.map((d) => d.type), ['DEVICE', 'SYMBOL', 'FOOTPRINT']);
  const all = p.docs.map((d) => d.text).join('\n');
  assert.doesNotMatch(all, /某人|someone|machine01/);
  const { docs, errors } = parseEpru(all);
  assert.equal(errors.length, 0);
  assert.equal(docs.length, 3);
  await fetchParts(['C1'], { driver });
  assert.equal(driver.calls.length, 1);
});

test('部分失败保留成功的，每个失败给一句能照着做的话', async () => {
  fs.rmSync(path.join(process.env.WISHBOARD_HOME, '器件库'), { recursive: true, force: true });
  const r = await fetchParts(['C1', 'C2', 'C3', 'C4'], { driver: fake({ C2: { kind: 'none' }, C3: { kind: 'net', text: 'HTTP 503' } }) });
  assert.deepEqual([r.ok, r.missing], [['C1'], ['C2', 'C3', 'C4']]);
  assert.match(r.reasons.C2, /没有这个编号/);
  assert.match(r.reasons.C3, /检查网络.*wish part get C3/);
  assert.match(r.reasons.C4, /重跑 wish part get C4/);
  assert.throws(() => partOf('C2'), /wish part get C2/);
  assert.throws(() => partOf('abc'), /C 加数字/);
  assert.equal(extractParts(exported(), ['C9']).C9, undefined);
});

test('搜索：去掉社区件、多词按小词命中和基础库排序、常用件并入、联网失败有提示', async () => {
  const item = (code, name, pkg, cls) => ({ code, name, package: pkg, maker: '', description: '', class: cls });
  const driver = { search: async (words) => words.map((w) => (w === 'zzq' ? [item('C5', 'zzq', '', 'Extended Part'), item('C9900000001', 'zzq', '', ''), item('C6', 'zzq', '', 'Basic Part')]
    : [item('C7', 'RES 310k', '0603', 'Basic Part'), item('C8', 'RES 10k', '0603x4', 'Basic Part'), item('C9', 'RES 10kΩ', '0603', 'Extended Part')])) };
  assert.deepEqual((await searchParts('zzq', { driver })).map((i) => [i.code, i.class, i.approx]), [['C6', '基础库', false], ['C5', '扩展库', false]]);
  const [, r] = await searchMany(['zzq', '10k 0603'], { driver });
  assert.deepEqual(r.items.slice(0, 3).map((i) => [i.code, i.approx]), [['C25804', false], ['C9', false], ['C7', true]]);
  assert.ok(r.items.find((i) => i.code === 'C8').approx);
  await assert.rejects(searchParts('zzq', { driver: { search: async () => { throw Error('INTERNAL_ERROR'); } } }), /检查网络/);
});

test('常用表：编号不重复，不开客户端就能查', async () => {
  assert.equal(new Set(COMMON.map((p) => p.code)).size, COMMON.length);
  assert.ok(COMMON.every((p) => /^C\d+$/.test(p.code) && p.name && p.value && p.package && /^(基础|扩展)库$/.test(p.class)));
  assert.ok(commonParts('LDO 3.3V SOT-23-5').some((p) => p.code === 'C82942'));
  assert.deepEqual(commonParts('10k 0603').map((p) => p.code), ['C25804']);
  const out = [];
  process.env.WISH_NO_CLIENT = '1';
  try { assert.equal(await command.run(['common', 'CH340C'], { stdout: (s) => out.push(s) }), 0); } finally { delete process.env.WISH_NO_CLIENT; }
  assert.match(out.join('\n'), /^C84681 \| CH340C/);
});

test('常用表：P 数和型号一致，XH/GH/PH/SH 间距和名称对得上', () => {
  const pitch = { XH2: '2.5mm', GH1: '1.25mm', PH2: '2mm', SH1: '1mm' };
  for (const p of COMMON.filter((x) => /^(XH|GH|PH|SH)/.test(x.category))) {
    assert.ok(p.package.includes(`P=${pitch[p.category.slice(0, 3)]}`), `${p.code} ${p.package}`);
    const n = /(?:XH-|SM0?|BM0?|[BS](?=\dB-PH)|2501WR-S-|2001WR-S-)(\d+)/.exec(p.name)?.[1];
    assert.equal(`${Number(n)}P`, p.value, `${p.code} ${p.name}`);
  }
  for (const p of COMMON.filter((x) => /排/.test(x.category))) {
    const [, rows, per] = /^(\d)x(\d+)P$/.exec(p.value);
    const n = Number(/(?:11|12|254-1)-(\d+)|\*(\d+)P/.exec(p.name).slice(1).find(Boolean));
    assert.equal(n, rows * per, `${p.code} ${p.name} ${p.value}`);
  }
  for (const cat of ['电阻', '电容']) assert.ok(COMMON.filter((p) => p.category === cat).every((p) => ['0603', '0805'].includes(p.package)));
});

test('常用表：俗名能搜到，基础库排在同值同封装的前面，不带词只给概要', async () => {
  const count = (w) => commonParts(w).length;
  for (const w of ['排座', '排母 1x8', 'xh2.54排座', 'XH 4P', 'gh1.25排座', 'PH2.0 2P', 'Qwiic', '黑色排针 40P', '杜邦', '贴片电阻 4.7k', '0805电容 100nF', '0.1uF', '红色LED 0603', '弯针排针']) assert.ok(count(w), w);
  assert.ok(commonParts('排针').every((p) => p.category === '排针'));
  assert.ok(commonParts('xh2.54排座').every((p) => p.category === 'XH2.54 座'));
  for (const [i, p] of COMMON.entries()) {
    if (p.class !== '基础库') continue;
    assert.ok(!COMMON.slice(0, i).some((q) => q.class !== '基础库' && q.category === p.category && q.value === p.value && q.package === p.package), p.code);
  }
  const out = [];
  assert.equal(await command.run(['common'], { stdout: (s) => out.push(s) }), 0);
  assert.ok(out.length < 50);
  assert.match(out.join('\n'), /电阻（\d+）[\s\S]*2\.50 mm/);
});

test('批量取件：分批、跳过已有、中断后接着下、连错两批就停', async () => {
  fs.rmSync(path.join(process.env.WISHBOARD_HOME, '器件库'), { recursive: true, force: true });
  const codes = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
  const project = (list) => writeZip([['工程.epru', `${[head('SYMBOL', 's'), rec('PART', 'P.1', {}), ...list.flatMap((c) => [head('DEVICE', `d${c}`),
    rec('META', 'META', { title: c, attributes: { 'Supplier Part': c, Symbol: 's' } })])].join('\n')}\n`, true]]);
  const calls = [];
  const driver = (broken) => ({ fetch: async (chunk) => {
    calls.push(chunk);
    if (broken(chunk)) throw Error('客户端被占用');
    return { errors: {}, epro2: project(chunk) };
  } });
  const first = await fetchMany(codes, { driver: driver((c) => c[0] !== 'C1'), size: 2, wait: 0 });
  assert.deepEqual([first.fetched, first.missing], [2, ['C3', 'C4', 'C5', 'C6']]);
  assert.match(first.reasons.C3, /整批没取到.*重跑/);
  calls.length = 0;
  const seen = [];
  const second = await fetchMany(codes, { driver: driver(() => false), size: 3, onProgress: (s) => seen.push(s.done) });
  assert.deepEqual([second.skipped, second.fetched, second.missing, seen], [2, 4, [], [3, 4]]);
  assert.deepEqual(calls, [['C3', 'C4', 'C5'], ['C6']]);
  calls.length = 0;
  fs.rmSync(path.join(process.env.WISHBOARD_HOME, '器件库'), { recursive: true, force: true });
  const dead = await fetchMany(codes, { driver: driver(() => true), size: 2, wait: 0 });
  assert.equal(calls.length, 4);
  assert.match(dead.reasons.C5, /没有再试/);
});

test('命令：show 打印引脚表；没有客户端时说清怎么办', async () => {
  const out = [];
  const io = { stdout: (s) => out.push(s) };
  await fetchParts(['C1'], { driver: fake() });
  assert.equal(await command.run(['show', 'C1'], io), 0);
  assert.match(out.join('\n'), /2 个引脚，分 2 个部件[\s\S]*10 {2}N10/);
  process.env.WISH_NO_CLIENT = '1';
  try {
    await assert.rejects(command.run(['search', 'x'], io), /嘉立创EDA专业版/);
    await assert.rejects(command.run(['get', 'C7'], io), /嘉立创EDA专业版/);
  } finally { delete process.env.WISH_NO_CLIENT; }
});

const shelf = (counts) => async (url, { body }) => {
  const { keyword } = JSON.parse(body);
  assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['currentPage', 'keyword', 'pageSize']);
  if (counts[keyword] === 'net') throw Error('ECONNRESET');
  if (counts[keyword] === 'changed') return { ok: true, json: async () => ({ result: [] }) };
  const list = counts[keyword] === undefined ? [] : [{ componentCode: keyword, stockCount: counts[keyword], componentLibraryType: 'base', leastPatchNumber: 20 }];
  return { ok: true, json: async () => ({ data: { componentPageInfo: { list } } }) };
};

test('库存：查不到是未知，不当有货；缺货排后面；命令标出不够的', async () => {
  const fetch = shelf({ C1: 50, C2: 0, C3: 'net', C4: 'changed' });
  const s = await stockOf(['C1', 'C2', 'C3', 'C4', 'C5'], { fetch });
  assert.deepEqual(s.C1, { stock: 50, class: '基础库', min: 20 });
  assert.deepEqual([s.C2.stock, s.C3, s.C4, s.C5.stock], [0, null, null, 0]);
  const [g] = await withStock([{ word: 'x', items: [{ code: 'C2' }, { code: 'C3' }, { code: 'C1' }] }], { fetch });
  assert.deepEqual(g.items.map((i) => [i.code, i.stock]), [['C3', null], ['C1', 50], ['C2', 0]]);
  const real = globalThis.fetch, out = [];
  globalThis.fetch = fetch;
  try {
    assert.equal(await command.run(['stock', 'c1,C2,C3', '--need', '80'], { stdout: (t) => out.push(t) }), 1);
    assert.equal(await command.run(['stock', 'C1', '--need', '50'], { stdout: () => {} }), 0);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(out, ['C1 | 库存 50 | 基础库 | 起贴 20 | 不够（需要 80）', 'C2 | 库存 0 缺货 | 基础库 | 起贴 20', 'C3 | 库存未知']);
});

test('载体工程能按工程格式读回来', () => {
  const p = openProject(carrierProject());
  assert.deepEqual(p.docs.map((d) => d.docType), ['BOARD', 'SCH', 'SCH_PAGE']);
  assert.equal(p.parseErrors.length, 0);
});
