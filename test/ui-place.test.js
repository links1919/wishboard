// 任务 05-4：摆放阶段在看板上看、圈、提意见，确认后进入布线。全部离线，用合成的小考场。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { pack, load, json, read } from '../src/exam/pack.js';
import { baseline, check } from '../src/exam/placement.js';
import { examRoute } from '../src/exam/run.js';
import { main } from '../src/cli/main.js';
import { listen } from '../src/ui/server.js';
import { runUi } from '../src/ui/cli.js';
import { queue, formatMessage } from '../src/ui/events.js';
import { library, openBoard, remember, placeCtx } from '../src/ui/library.js';
import { checkPlaceDir, findSnapshot, propose, readPlacement, evaluate, proposals } from '../src/ui/place.js';
import { reviewTry, loadReviewState } from '../src/route/review.js';
import { tryMoves } from '../src/ui/pcb.js';
import { parseJson } from '../src/util/json.js';
import { whyText } from '../src/placement/trial.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function room(t, mode = 'C') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-place-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const old = process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME = home;
  t.after(() => { process.env.WISHBOARD_HOME = old ?? ''; if (!old) delete process.env.WISHBOARD_HOME; fs.rmSync(root, { recursive: true, force: true }); });
  const dir = path.join(root, 'room');
  pack(buildFixture({ blank: true }), dir, mode);
  const data = load(dir), rows = baseline(data), file = path.join(dir, 'placement.json');
  fs.writeFileSync(file, json(rows));
  return { root, dir, data, rows, file, ctx: placeCtx(dir) };
}
// 本机服务：和浏览器走同样的入口、会话与来源校验。
async function serve(t, dir, clock) {
  const ctx = placeCtx(dir);
  const { server, info } = await listen(ctx, clock);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${info.port}`;
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { origin, authorization: `Bearer ${info.admin}` } })).json();
  const base = (await fetch(url)).url;
  let page;
  const post = async (route, body = {}) => { const r = await fetch(base + route, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) }); const out = { status: r.status, ...(await r.json()), http: r.status }; if (r.ok && out.board && out.draft && out.svg) page = out; return out; };
  const state = async () => (await fetch(base + 'state')).json();
  page = await post('board');
  const session = () => ({ revision: page.draft.revision, version: page.board.version });
  const refresh = async () => (page = await post('board'));
  return { ctx, server, post, state, base, get page() { return page; }, session, refresh };
}
const moveBy = (rows, ref, dx, dy) => rows.map(r => r.ref === ref ? { ...r, x: r.x + dx, y: r.y + dy } : r);
async function ask(web, text = '把 R1 靠近 J1') {
  let r = await web.post('select', { ...web.session(), type: 'text', text });
  const sent = await web.post('send', { revision: r.revision, version: web.page.board.version, png: PNG, crops: [null] });
  assert.equal(sent.http, 200, sent.error);
  await web.refresh();
  return sent.id;
}
async function askTwo(web, one = '问题一', two = '问题二') {
  let r = await web.post('select', { ...web.session(), type: 'text', text: one });
  r = await web.post('select', { revision: r.revision, version: web.page.board.version, type: 'add' });
  r = await web.post('select', { revision: r.revision, version: web.page.board.version, type: 'text', text: two });
  const sent = await web.post('send', { revision: r.revision, version: web.page.board.version, png: PNG, crops: [null, null] });
  assert.equal(sent.http, 200, sent.error);
  await web.refresh();
  return sent.id;
}
async function taken(dir, id = 'r1') {
  const q = queue(path.join(dir, 'ui'));
  assert.equal((await q.wait(0)).request.id, id);
  return q;
}
const reply = (ctx, id, issues, message = '已调整') => runUi('reply', { place: ctx.placeDir, request: id, file: tmpJson(ctx, { message, issues }) }, { stdout() {}, stderr() {} });
let n = 0;
function tmpJson(ctx, data, bom = false) {
  const file = path.join(path.dirname(ctx.placeDir), `f${++n}.json`);
  fs.writeFileSync(file, (bom ? '﻿' : '') + JSON.stringify(data));
  return file;
}
function proposalFile(dir, rows) { const f = path.join(path.dirname(dir), `p${++n}.json`); fs.writeFileSync(f, json(rows)); return f; }
const run = (dir, id, issue, rows) => propose(dir, { request: id, issue, file: proposalFile(dir, rows) });

test('打开：缺文件时说明缺什么；板名后标“摆放中”；有 review/ 时同一张卡片显示“布线中”', async t => {
  const { dir, ctx } = await room(t);
  fs.rmSync(path.join(dir, '网络.json'));
  fs.rmSync(path.join(dir, '板子.json'));
  assert.throws(() => checkPlaceDir(dir), /缺少 网络\.json、板子\.json/);
  await assert.rejects(runUi('start', { place: dir }, { stdout() {}, stderr() {} }), /缺少 网络\.json、板子\.json/);
  assert.throws(() => checkPlaceDir(path.join(dir, '不存在')), /不存在/);
  fs.writeFileSync(path.join(dir, '网络.json'), '[]');
  fs.writeFileSync(path.join(dir, '板子.json'), '{}');
  checkPlaceDir(dir);
});

test('起始页：摆放中的板子进“我的板子”，开始布线后同一张卡片变“布线中”，点开进布线看板；wait、status 写明 --place', async t => {
  const { dir, root, ctx } = await room(t);
  remember(ctx);
  let [card] = library().recent;
  assert.equal(card.name, 'room · 摆放中');
  assert.deepEqual(openBoard(card.id), ctx);
  // 只有布线看板的消息也记在这一张卡片下，不另起一张。
  const review = path.join(dir, 'review');
  fs.mkdirSync(path.join(review, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(review, 'review.json'), '{}');
  remember({ dir: path.join(review, 'ui'), reviewDir: review, workDir: null });
  assert.equal(library().recent.length, 1);
  [card] = library().recent;
  assert.equal(card.name, 'room · 布线中');
  assert.deepEqual(openBoard(card.id), { dir: path.join(review, 'ui'), reviewDir: review, workDir: null });
  fs.rmSync(review, { recursive: true });
  // 不带参数的 status、wait 也覆盖这类板，并写明 --place。
  await queue(ctx.dir).send({ board: { key: 'k', placement: null, stats: {}, version: 'p' }, issues: [{ text: '挪近一点', selection: { items: [], nets: [], parts: [] }, hotspots: [] }] }, Buffer.from('png'));
  const out = [];
  await runUi('status', {}, { stdout: s => out.push(s) });
  assert.match(out.join('\n'), new RegExp(`room · 未回复 1 条 · --place "${dir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"`));
  const text = [];
  await runUi('wait', { timeout: '0' }, { stdout: s => text.push(s) });
  assert.match(text.join('\n'), /--place /);
  assert.match(text.join('\n'), /place propose --place .* --request r1 --issue 1/);
});

test('看板和 ui wait 使用发送时的布局检查，最多列八条失败', async t => {
  const { dir, ctx, data, rows } = await room(t);
  const web = await serve(t, dir);
  const layout = evaluate(data,rows).layout;
  assert.ok(layout.failures.length);
  assert.deepEqual(web.page.info.layout,layout);
  const advice = layout.failures.filter(line => line.startsWith('建议级未通过'));
  assert.equal(advice.length,1);
  await ask(web);
  const got = await queue(ctx.dir).wait(0);
  assert.doesNotMatch(formatMessage(got,ctx), /place arrange|place move-group|wish tidy|wishboard-layout/);
  const { board } = got.request;
  assert.deepEqual(board.layoutFailures,layout.failures);
  assert.equal(formatMessage(got,ctx).split(advice[0]).length,2);
  assert.ok(formatMessage(got,ctx).includes(layout.failures[0]));
  board.layoutFailures = Array.from({ length:8 },(_,i) => `失败 ${i+1}`);
  assert.doesNotMatch(formatMessage(got,ctx),/其余见 place check/);
  board.layoutFailures.push('失败 9');
  const text = formatMessage(got,ctx);
  assert.match(text,/失败 8\n其余见 place check/);
  assert.doesNotMatch(text,/失败 9/);
});

test('看板：页面数据来自 place check 的同一套代码；拖动合法与不合法都正确，撤销重做逐字节还原', async t => {
  const { dir, data, rows, file } = await room(t);
  const web = await serve(t, dir);
  const original = fs.readFileSync(file);
  const view = evaluate(data, rows);
  assert.deepEqual(web.page.stats, view.stats);
  assert.equal(web.page.legal, true);
  assert.equal(web.page.info.errors.length, 0);
  assert.ok(web.page.info.lines.length && web.page.svg.includes('data-kind="part"'));
  const [first] = rows;
  // 合法的拖动：直接写进 placement.json，并按现有规则存进摆放历史。
  let r = await web.post('edit', { ...web.session(), action: { type: 'move', refs: [first.ref], delta: [0, -5] } });
  assert.equal(r.http, 200, r.error);
  assert.equal(r.legal, true);
  assert.deepEqual(readPlacement(dir).rows.find(x => x.ref === first.ref), { ...first, y: first.y - 5 });
  assert.equal(fs.readdirSync(path.join(dir, '摆放历史')).length, 1);
  assert.ok(r.result.ms < 1500);
  // 不合法的拖动（拖出板外）：留着、标红、不存快照、不能确认。
  const history = fs.readdirSync(path.join(dir, '摆放历史')).length;
  r = await web.post('edit', { ...web.session(), action: { type: 'move', refs: [first.ref], delta: [-9000, 0] } });
  assert.equal(r.legal, false);
  assert.ok(r.info.bad.includes(first.ref));
  assert.match(r.info.errors[0].text, new RegExp(first.ref));
  assert.equal(fs.readdirSync(path.join(dir, '摆放历史')).length, history);
  assert.equal(r.place.canConfirm, false);
  assert.match(r.place.reason, /错误/);
  assert.equal((await web.post('confirm', web.session())).http, 400);
  // 转、翻面：和 place check 的规则一致（直插件翻面算错）。
  r = await web.post('edit', { ...web.session(), action: { type: 'undo' } });
  r = await web.post('edit', { ...web.session(), action: { type: 'rotate', refs: [first.ref] } });
  assert.equal(readPlacement(dir).rows.find(x => x.ref === first.ref).rot, 90);
  r = await web.post('edit', { ...web.session(), action: { type: 'flip', refs: [first.ref] } });
  assert.equal(readPlacement(dir).rows.find(x => x.ref === first.ref).side, 'bottom');
  // 撤销到底，逐字节回到最初的文件；重做回到最后一步。
  while (web.page.status.dirty) r = await web.post('edit', { ...web.session(), action: { type: 'undo' } }), await web.refresh();
  assert.deepEqual(fs.readFileSync(file), original);
  const last = [];
  while (web.page.status.redo) { r = await web.post('edit', { ...web.session(), action: { type: 'redo' } }); await web.refresh(); last.push(sha(file)); }
  assert.equal(last.length, 3);
  assert.notDeepEqual(fs.readFileSync(file), original);
  for (let i = 0; i < 3; i++) await web.post('edit', { ...web.session(), action: { type: 'undo' } }), await web.refresh();
  assert.deepEqual(fs.readFileSync(file), original);
  // 别处改过 placement.json：旧撤销记录作废，不会把别人的改动覆盖掉。
  fs.writeFileSync(file, json(moveBy(rows, first.ref, 0, -10)));
  await web.refresh();
  assert.equal(web.page.status.dirty, false);
  assert.equal(check(data, readPlacement(dir).rows).length, 0);
});

test('propose：不合法时拒绝且不改 placement.json；合法的存快照、不计失败次数；方案串成一条线；同题允许超过 8 次', async t => {
  const { dir, data, rows, file } = await room(t);
  const web = await serve(t, dir);
  const id = await askTwo(web);
  const q = await taken(dir);
  assert.ok(fs.existsSync(path.join(dir, 'ui/requests/r1.placement.json')));
  assert.ok(web.page);
  const before = fs.readFileSync(file);
  const [a, b] = rows;
  // 不合法：出板、重叠、不是数组、没有变化，都拒绝，且不计次数、不存快照。
  const history = () => fs.readdirSync(path.join(dir, '摆放历史')).length;
  const h = history();
  assert.throws(() => run(dir, 'r1', 1, moveBy(rows, a.ref, -9000, 0)), /不合法.*不计次数/s);
  assert.throws(() => run(dir, 'r1', 1, rows.map(r => r.ref === b.ref ? { ...r, x: a.x, y: a.y } : r)), /重叠/);
  assert.throws(() => propose(dir, { request: 'r1', issue: 1, file: tmpJson({ placeDir: dir }, { a: 1 }) }), /器件数组/);
  assert.throws(() => run(dir, 'r1', 1, rows), /相同/);
  assert.throws(() => run(dir, 'r1', 1, rows.slice(1)), /缺失/);
  assert.throws(() => run(dir, 'r1', 3, moveBy(rows, a.ref, 0, -5)), /问题编号/);
  assert.throws(() => run(dir, 'r9', 1, moveBy(rows, a.ref, 0, -5)), /消息不存在/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(history(), h);
  assert.equal(proposals(dir).length, 0);
  // 合法：存新快照，输出不超过 30 行，写明挪了谁和数字变化，生成前后对比图。
  const next = moveBy(rows, a.ref, 0, -20);
  const out = run(dir, 'r1', 1, next);
  assert.ok(out.split('\n').length <= 30);
  assert.match(out, new RegExp(`挪了 1 个器件[^]*${a.ref}`));
  assert.match(out, /非地飞线总长 .*交叉 /);
  assert.match(out, /placement\.json 没有改/);
  assert.deepEqual(fs.readFileSync(file), before);
  const [rec] = proposals(dir);
  assert.equal(rec.request, 'r1'); assert.equal(rec.issue, 1); assert.equal(rec.from, '消息发出时');
  assert.equal(history(), h + 1);
  assert.ok(fs.existsSync(path.join(dir, 'ui/proposals', `r1-1-${rec.snapshot}.svg`)));
  // 问题 2 默认从问题 1 的方案出发，同一个问题的第二次从同一处出发。
  const two = moveBy(next, b.ref, 0, 20);
  run(dir, 'r1', 2, two);
  assert.equal(proposals(dir).at(-1).from, rec.snapshot);
  run(dir, 'r1', 1, moveBy(rows, a.ref, 0, -30));
  assert.equal(proposals(dir).at(-1).from, '消息发出时');
  for (let i = 0; i < 6; i++) run(dir, 'r1', 1, moveBy(rows, a.ref, 0, -40 - i * 5));
  run(dir, 'r1', 1, moveBy(rows, a.ref, 0, -90));
  assert.equal(proposals(dir).filter(p => p.issue === 1).length, 9);
  void data; void q;
});

test('reply：方案必须是本消息本题的合法快照，串成一条线，并与出发摆放不同；BOM 开头的 JSON 也能读', async t => {
  const { dir, rows, ctx } = await room(t);
  const web = await serve(t, dir);
  await ask(web, '问题一');
  await askTwo(web, '问题甲', '问题乙');
  const [a, b] = rows;
  // 第一条消息是单题；再开一条双题消息来验证串联。
  await taken(dir, 'r1');
  await reply(ctx, 'r1', [{ no: 1, message: '说明' }]);
  const q = queue(ctx.dir);
  assert.equal((await q.wait(0)).request.id, 'r2');
  const p1 = moveBy(rows, a.ref, 0, -20), p2 = moveBy(p1, b.ref, 0, 20);
  run(dir, 'r2', 1, p1); run(dir, 'r2', 2, p2);
  const s1 = proposals(dir)[0].snapshot, s2 = proposals(dir)[1].snapshot;
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, placement: s2, message: '说明' }, { no: 2, placement: s2, message: '说明' }]), /不是为 r2 问题 1/);
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, placement: '999', message: '说明' }, { no: 2, message: '说明' }]), /不是为|不存在/);
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, version: 'v1', message: '说明' }, { no: 2, message: '说明' }]), /placement/);
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, message: '说明' }]), /按顺序回复每个问题/);
  // 问题 2 的方案必须从问题 1 的方案出发：跳过问题 1 直接给问题 2 的方案是断线。
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, message: '说明' }, { no: 2, placement: s2, message: '说明' }]), /串成一条线/);
  // 方案被改坏（不合法）时拒绝。
  const bad = path.join(dir, '摆放历史', `${s1}.json`);
  const good = fs.readFileSync(bad);
  fs.writeFileSync(bad, json(moveBy(p1, a.ref, -9000, 0)));
  await assert.rejects(reply(ctx, 'r2', [{ no: 1, placement: s1, message: '说明' }, { no: 2, message: '说明' }]), /不合法/);
  fs.writeFileSync(bad, good);
  // 带 BOM 的 reply.json（Windows PowerShell 5.1 默认写法）可以读。
  await runUi('reply', { place: dir, request: 'r2', file: tmpJson(ctx, { message: '好了', issues: [{ no: 1, placement: s1, message: '一' }, { no: 2, placement: s2, message: '二' }] }, true) }, { stdout() {}, stderr() {} });
  assert.equal(q.state().messages.find(m => m.id === 'r2').response.issues[1].placement, s2);
});

test('对比、采用到这一步、退回、退回并说明；记录.jsonl 注明是用户在看板上采用的；用户自己动过则提示冲突', async t => {
  const { dir, rows, ctx, file } = await room(t);
  const web = await serve(t, dir);
  await askTwo(web);
  await taken(dir);
  const [a, b] = rows;
  const p1 = moveBy(rows, a.ref, 0, -20), p2 = moveBy(p1, b.ref, 0, 20);
  run(dir, 'r1', 1, p1); run(dir, 'r1', 2, p2);
  const [{ snapshot: s1 }, { snapshot: s2 }] = proposals(dir);
  await reply(ctx, 'r1', [{ no: 1, placement: s1, message: '一' }, { no: 2, placement: s2, message: '二' }]);
  const token = () => queue(ctx.dir).list()[0].response.token;
  const key = () => ({ id: 'r1', token: token() });
  // 对比：带图、挪过的器件、原位置的虚线框、飞线总长和交叉数。
  const cmp = await web.post('compare', { ...web.session(), ...key(), no: 2 });
  assert.deepEqual([...cmp.moved].sort(), [a.ref, b.ref].sort());
  assert.equal(cmp.boxes.length, 2);
  assert.match(cmp.before.svg, /class="ratsnest"/);
  assert.ok(cmp.numbers.some(n => n.label.includes('非地飞线')) && cmp.numbers.some(n => n.label.includes('交叉')));
  assert.match(cmp.summary, /位置或方向改变/);
  const only1 = await web.post('compare', { ...web.session(), ...key(), no: 1 });
  assert.deepEqual(only1.moved, [a.ref]);
  // 用户在 AI 改的期间自己拖过：先提示，不悄悄覆盖。
  await web.post('edit', { ...web.session(), action: { type: 'move', refs: [a.ref], delta: [30, 0] } });
  const mine = fs.readFileSync(file);
  const conflict = await web.post('decide', { ...web.session(), ...key(), action: 'adopt', no: 1 });
  assert.match(conflict.conflict, new RegExp(`挪过 ${a.ref}`));
  assert.deepEqual(fs.readFileSync(file), mine);
  assert.ok(!queue(ctx.dir).list()[0].decision);
  // 照样采用，只采用第 1 题：placement.json 变成快照原字节，退回问题 2，并追加一行记录。
  const done = await web.post('decide', { ...web.session(), ...key(), action: 'adopt', no: 1, confirmVersion: conflict.current });
  assert.ok(done.decision, JSON.stringify(done));
  assert.equal(done.decision.partial, true);
  assert.equal((await web.state()).place.canConfirm, true, '只采用到第 1 题也算用户已决定，可以确认摆放');
  assert.match(done.decision.summary, /采用到问题 1.*没要问题 2/);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(path.join(dir, '摆放历史', `${s1}.json`)));
  const log = fs.readFileSync(path.join(dir, '记录.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1);
  assert.equal(log.命令, '看板采用'); assert.match(log.说明, /用户在看板上采用/);
  assert.equal(log.摆放历史, s1); assert.equal(log.请求, 'r1'); assert.equal(log.SHA256, sha(file));
  // 采用也能撤销（逐字节回到用户自己拖过的那一步）。
  await web.refresh();
  await web.post('edit', { ...web.session(), action: { type: 'undo' } });
  assert.deepEqual(fs.readFileSync(file), mine);
  // 退回并说明：沿用原选区，另发一条关联消息，出发摆放是最新的。
  const back = await web.post('decide', { ...web.session(), ...key(), action: 'feedback', text: '再近一点' });
  assert.match(back.decision.summary, /并说：再近一点/);
  const follow = queue(ctx.dir).list().find(m => m.relatedTo === 'r1');
  assert.equal(follow.issues.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'ui/requests', `${follow.id}.placement.json`)), fs.readFileSync(file));
  assert.equal((await web.post('decide', { ...web.session(), ...key(), action: 'adopt', no: 1 })).http, 400);
});

test('摆放确认：有错误、有未决的方案时不能点；确认后给 AI 一条决定；review/ 出现且与摆放一致后才能进入；之后再改摆放要提示重新布线', async t => {
  const { dir, rows, ctx, file } = await room(t);
  const web = await serve(t, dir);
  // 先让 AI 有一个没决定的方案。
  const id = await ask(web);
  const q = await taken(dir, id);
  assert.equal((await web.post('confirm', web.session())).http, 400, '消息还没回复');
  run(dir, id, 1, moveBy(rows, rows[0].ref, 0, -20));
  const s = proposals(dir)[0].snapshot;
  await reply(ctx, id, [{ no: 1, placement: s, message: '好' }]);
  let st = await web.state();
  assert.equal(st.place.canConfirm, false);
  assert.match(st.place.reason, /方案还没有决定/);
  assert.match((await web.post('confirm', web.session())).error, /方案还没有决定/);
  await web.post('decide', { ...web.session(), id, token: q.list()[0].response.token, action: 'return' });
  // 摆放合法且没有未决方案：确认。wait 的第一行写清楚，页面等 AI。
  assert.equal((await web.state()).place.canConfirm, true);
  assert.equal((await web.post('confirm', web.session())).http, 200);
  // 排着的决定和确认一次全给：先“退回”，“确认摆放”在最后。
  const text = formatMessage(await queue(ctx.dir).wait(0), ctx);
  const no = findSnapshot(dir, readPlacement(dir).rows);
  const lines = text.split('\n');
  assert.match(lines[0], /^r1：用户退回了回复/);
  assert.equal(lines[1], `用户确认摆放（摆放历史/${no}），请运行 route review start`);
  assert.match(lines[2], /--place /);
  assert.equal(lines.length, 3);
  assert.equal((await queue(ctx.dir).wait(0)).request, undefined, '都领走了，不会再收到');
  assert.equal((await web.state()).place.phase, 'waiting');
  assert.equal((await web.post('enter', web.session())).http, 400);
  assert.equal(q.state().messages.length, 1, '确认不算用户的问题，不出现在消息列表里');
  // AI 运行 route review start：v0 的摆放与 placement.json 一致，页面才让进入。
  await examRoute(dir, ['route', 'review', 'start']);
  st = await web.state();
  assert.equal(st.place.phase, 'ready');
  const entered = await web.post('enter', web.session());
  assert.equal(entered.http, 200);
  assert.match(entered.url, /^http:\/\/127\.0\.0\.1:\d+\/open\//);
  await runUi('stop', { dir: path.join(dir, 'review') }, { stdout() {}, stderr() {} });
  // 布线开始以后又改了摆放：必须重新 route review start，页面不自己重布。
  await web.post('edit', { ...web.session(), action: { type: 'move', refs: [rows[1].ref], delta: [0, 10] } });
  st = await web.state();
  assert.equal(st.place.phase, 'stale');
  assert.equal(st.place.canConfirm, true);
  assert.equal((await web.post('enter', web.session())).http, 400);
  await web.post('edit', { ...web.session(), action: { type: 'undo' } });
  assert.equal((await web.state()).place.phase, 'ready', '撤销回原来的摆放后又和布线一致');
  void file;
});

test('wait 一次给出排着的全部决定：先采用，再确认，只运行一次 wait，两条都收到，按发生顺序，一条一行', async t => {
  const { dir, rows, ctx } = await room(t);
  const web = await serve(t, dir);
  const id = await ask(web);
  const q = await taken(dir, id);
  run(dir, id, 1, moveBy(rows, rows[0].ref, 0, -20));
  const s = proposals(dir)[0].snapshot;
  await reply(ctx, id, [{ no: 1, placement: s, message: '好' }]);
  assert.equal((await web.post('decide', { ...web.session(), id, token: q.list()[0].response.token, action: 'adopt', no: 1 })).http, 200);
  await web.refresh();
  assert.equal((await web.post('confirm', web.session())).http, 200);
  const got = await queue(ctx.dir).wait(0);
  assert.equal(got.more.length, 1);
  const lines = formatMessage(got, ctx).split('\n');
  assert.match(lines[0], new RegExp(`^${id}：用户采用到问题 1（摆放历史/${s}）`));
  assert.equal(lines[1], `用户确认摆放（摆放历史/${s}），请运行 route review start`);
  assert.match(lines[2], /--place /);
  assert.equal(lines.length, 3);
  assert.equal((await queue(ctx.dir).wait(0)).request, undefined);
  // 只有一条时格式不变（两行：摘要，板子参数）。
  await web.post('edit', { ...web.session(), action: { type: 'undo' } });
  await web.refresh();
  assert.equal((await web.post('confirm', web.session())).http, 200);
  assert.equal(formatMessage(await queue(ctx.dir).wait(0), ctx).split('\n').length, 2);
});

test('三处小修：带 BOM 的 --moves / --edits / reply.json 能读；考场里 --moves 能挪单器件；失败的试改不计次', async t => {
  const { dir, rows, ctx } = await room(t);
  await examRoute(dir, ['route', 'review', 'start']);
  const reviewDir = path.join(dir, 'review');
  // 1. BOM
  assert.deepEqual(parseJson('﻿{"a":1}'), { a: 1 });
  const q = queue(path.join(reviewDir, 'ui'));
  await q.send({ board: { version: 'v0', routesHash: 'x' }, issues: [{ text: '挪一下', selection: { items: [], nets: [], parts: [] }, hotspots: [] }] }, Buffer.from('png'));
  await q.take('r1');
  const move = reviewDir_ => ({ reason: '挪一下', moves: [{ ref: rows[3].ref, at: [rows[3].x + 15, rows[3].y - 25] }] });
  const bom = (name, doc) => { const f = path.join(dir, name); fs.writeFileSync(f, '﻿' + JSON.stringify(doc)); return f; };
  const place = loadReviewState(reviewDir).versions;
  void place;
  // 2. 考场里每个器件各算一个功能块，--moves 不再把它们当受保护的功能块。
  const ok = await reviewTry({ dir: reviewDir, noPng: true, request: 'r1', issue: 1, moves: bom('moves.json', move()) });
  assert.equal(ok.ok, true);
  assert.equal(ok.version, 'v1');
  // 3. 失败的试改不计次数：文件读不了、找不到路径、被规则拒绝。
  const attempts = () => loadReviewState(reviewDir).requestAttempts?.['r1:1'] || 0;
  assert.equal(attempts(), 1);
  const failing = [
    { moves: path.join(dir, '不存在.json') },
    { moves: bom('empty.json', { reason: '空', moves: [] }) },
    { moves: bom('far.json', { reason: '出板', moves: [{ ref: rows[3].ref, at: [-9000, 0] }] }) },
    { edits: path.join(dir, '没有这个.json') }
  ];
  for (let i = 0; i < 12; i++) await assert.rejects(reviewTry({ dir: reviewDir, noPng: true, request: 'r1', issue: 1, goal: '失败', ...failing[i % failing.length] }));
  assert.equal(attempts(), 1, '12 次失败都不计');
  // 成功的才计：再成功 7 次后第九次仍能提交。
  for (let i = 0; i < 7; i++) await reviewTry({ dir: reviewDir, noPng: true, request: 'r1', issue: 1, moves: bom('m.json', { reason: '再挪', moves: [{ ref: rows[3].ref, at: [rows[3].x + 15 + 5 * (i + 1), rows[3].y - 25] }] }) });
  await reviewTry({ dir: reviewDir, noPng: true, request: 'r1', issue: 1, moves: bom('m2.json', move()) });
  assert.equal(attempts(),9);
  // --edits 也带 BOM
  const edits = bom('edits.json', { version: 1, routesHash: 'x', edits: [] });
  await assert.rejects(reviewTry({ dir: reviewDir, noPng: true, request: 'r1', issue: 1, goal: 'x', edits }), /hash|编辑|edits/i);
  void ctx; void tryMoves;
});

test('CLI：place propose 的参数和输出；ui 命令接受 --place', async t => {
  const { dir, rows } = await room(t);
  const web = await serve(t, dir);
  await ask(web);
  await taken(dir);
  const out = [], err = [];
  const f = proposalFile(dir, moveBy(rows, rows[0].ref, 0, -20));
  assert.equal(await main(['place', 'propose', '--place', dir, '--request', 'r1', '--issue', '1', '--file', f], { stdout: s => out.push(s), stderr: s => err.push(s) }), 0, err.join());
  assert.match(out.join('\n'), /r1 问题 1/);
  assert.equal(await main(['place', 'propose', '--place', dir], { stdout() {}, stderr: s => err.push(s) }), 2);
  assert.equal(await main(['ui', 'wait', '--place', dir, '--timeout', '0'], { stdout: s => out.push(s), stderr() {} }), 0);
  // 方式 A 的考场里 propose 不在白名单：启动脚本只放行 start、check、try。
  assert.match(fs.readFileSync(path.join(dir, 'wish.cmd'), 'utf8'), /if not "%~2"=="try" exit \/b 2/);
});

test('摆放继续改：先验文字、冲突再确认，沿用全部问题；撤回不显示但保留记录和编号', async t => {
  const { dir, rows, ctx, file } = await room(t);
  const web = await serve(t, dir);
  await askTwo(web);
  const q = await taken(dir);
  run(dir, 'r1', 1, moveBy(rows, rows[0].ref, 0, -20));
  const [{ snapshot: version }] = proposals(dir);
  await reply(ctx, 'r1', [{ no: 1, placement: version, message: '已移' }, { no: 2, message: '未动' }]);
  const go = (action, text, confirmVersion) => web.post('decide', { ...web.session(), id: 'r1', token: q.list()[0].response.token, action, text, no: 1, confirmVersion });
  const history = () => fs.readdirSync(path.join(dir, '摆放历史')).map(f => [f, sha(path.join(dir, '摆放历史', f))]);
  const before = [sha(file), history()];
  for (const text of [' ', '改'.repeat(501)]) {
    assert.match((await go('refine', text)).error, /1 到 500/);
    assert.deepEqual([sha(file), history()], before);
    assert.equal(q.list().length, 1); assert.ok(!q.list()[0].decision);
  }
  await web.post('edit', { ...web.session(), action: { type: 'move', refs: [rows[0].ref], delta: [30, 0] } });
  const conflict = await go('adopt');
  assert.ok(conflict.conflict);
  assert.deepEqual(await go('refine', '拉开'), conflict);
  const done = await go('refine', '拉开', conflict.current);
  assert.equal(done.decision.label, '已采用到问题 1 · 已发继续改的要求');
  assert.equal(sha(file), sha(path.join(dir, '摆放历史', version + '.json')));
  assert.equal(sha(file), sha(path.join(ctx.dir, 'requests/r2.placement.json')));
  const [old, next] = q.list();
  assert.deepEqual(old.decision, done.decision);
  assert.equal(next.kind, 'refine'); assert.equal(next.relatedTo, 'r1'); assert.equal(next.comment, '拉开');
  assert.equal(next.board.placement, version); assert.equal(next.board.boardHash, sha(file).slice(0, 16));
  assert.deepEqual(next.issues.map(i => i.text), ['问题一', '问题二']);
  assert.equal(next.feedback, `r1：用户采用到问题 1（${version}），没要问题 2，要在这基础上继续改：拉开`);
  assert.match(formatMessage({ request: next }, ctx), new RegExp(`用户已采用.*摆放历史/${version}.*接着改`));
  await web.refresh();
  assert.equal((await web.state()).messages.length, 2);
  assert.equal((await web.post('withdraw', { ...web.session(), id: 'r2' })).http, 200);
  assert.deepEqual((await web.state()).messages.map(m => m.id), ['r1']);
  assert.equal(queue(ctx.dir).state().messages.length, 1);
  assert.equal(q.list()[1].status, 'withdraw');
  assert.equal(read(path.join(ctx.dir, 'requests/r2.json')).comment, '拉开');
  await web.refresh();
  assert.equal((await web.post('send', { ...web.session(), png: PNG, crops: [null, null] })).id, 'r3');
});

test('空闲退出：仅 state 轮询续期，睡眠重置，之后连续两小时无人访问才关闭', async t => {
  const { dir } = await room(t);
  let time = 0, tick;
  const web = await serve(t, dir, { now: () => time, every: fn => { tick = fn; } });
  const idle = () => { for (let i = 0; i < 59; i++) { time += 120000; tick(); } };
  idle(); await web.state(); idle();
  assert.ok(web.server.listening);
  time += 120001; tick(); idle();
  assert.ok(web.server.listening);
  time += 120000; tick();
  assert.ok(!web.server.listening);
});

test('0805 焊盘间距：不同网络、共层才报，等于规则合法，直插跨层', () => {
  const box = { x1: -67.126, y1: -26.575, x2: 67.126, y2: 26.575 };
  const parts = ['C6', 'C7'].map((位号, i) => ({ 位号, 本体框: box, 占位框: box,
    焊盘: [-39.37, 39.37].map((x, j) => ({ num: i === j ? '2' : '1', net: j ? 'GND' : 'N' + i,
      at: [x, 0], width: 55.512, height: 53.15, layer: 1 })) }));
  const data = { parts, board: { width: 2755, height: 1575, 圆角: 0, 安装孔: [], 规则: { edgeClearance: 12, clearance: 5.984 } } };
  const a = { ref: 'C6', x: 1700, y: 650, rot: 270, side: 'top' };
  const b = { ref: 'C7', x: 1700, y: 790, rot: 90, side: 'top' };
  const invalid = new Set(), notes = [];
  assert.deepEqual(check(data, [a, b], invalid, notes), ['C6.2 与 C7.1 焊盘间距 5.748 mil，至少 5.984 mil']);
  assert.deepEqual([...invalid], ['C6', 'C7']);
  assert.deepEqual(notes, [{ refs: ['C6', 'C7'], text: 'C6 的 2 脚和 C7 的 1 脚太近，差 0.24 mil' }]);
  assert.deepEqual(check(data, [a, { ...b, y: 790.236 }]), []);
  const back = { ...b, side: 'bottom', rot: 270 };
  assert.deepEqual(check(data, [a, back]), []);
  parts[0].焊盘[0].layer = 12;
  assert.equal(check(data, [a, back]).length, 1);
  parts[0].焊盘[0].net = 'N1';
  assert.deepEqual(check(data, [a, b]), []);
});

test('分组开关数据随文件增删刷新，待定未选不着色，摆放请求附重排提示', async t => {
  const {dir} = await room(t), web = await serve(t,dir);
  assert.equal(web.page.info.groups, undefined);
  const file = path.join(dir,'分组.json');
  fs.writeFileSync(file,json({ 分组:[{ 主件:'J1', 小组:[{ 成员:[{ 位号:'C1',状态:'确定' },{ 位号:'R1',状态:'待定' }] }] }] }));
  assert.ok((await web.state()).board.groupHash);
  assert.deepEqual((await web.refresh()).info.groups,[{ main:'J1',refs:['J1','C1'] }]);
  const id = await ask(web);
  assert.equal(web.page.place.aiArrange,false);
  const copy = async () => (await web.post('copy',{ id })).text;
  assert.doesNotMatch(await copy(),/place arrange|place move-group|wish tidy|wishboard-layout/);
  const toggle = async enabled => assert.equal((await web.post('ai-arrange',{ enabled })).enabled,enabled);
  await toggle(true);
  assert.equal(read(path.join(dir,'ui','assist.json')).enabled,true);
  const reopened = await serve(t,dir);
  assert.equal(reopened.page.place.aiArrange,true);
  const text = await copy();
  assert.ok(text.includes(`node bin/wish.js place arrange --place "${dir}" --file 新摆放.json --out 新摆放.json --only <主件> --redo`));
  assert.match(text,/--targets .*\n.*place move-group .*--group <主件> --by/);
  assert.match(text,/--side top\|bottom[\s\S]*挪了主件[\s\S]*不要直接改 placement.json，也不要用不带 --file 的 arrange/);
  assert.equal(text.split('\n').filter(l => /place arrange/.test(l) && !l.includes('--file')).length,0);
  let message;
  await runUi('wait',{ place:dir,timeout:0 },{ stdout: s => { message=s; } });
  assert.equal(message,text);
  assert.match(message,/wish tidy/);
  assert.match(message,/wishboard-layout\/references/);
  await toggle(false);
  assert.equal((await reopened.state()).place.aiArrange,false);
  assert.doesNotMatch(await copy(),/place arrange|place move-group|wish tidy|wishboard-layout/);
  assert.deepEqual((await web.refresh()).info.groups,[{ main:'J1',refs:['J1','C1'] }]);
  await toggle(true);
  fs.unlinkSync(file);
  assert.equal((await web.refresh()).info.groups,undefined);
  assert.doesNotMatch((await web.post('copy',{ id })).text,/place arrange/);
});

test('主动提交从空板生效，看板可退回，手动改后要等采用',async t=>{
  const {dir,rows,file}=await room(t);
  const blank=rows.map(({ref})=>({ref,x:null,y:null,rot:null,side:null}));
  fs.writeFileSync(file,json(blank));
  const web=await serve(t,dir);
  const send=()=>propose(dir,{file:tmpJson({placeDir:dir},rows),reason:'恢复合法位置'});
  assert.match(send(),/已生效/);
  assert.deepEqual(read(file),rows);
  await web.refresh();
  const {seq,description}=web.page.place.proposal;
  assert.match(description,/恢复合法位置/);
  const decide=action=>web.post('proposal',{...web.session(),seq,action});
  assert.ok((await decide('view')).image);
  assert.equal((await decide('reject')).http,200);
  assert.deepEqual(read(file),blank);
  await web.refresh();
  await web.post('edit',{...web.session(),action:{type:'move',refs:[rows[0].ref],delta:[5,0]}});
  const before=read(file);
  assert.match(send(),/没有改/);
  assert.deepEqual(read(file),before);
  await web.refresh();
  assert.equal((await web.post('proposal',{...web.session(),seq:web.page.place.proposal.seq,action:'accept'})).http,200);
  assert.deepEqual(read(file),rows);
});

test('第 3 步只挪小件直接生效，动了主件要等采用；一口气画完时都直接生效',async t=>{
  for (const [main,want,free] of [['不在这块板上',/已生效/],[null,/没有改/],[null,/已生效/,true]]) {
    const {dir,rows,file}=await room(t);
    const moved=rows.map((r,i)=>i ? r : {...r,x:r.x+5});
    fs.writeFileSync(path.join(dir,'进度.json'),json({当前:3,步骤:[{},{过关时间:'2026-12-23'},{}]}));
    fs.writeFileSync(path.join(dir,'分组.json'),json({主件:[main ?? rows[0].ref],分组:[],没分组:[]}));
    assert.match(propose(dir,{file:tmpJson({placeDir:dir},moved),reason:'挪一点',free}),want);
    assert.deepEqual(read(file),main || free ? moved : rows);
  }
});
test('试布：几个候选一次比完并排名，不合法和读不到的写明原因；没布通要说原因',async t=>{
  const {dir,rows}=await room(t);
  fs.writeFileSync(path.join(dir,'分组.json'),json({主件:rows.map(r=>r.ref),分组:rows.map(r=>({主件:r.ref,小组:[]})),独立小组:[],没分组:[]}));
  const far=proposalFile(dir,moveBy(rows,'R2',60,0)), bad=proposalFile(dir,rows.map(r=>({...r,x:rows[0].x,y:rows[0].y})));
  const out=[];
  const io={stdout:s=>out.push(s),stderr:s=>out.push(s)};
  assert.equal(await main(['place','try','--place',dir,'--file',[far,bad,path.join(dir,'placement.json'),path.join(dir,'没有.json')].join(',')],io),0);
  const lines=out.join('\n').split('\n');
  assert.match(lines[0],/^1\. placement\.json：布通 2\/2，非地过孔 0/);
  assert.ok(lines[1].startsWith('2. '+path.basename(far)));
  assert.match(lines[2],/不合法 .*重叠/);
  assert.match(lines[3],/不合法 没有\.json：需要摆放/);
  out.length=0;
  assert.equal(await main(['place','try','--place',dir],io),0);
  assert.match(out.join('\n'),/整板试布 2\/2/);
  assert.deepEqual(whyText({open:['A','B'],why:[{net:'A',between:['U1.1','R2.1'],text:'被 GND 过孔挡住'}]}),
    ['未通 A（U1.1 ↔ R2.1）：被 GND 过孔挡住','未通 B：诊断时又能布通，属于临界情况']);
});
