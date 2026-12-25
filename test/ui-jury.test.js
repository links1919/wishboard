// 陪审团：另请一个 AI 站在用户这边看，只提意见。这里用假 AI，板子用仓库自带的测试数据现造。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { brief, copyBoard, createJury, opinions, request, versionOf } from '../src/ui/jury.js';
import { handoff, live, nextStep, saidLog } from '../src/ui/live.js';
import { listen } from '../src/ui/server.js';
import { queue, userMessage } from '../src/ui/events.js';
import { importBoard, newSheet, placeCtx } from '../src/ui/library.js';
import { placeStatus } from '../src/ui/placeflow.js';
import { saveSnapshot } from '../src/ui/place.js';
import { propose } from '../src/sch/workspace.js';
import { initialize } from '../src/stages/create.js';
import { choose, updateNets } from '../src/stages/nets.js';
import { inspect, pass, progress } from '../src/stages/progress.js';
import { load } from '../src/exam/pack.js';

const fixture = 'test/fixtures/adc-module', connect = { action: 'connect', provider: 'claude', executable: process.execPath };
const one = (n, more) => ({ 标题: '毛病' + n, 为什么: '用着不顺手', 器件: ['U1'], 网络: [], 怎么改: '往左挪 ' + n + ' mm', 代价: '只挪一个件', 要改原理图: false, 把握: '查实了', ...more });
const say = (...list) => JSON.stringify({ 意见: list });
const known = { refs: new Set(['U1', 'J2', ...Array.from({ length: 8 }, (_, i) => 'LED' + (i + 1))]), nets: new Set(['VCC']) };

const ends = []; // 先关掉还在轮询的，再删目录
function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jury-test-')), old = process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME = path.join(root, 'home');
  t.after(() => {
    while (ends.length) ends.pop()();
    if (old == null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME = old;
    return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 });
  });
  return root;
}
// 第 2 步做完、等用户确认的板子。
function board(t) {
  const dir = path.join(home(t), 'board');
  fs.mkdirSync(dir);
  initialize(dir, load(fixture));
  updateNets(dir, { ...Object.fromEntries(['$2N42', '$2N43', '$2N45', '$2N46', '$2N49', '$2N52'].map(n => [n, { 角色: '局部电源' }])), MCLK: { 角色: '时钟' } });
  choose(dir, { R13: 'U1', R14: 'U1', R21: 'U1', R22: 'U1', C90: 'U1' });
  pass(dir, '作者', 1);
  fs.copyFileSync(path.join(fixture, '起点.json'), path.join(dir, 'placement.json'));
  assert.equal(inspect(dir, 2).ok, true);
  return dir;
}
const nudge = dir => { // 换一版：挪动一个件
  const file = path.join(dir, 'placement.json'), rows = JSON.parse(fs.readFileSync(file));
  rows.find(r => r.ref === 'U1').x += 1;
  fs.writeFileSync(file, JSON.stringify(rows));
};
const until = async done => { for (let i = 0; i < 300 && !done(); i++) await sleep(20); assert.ok(done()); };
// 假的画板连接和假的陪审员。
const link = (more = {}) => ({ status: () => ({ connected: true, access: 'full' }), using: () => ({ provider: 'codex' }), ...more });
const jury = (t, dir, runner, options = {}) => {
  const j = createJury(dir, { ai: link(), runner, pick: o => ({ ...o, file: 'x' }), ...options });
  ends.push(() => j.close());
  return j;
};
const saved = dir => JSON.parse(fs.readFileSync(path.join(dir, 'ui/jury.json')));

test('听懂回答：外面裹着话、多逗号、后半截断都能捞出来；没有意见和看不懂分得开', () => {
  const [i] = opinions(say(one(1, { 器件: ['U1', '没有的', 'LED1–LED3'], 网络: 'VCC、X', 要改原理图: '是', 把握: '估计' })), known);
  assert.deepEqual(i, { no: 1, title: '毛病1', why: '用着不顺手', refs: ['U1', 'LED1', 'LED2', 'LED3'], nets: ['VCC'], how: '往左挪 1 mm', detail: '', cost: '只挪一个件', sheet: true, sure: false, state: '' });
  const refs = more => opinions(say(one(1, more)), known)[0].refs.join();
  for (const [v, want] of [['U1、J2', 'U1,J2'], [['U1（主控）', 'J2/LED1'], 'U1,J2,LED1'], [[{ 位号: 'J2' }], 'J2'], [['LED2 至 LED4 都是'], 'LED2,LED4'], [['没有的'], '']]) assert.equal(refs({ 器件: v }), want, JSON.stringify(v));
  assert.equal(refs({ 器件: [], 细节: 'J2转180度，放到@U1:LED2那格' }), 'J2', '漏写器件就从改法里找，图上的格子不算');
  const count = answer => opinions(answer, known)?.length;
  assert.equal(count('看完了：\n```json\n' + JSON.stringify({ 意见: [one(1), one(2)] }, null, 2).replace(/\n  \]/, ',\n  ]') + '\n```\n以上。'), 2);
  assert.equal(count(say(one(1), one(2), one(3)).slice(0, -30)), 2, '第三条只有半截，留前两条');
  assert.equal(count(JSON.stringify([one(1)])), 1);
  assert.equal(count(say(...[1, 2, 3, 4, 5, 6, 7].map(n => one(n)))), 5);
  assert.equal(count(say(one(1), { 标题: '只有标题' })), 1);
  assert.equal(count('我看完了，没有。{"意见":[]}'), 0);
  for (const bad of ['', undefined, '我觉得挺好', '{"意见":', '{"器件":[]', '{"意见":"无"}', '[1,2]', say({ 标题: '' })]) assert.equal(opinions(bad, known), null, String(bad));
});

test('拷贝：只带看这一版用得着的，路径都换成拷贝的；陪审团的命令碰不到真板子', async t => {
  const dir = board(t), real = path.join(dir, 'placement.json');
  for (const [name, text] of Object.entries({ 'ui/server.json': '{"admin":"x"}', 'ui/sketches/001.json': '[]', '改图前-1/placement.json': '[]', 'layout2/a.json': '[]', '算.mjs': '1', 'sch/v1.epro2': 'a', 'sch/v2.epro2': 'b', 'sch/v3.epro2': 'c',
    'sch/状态.json': JSON.stringify({ 当前: 'v3', 已确认: 'v2', 版本: [] }), '交接.md': '脚本在 ' + dir + ' 和 ' + dir.replaceAll('\\', '/') + '/a.json' })) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  fs.writeFileSync(path.join(dir, '进度.json'), JSON.stringify({ ...progress(dir), 原工程: { path: path.join(dir, '..', '别处.epro2'), sha256: 'x' } }));
  const copy = copyBoard(dir);
  t.after(() => fs.rmSync(copy.root, { recursive: true, force: true }));
  const files = fs.readdirSync(copy.dir, { recursive: true }).map(f => f.replaceAll('\\', '/'));
  for (const has of ['placement.json', '器件.json', '交接.md', 'sch/v2.epro2', 'sch/v3.epro2']) assert.ok(files.includes(has), has);
  for (const no of ['ui', '改图前-1', 'layout2', '算.mjs', 'sch/v1.epro2']) assert.ok(!files.includes(no), no);
  for (const f of ['交接.md', '进度.json']) assert.ok(!fs.readFileSync(path.join(copy.dir, f), 'utf8').includes(path.basename(path.dirname(dir))), f);
  assert.equal(versionOf(copy.dir).key, versionOf(dir).key);
  const wish = (...args) => new Promise(done => execFile(process.execPath, ['bin/wish.js', ...args], { env: { ...process.env, WISHBOARD_JURY: copy.dir }, windowsHide: true }, (e, out, err) => done({ code: e?.code || 0, text: out + err })));
  const before = fs.readFileSync(real), [ok, ...bad] = await Promise.all([wish('place', 'check', '--place', copy.dir), wish('place', 'propose', '--place', dir, '--file', real), wish('stage', 'back', '--board=' + dir, '--to', '1'), wish('ui', 'wait', '--timeout', '0')]);
  assert.match(ok.text, /非地/);
  for (const r of bad) { assert.equal(r.code, 2); assert.match(r.text, /陪审团只/); }
  assert.deepEqual(fs.readFileSync(real), before);
});

test('看一遍：在拷贝上看，看完删掉，结果写进 ui/jury.json，重开还在；改过板子就标旧', async t => {
  const dir = board(t), seen = [];
  fs.writeFileSync(path.join(dir, '笔记.md'), '- 用户：排针放上边\n');
  const before = fs.readFileSync(path.join(dir, 'placement.json'));
  const j = jury(t, dir, async (config, at, prompt, update) => {
    seen.push({ config, at, prompt, result: fs.readFileSync(path.join(at, '检查结果.txt'), 'utf8') });
    fs.rmSync(path.join(at, '器件.json')); // 它在拷贝里删什么都不影响认位号
    fs.writeFileSync(path.join(at, 'placement.json'), '[]');
    update('正在量间距');
    assert.equal(j.state().run.detail, '正在量间距');
    return { answer: say(one(1), one(2)), tokens: 1234 };
  });
  assert.deepEqual([j.state().rounds, j.state().ready], [[], true]);
  const round = await j.look();
  const [{ config, at, prompt, result }] = seen;
  assert.equal(config.provider, 'codex', '默认和画板同一个');
  assert.equal(config.env.WISHBOARD_JURY, at);
  assert.notEqual(path.resolve(at), path.resolve(dir));
  assert.ok(!prompt.includes(dir), '不告诉它真板子在哪');
  assert.match(prompt, /笔记\.md[^]*交接\.md[^]*place check --place[^]*用起来[^]*电路和走线[^]*生产和焊接[^]*最多 5 条/);
  assert.match(result, /通过 主件和接口已摆放且合法/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'placement.json')), before);
  await until(() => !fs.existsSync(at));
  assert.deepEqual([round.state, round.tokens, round.items.length], ['done', 1234, 2]);
  const again = createJury(dir), [r] = again.state().rounds;
  assert.deepEqual([r.old, r.label, r.items[0].title, r.items[0].refs], [false, '第 2 步的摆放', '毛病1', ['U1']]);
  nudge(dir);
  assert.equal(again.state().rounds[0].old, true);
  // 上次看到一半看板被关掉：不算在看，可以再看。
  fs.writeFileSync(path.join(dir, 'ui/jury.json'), JSON.stringify({ ...saved(dir), run: { id: 'x', pid: 2 ** 30, at: 1 } }));
  assert.deepEqual([again.state().run, again.state().lost], [null, true]);
});

test('没有意见、答得不成样子、出错、停止：各说各的，都不卡住', async t => {
  const dir = board(t);
  let answer = '{"意见":[]}', wait;
  const j = jury(t, dir, async (c, at, p, u, signal) => {
    if (wait) await new Promise((_, no) => signal.addEventListener('abort', () => no(Error('已停止，已做的改动保留。'))));
    if (answer instanceof Error) throw answer;
    return { answer, tokens: 5 };
  });
  const look = async () => { await j.look(); const { run, rounds } = j.state(); assert.equal(run, null); return rounds[0]; };
  assert.deepEqual((await look()).items, []);
  assert.equal(j.state().rounds[0].state, 'done');
  answer = '我看了一圈';
  assert.equal((await look()).state, 'unclear');
  answer = Error('AI 额度用完或请求太频繁，请稍后再试或检查套餐。');
  assert.match((await look()).error, /额度/);
  answer = Error('EPERM C:\\secret');
  assert.doesNotMatch((await look()).error, /secret/);
  assert.equal(j.state().rounds.length, 1, '没有意见的只留最近一次');
  wait = true;
  const running = j.look();
  assert.throws(() => j.look(), /正在看/);
  await sleep(50);
  createJury(dir).stop(); // 从另一个页面点停止
  assert.equal((await running).state, 'stopped');
  const next = j.look();
  await sleep(50); j.stop();
  assert.equal((await next).state, 'stopped');
  assert.equal(j.busy(), false);
});

test('用哪个程序：默认和画板同一个、中等强度；指定了就用指定的；没给过权限不能看', async t => {
  const dir = board(t), used = [], none = new Set();
  const pick = o => { if (none.has(o.provider)) throw Error('找不到 AI 程序'); return { ...o, file: 'x' }; };
  const j = jury(t, dir, async c => { used.push([c.provider, c.model, c.effort].join(':')); return { answer: say() }; },
    { pick, ai: link({ using: () => ({ provider: 'codex', model: 'm1', effort: 'high' }) }) });
  await j.look();
  assert.deepEqual(used, ['codex:m1:medium']);
  none.add('claude');
  const settings = { auto: false, provider: 'codex', executable: '', model: 'm2', effort: 'low', access: 'limited' };
  j.configure(settings);
  await j.look();
  assert.equal(used.at(-1), 'codex:m2:low');
  assert.throws(() => j.configure({ ...settings, provider: 'claude' }), /找不到/);
  assert.throws(() => j.configure({ ...settings, access: '' , provider: '' }), /权限/);
  assert.equal(j.state().settings.model, 'm2');
  assert.equal(j.state().settings.access, undefined);
  fs.rmSync(path.join(dir, 'ui/jury.json'));
  const off = jury(t, dir, async () => { throw Error('不该开始'); }, { ai: link({ status: () => ({ connected: false }) }) });
  assert.equal(off.state().ready, false);
  assert.throws(() => off.look(), /权限/);
});

test('自动看：第 2 步做完看一遍，同一版不重复；正在看时又出新版，看完接着看；关掉就不看', async t => {
  const dir = board(t);
  let runs = 0, hold;
  const j = jury(t, dir, async () => { runs++; if (hold) await hold; return { answer: say(one(runs)) }; });
  const info = { sheet: false, mode: 'key' };
  await j.settled(info);
  assert.equal(j.settled(info), null);
  assert.equal(runs, 1);
  nudge(dir);
  let release;
  hold = new Promise(done => { release = done; });
  const second = j.settled(info);
  await until(() => runs === 2);
  nudge(dir);
  assert.equal(j.settled(info), null);
  release(); hold = null;
  await second;
  await until(() => runs === 3 && !j.busy());
  j.configure({ auto: false, effort: '', access: 'full' });
  nudge(dir);
  assert.equal(j.settled(info), null);
  j.configure({ auto: true, effort: '', access: 'full' });
  // 没做完的一步不自动看；第 3 步只在一口气模式最后停在那里时看。
  const good = fs.readFileSync(path.join(dir, 'placement.json'));
  fs.writeFileSync(path.join(dir, 'placement.json'), '[]');
  assert.equal(j.settled(info), null);
  fs.writeFileSync(path.join(dir, 'placement.json'), good);
  const p = progress(dir);
  p.当前 = 1; p.步骤[0].状态 = '进行中'; p.步骤[1].状态 = '未开始';
  fs.writeFileSync(path.join(dir, '进度.json'), JSON.stringify(p));
  assert.equal(j.settled(info), null);
  assert.equal(runs, 3);
});

test('方案还在等用户采用时，看的就是那版方案；采用后仍算同一版，退回就标旧', async t => {
  const dir = board(t), rows = JSON.parse(fs.readFileSync(path.join(dir, 'placement.json'))), saw = [];
  const part = rows.find(r => r.ref === 'U1'), from = part.x;
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  part.x += 1;
  const no = saveSnapshot(dir, rows);
  const list = [{ seq: 1, request: 'ai', issue: 1, snapshot: no }], offer = more => fs.writeFileSync(path.join(dir, 'ui/proposals.json'), JSON.stringify([{ ...list[0], ...more }]));
  offer();
  const j = jury(t, dir, async (c, copy) => { saw.push(JSON.parse(fs.readFileSync(path.join(copy, 'placement.json'))).find(r => r.ref === 'U1').x); return { answer: say(one(1)) }; });
  await j.settled({ sheet: false, mode: 'key' });
  assert.deepEqual(saw, [from + 1]);
  assert.equal(j.state().rounds[0].label, '摆放 ' + no + '（还没采用）');
  assert.equal(j.state().rounds[0].old, false);
  const q = queue(path.join(dir, 'ui'));
  await j.adopt({ id: j.state().rounds[0].id, items: [1] }, q, 'ui');
  assert.match(q.list().at(-1).summary, /主动方案 1 说的，用户还没采用它。以它为底改/);
  offer({ decision: 'reject' });
  assert.equal(j.state().rounds[0].old, true);
  offer({ decision: 'accept' });
  fs.writeFileSync(path.join(dir, 'placement.json'), JSON.stringify(rows));
  assert.equal(j.state().rounds[0].old, false);
  assert.equal(j.settled({ sheet: false, mode: 'key' }), null, '采用后不再花一遍额度');
});

test('连着的 AI：关键步骤停时做完就看；一口气画完时中间不看，只在最后停下看一次；停止和确认收到不看', async t => {
  const dir = board(t), calls = [], ctx = placeCtx(dir), q = queue(ctx.dir);
  let step = async () => {};
  const ai = live(ctx, async () => { await step(); return { answer: '做好了' }; }, info => calls.push({ ...info, step: progress(dir).当前 }));
  ends.push(() => ai.close());
  const go = async text => { ai.enqueue(q, (await q.notify(text, { stage: 2 })).id); await until(() => !ai.status().busy && !ai.status().queued); };
  ai.control({ ...connect, mode: 'key' });
  await go('用户要求：排针放边上');
  assert.deepEqual(calls, [{ sheet: false, mode: 'key', step: 2 }]);
  await go('用户已采用主动方案 1，仅确认收到。');
  step = async () => { ai.control({ action: 'stop' }); };
  await go('用户要求：再改改');
  assert.equal(calls.length, 1);
  step = async () => { await nextStep(dir, '先放芯片'); assert.equal(calls.length, 1, '中间过关不看'); };
  ai.control({ ...connect, mode: 'end' });
  await go('用户要求：继续');
  assert.deepEqual(calls.at(-1), { sheet: false, mode: 'end', step: 3 });
  assert.equal(calls.length, 2);
});

test('采纳：合成一条要求；连点只发一条；用户改的话算数；要改原理图的说清先出新版；不用的可以反悔', async t => {
  const dir = board(t), ctx = placeCtx(dir), q = queue(ctx.dir);
  const j = jury(t, dir, async () => ({ answer: say(one(1, { 细节: 'U1 到 (1,2)' }), one(2, { 要改原理图: true, 细节: 'U1 到 (3,4)' }), one(3), one(4)) }));
  const { id } = await j.look(), item = no => j.state().rounds[0].items[no - 1];
  j.drop({ id, items: [3] });
  assert.equal(item(3).state, 'dropped');
  const results = await Promise.allSettled([1, 2].map(() => j.adopt({ id, items: [1, 2], edits: { 1: '挪到右上角\n别挡线' } }, q, 'ui')));
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const { row, said } = results.find(r => r.value).value, rows = q.list();
  assert.equal(rows.length, 1);
  assert.equal(userMessage(rows[0]), row.summary);
  assert.match(row.summary, /采纳了陪审团[^]*2 条意见[^]*1\. 毛病1。用户要求这样改：挪到右上角 别挡线。陪审团原来的细节[^]*听用户的：U1 到 \(1,2\)。为什么：用着不顺手。涉及：U1。\n2\. 毛病2。怎么改：往左挪 2 mm。试改的细节供参考：U1 到 \(3,4\)。/);
  assert.match(row.summary, /第 2 条要改原理图，不能只改 PCB：先用 sch propose[^]*用户到「原理图」页确认/);
  assert.match(said, /毛病1（改成：挪到右上角 别挡线）；毛病2/);
  assert.deepEqual([item(1).state, item(1).told, item(4).state], ['taken', false, '']);
  // 提要求不是确认摆放，页面顶上的状态不受影响。
  assert.equal(placeStatus(ctx, q, { rows: [], key: 'k', legal: true, errors: [] }, '').phase, 'edit');
  await assert.rejects(j.adopt({ id, items: [1] }, q, 'ui'), /已经采纳过/);
  await assert.rejects(j.adopt({ id: 'x', items: [1] }, q, 'ui'), /不在了/);
  await assert.rejects(j.adopt({ id, items: [4], edits: { 4: '长'.repeat(501) } }, q, 'ui'), /500 字/);
  await assert.rejects(j.adopt({ id, items: [4] }, { notify: async () => { throw Error('写不了'); } }, 'ui'), /写不了/);
  assert.equal(item(4).state, '', '没发成就退回来');
  nudge(dir);
  const late = await j.adopt({ id, items: [3] }, q, 'ui');
  assert.match(late.row.summary, /对 第 2 步的摆放 说的，板子后来改过，先核实/);
  await q.withdraw(late.row.id);
  assert.equal(item(3).state, '', '还没送到就撤回，回到没决定');
  await q.take(row.id);
  assert.equal(item(1).told, true);
  assert.match(brief(dir, versionOf(dir), saved(dir).rounds), /第 2 步「毛病1」用户采纳了，改成：挪到右上角[^]*「毛病4」还没决定/);
  // 五条都写满也不能截断。
  const long = await q.notify(request(Array.from({ length: 5 }, (_, k) => ({ title: '标题' + k, how: '改"法"'.repeat(120), detail: '细'.repeat(800), why: '因'.repeat(300), refs: ['U1'] }))), { stage: 2, jury: {} });
  for (const mode of ['key', 'end']) assert.equal(JSON.parse(handoff(dir, ctx, q.list().at(-1), mode).split('\n').at(-1)).原话, long.summary);
});

async function serve(t, ctx, runner) {
  fs.mkdirSync(ctx.dir, { recursive: true });
  const { server, info } = await listen(ctx, { runner }), origin = 'http://127.0.0.1:' + info.port;
  ends.push(() => { server.closeAllConnections(); server.close(); });
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { Origin: origin, Authorization: 'Bearer ' + info.admin } })).json();
  const base = origin + (await fetch(url, { redirect: 'manual' })).headers.get('location');
  return async (route, body) => {
    const res = await fetch(base + route, body && { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data;
  };
}
test('看板：画板的 AI 停下就自动看，期间照样能确认；没连接时先存着；忙的时候途中送到，记一次', async t => {
  const dir = board(t), drawn = [];
  let hold, env, looks = 0;
  // 同一个假程序既画板也当陪审团，看有没有 WISHBOARD_JURY 分辨。
  const call = await serve(t, placeCtx(dir), async (config, at, prompt) => {
    if (config.env) { looks++; return { answer: say(one(1), one(2)), tokens: 9 }; }
    drawn.push(prompt);
    env = { WISHBOARD_AI_BOARD: at, WISHBOARD_AI_TURN: config.turn };
    if (hold) await hold;
    return { answer: '改好了' };
  });
  await assert.rejects(call('jury', { action: 'look' }), /权限/);
  const set = { action: 'config', auto: true, provider: 'claude', executable: process.execPath, model: '', effort: '', access: 'full' };
  await call('jury', set);
  await call('jury', { action: 'look' });
  let state;
  const wait = async done => { for (let i = 0; i < 200; i++) { state = await call('state'); if (done(state)) return; await sleep(30); } assert.fail(JSON.stringify(state.jury)); };
  await wait(s => s.jury.rounds.length);
  // 没连接：采纳了先存着，连上就送。
  let [round] = state.jury.rounds;
  let after = await call('jury', { action: 'adopt', id: round.id, items: [1] });
  assert.deepEqual([after.connected, after.rounds[0].items[0].state, after.rounds[0].items[0].told], [false, 'taken', false]);
  assert.match(saidLog(dir).at(-1).text, /采纳陪审团的意见：毛病1/);
  await call('live', { ...connect, mode: 'key' });
  await wait(s => drawn.length === 1 && !s.live.busy);
  assert.match(drawn[0], /采纳了陪审团[^]*往左挪 1 mm/);
  assert.equal(looks, 1, '板子没变，不重复看');
  // 忙的时候采纳，下一条命令就送到。
  let release;
  hold = new Promise(done => { release = done; });
  await call('stages', { action: 'revise', n: 2, changes: '先改别的' });
  await wait(s => s.live.busy);
  after = await call('jury', { action: 'adopt', id: round.id, items: [2] });
  const err = await new Promise(done => execFile(process.execPath, ['bin/wish.js', 'boards', 'list', '--json'], { env: { ...process.env, ...env }, windowsHide: true }, (e, out, text) => done(text)));
  assert.match(err, /看板新留言 · 第 2 步[^]*采纳了陪审团[^]*往左挪 2 mm/);
  nudge(dir);
  release();
  await wait(s => looks === 2 && !s.jury.run);
  assert.equal(drawn.length, 2, '途中送到的不再另开一轮');
  assert.equal(fs.readFileSync(path.join(dir, '笔记.md'), 'utf8').split('往左挪 2 mm').length, 2);
  assert.equal(saidLog(dir).filter(r => /毛病2/.test(r.text)).length, 1);
  assert.deepEqual(state.jury.rounds.map(r => r.old), [false, true]);
  await assert.rejects(call('jury', { action: 'pass' }), /未知/);
  await assert.rejects(call('jury', { action: 'look', dir }), /不支持/);
  // 正在看不挡确认。
  assert.ok((await call('stages', { action: 'pass', n: 2 })).p.当前 === 3);
});

test('原理图页：看的是当前版，采纳走原理图的消息；板子页也能看到并提醒先出新版原理图', async t => {
  home(t);
  const ctx = newSheet('小板', '按一下亮灯'), dir = ctx.schDir, seen = [];
  propose(dir, buildFixture({ blank: true }));
  const call = await serve(t, ctx, async (config, at, prompt) => { seen.push(prompt); return config.env ? { answer: say(one(1, { 器件: ['R1', 'U99'] })) } : { answer: '好' }; });
  await call('jury', { action: 'config', auto: true, provider: 'claude', executable: process.execPath, model: '', effort: '', access: 'full' });
  await call('jury', { action: 'look' });
  let jury;
  for (let i = 0; i < 200 && !jury?.rounds.length; i++) { await sleep(30); ({ jury } = await call('state')); }
  const [round] = jury.rounds;
  assert.match(seen[0], /这次看原理图，原理图 v2[^]*sch view/);
  assert.deepEqual([round.label, round.old, round.items[0].refs], ['原理图 v2', false, ['R1']]);
  await call('jury', { action: 'adopt', id: round.id, items: [1] });
  const [row] = queue(ctx.dir).list();
  assert.doesNotMatch(row.summary, /不能只改 PCB/);
  assert.deepEqual([row.board.stage, row.board.refs], [0, ['R1']]);
  assert.match(fs.readFileSync(path.join(dir, '笔记.md'), 'utf8'), /原理图 · 用户：用户采纳了陪审团/);
  assert.match(request([round.items[0]].map(i => ({ ...i, sheet: true }))), /第 1 条要改原理图，不能只改 PCB/);
});

test('带着布线导入的板：看当前布线版，拷贝里只留这一版', t => {
  home(t);
  const ctx = importBoard('板.epro2', buildFixture()), dir = path.dirname(ctx.reviewDir), at = versionOf(dir);
  assert.equal(at.label, '布线 v0');
  const copy = copyBoard(dir);
  t.after(() => fs.rmSync(copy.root, { recursive: true, force: true }));
  assert.equal(versionOf(copy.dir).key, at.key);
  assert.ok(fs.existsSync(path.join(copy.dir, 'review/v0/design.json')));
  assert.match(brief(copy.dir, at), /route review show --dir/);
});
