import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { renderRouteSvg, regionInventory } from '../src/route/preview.js';
import { routesHash, trackFingerprint } from '../src/route/provenance.js';
import { makePicker, displaySelection } from '../src/ui/selection.js';
import { queue, formatMessage, save } from '../src/ui/events.js';
import { findHotspots } from '../src/route/hotspots.js';
import { draftFor } from '../src/ui/draft.js';
import { library, openBoard, remember } from '../src/ui/library.js';
import { runUi } from '../src/ui/cli.js';
import { listen } from '../src/ui/server.js';

function board() {
  const design = { board: { width: 800, height: 600, layers: 2 }, parts: [], pcb: { place: {},
    tracks: [{ net: 'SIG', layer: 1, width: 10, points: [[10,100],[300,100],[400,200]] }],
    vias: [{ net: 'GND', at: [90,200], diameter: 24, drill: 12 }] } };
  return { design, geometry: { footprints: [] } };
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-ui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const point = { type: 'point', coords: [100,100], radius: 5 };
const ids = selection => selection.items.map(i => i.id);

test('ui：不开交互时整板和局部 SVG 的字节与改动前一致', () => {
  const fixture = board();
  for (const [zoom, hash] of [[null, '5f011f0dd2c98cb5707ab64f9461e3af36aa09eacd2f15049c2077f4ba4ee1bd'],
    ['@A1:B2', '3604111b55b1cd42d56e2871f6924d6cbb0a45cd7498fce1d729db8043a50698']]) {
    assert.equal(createHash('sha256').update(renderRouteSvg({ ...fixture, zoom }).svg).digest('hex'), hash);
  }
  assert.match(renderRouteSvg({ ...fixture, interactive: true }).svg, /data-segment="t1\.1"/);
});

test('ui：点选三档、锁定与加选，框选和 regionInventory 使用相同编号', () => {
  const { design, geometry } = board();
  design.meta = { wishboard: { blockTracks: [{ fp: trackFingerprint(design.pcb.tracks[0]), block: 'timer' }] } };
  design.pcb.tracks.push({ net: 'SIG', layer: 2, width: 10, points: [[300,80],[300,300]] });
  design.parts.push({ id: 'R1', ic: '0805', pins: { 1: 'SIG' } });
  design.pcb.place.R1 = [200,300,0];
  geometry.footprints.push({ ref: 'R1', bbox: { x1: -50, y1: -25, x2: 50, y2: 25 },
    pads: [{ num: '1', at: [-35,0], width: 30, height: 40, layer: 1 }] });
  const pick = makePicker(design, geometry);
  const inv = regionInventory(design, geometry, { x1: 5, y1: 50, x2: 410, y2: 320 });
  const seg = pick(point), track = pick(point, seg), net = pick(point, track);
  assert.deepEqual(ids(seg), [inv.tracks[0].segments[0].id]);
  assert.match(displaySelection(seg).items[0].description, /顶层，长 290 mil/);
  assert.ok(seg.items[0].locked && track.items[0].locked);
  assert.deepEqual(ids(track), ['t1']);
  assert.deepEqual(ids(net), ['t1','t2','R1.1']);
  const box = pick({ type: 'box', coords: [410,320,5,50] });
  assert.deepEqual(ids(box), [...inv.tracks, ...inv.vias, ...inv.pads, ...inv.parts].map(i => i.id || i.ref));
  assert.deepEqual(box.rect, [5,50,410,320]);
  assert.deepEqual(ids(pick({ type: 'remove', kind: 'part', ground: false, layer: 1 }, box)), ['t1','R1.1']);
  assert.deepEqual(ids(pick({ ...point, coords: [90,200] }, track)), ['t1','v1']);
  const overlap = { ...point, coords: [165,300] };
  assert.deepEqual(ids(pick(overlap)), ['R1']);
  assert.deepEqual(ids(pick(overlap, pick(overlap))), ['R1.1']);
  assert.deepEqual(ids(pick({ type: 'clear' }, box)), []);
});

test('ui：手画 51 板点 0805 电容焊盘依次选器件、焊盘、取消，并保留 U2', () => {
  const load = file => JSON.parse(fs.readFileSync(new URL('../examples/boards/51-hand/' + file + '.json', import.meta.url)));
  const design = load('design'), pick = makePicker(design, load('geometry'));
  const click = coords => ({ type: 'point', coords: coords.slice(0,2), radius: 25.6 });
  const u2 = pick(click(design.pcb.place.U2));
  assert.deepEqual(ids(pick(click(design.pcb.place.C5), u2)), ['U2','C5']);
  const pad = click([1066.9,877.7]);
  const part = pick(pad, u2), pin = pick(pad, part);
  assert.deepEqual(ids(part), ['U2','C5']);
  assert.deepEqual(ids(pin), ['U2','C5.2']);
  assert.deepEqual(ids(pick(pad, pin)), ['U2']);
});

const msg = { issues: [{ text: '走直一点', selection: { items: [], nets: [], parts: [] }, hotspots: [] }], board: { version: 'v0' } };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('ui：并发写入、先发先取、撤回和同时领取只交付一次', async t => {
  const dir = temp(t), q = queue(dir);
  await Promise.all([1,2,3].map(() => queue(dir).send(msg, png)));
  assert.deepEqual(q.list().map(r => r.id), ['r1','r2','r3']);
  await q.withdraw('r2');
  assert.equal((await q.wait(0)).request.id, 'r1');
  await assert.rejects(q.withdraw('r1'), /不能撤回/);
  const results = await Promise.all([q.wait(0), queue(dir).wait(0)]);
  assert.deepEqual(results.flatMap(x => x.request ? [x.request.id] : []), ['r3']);
  assert.equal(q.state().ai, 'busy');
});

test('ui：中断残锁和半行不丢已写记录，连续空等三次提示停止，有消息后重置', async t => {
  const dir = temp(t), q = queue(dir), log = path.join(dir, 'events.jsonl');
  await q.send(msg, png);
  fs.appendFileSync(log, '{"type":');
  save(log + '.lock', { pid: -1 });
  assert.equal((await q.wait(0)).request.id, 'r1');
  for (let i = 1; i <= 3; i++) {
    const output = formatMessage(await q.wait(0), { dir });
    assert.equal(output.split('\n')[0], '暂时没有新消息');
    assert.equal(output.includes('停止等待'), i === 3);
  }
  await q.send(msg, png);
  assert.equal((await q.wait(0)).empty, 0);
  assert.equal((await q.wait(0)).empty, 1);
});

test('ui：本机服务校验入口、会话、来源、版本、路径和大小，用户文字不进入 HTML', async t => {
  const reviewDir = temp(t), dir = path.join(reviewDir, 'ui');
  const { design, geometry } = board();
  const text = '<script>alert(1)</script>';
  design.pcb.tracks[0].net = text;
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(reviewDir, 'v0'));
  save(path.join(reviewDir, 'review.json'), { schema: 'wishboard-route-review/1', current: 'v0', versions: { v0: { routesHash: routesHash(design) } } });
  save(path.join(reviewDir, 'v0/design.json'), design);
  save(path.join(reviewDir, 'geometry.json'), geometry);
  const { server, info } = await listen({ dir, reviewDir });
  t.after(() => { server.close(); server.closeAllConnections(); });
  assert.equal(server.address().address, '127.0.0.1');
  const origin = `http://127.0.0.1:${info.port}`;
  assert.equal((await fetch(origin + '/state')).status, 403);
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { origin, authorization: `Bearer ${info.admin}` } })).json();
  const page = await fetch(url), base = page.url;
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(url)).status, 403);
  const host = await new Promise((resolve, reject) => http.get(base, { headers: { Host: 'wrong' } }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject));
  assert.equal(host, 403);
  const post = (route, body, headers = { origin }) => fetch(base + route, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('board', {}, {})).status, 403);
  assert.equal((await post('board', {}, { origin: 'null' })).status, 403);
  const { draft, svg } = await (await post('board', {})).json();
  assert.doesNotMatch(svg, /<script>/);
  const session = { revision: draft.revision, version: 'v0' };
  assert.equal((await post('select', { ...session, ...point, version: 'v99' })).status, 409);
  assert.equal((await post('withdraw', { id: '../r1' })).status, 403);
  assert.equal((await fetch(base + 'image/r99')).status, 403);
  const selected = await (await post('select', { ...session, ...point })).json();
  assert.ok(selected.issues[0].selection.items[0].description.includes(text));
  session.revision = selected.revision;
  const encoded = png.toString('base64');
  assert.equal((await post('send', { ...session, png: encoded, crops: [encoded] })).status, 400);
  assert.equal((await post('select', { ...session, type: 'text', text: 'a'.repeat(501) })).status, 400);
  assert.equal((await post('select', { ...session, type: 'text', text: 'a'.repeat(65536) })).status, 413);
  session.revision = (await (await post('select', { ...session, type: 'text', text })).json()).revision;
  const body = { ...session, png: encoded, crops: [encoded] };
  for (const bad of [{ png: 'a'.repeat(65536) }, { path: '../file' }, { crops: [] }, { png: Buffer.concat([png, Buffer.alloc(1600000)]).toString('base64') }]) {
    assert.ok((await post('send', { ...body, ...bad })).status >= 400);
  }
  assert.equal((await post('send', { ...body, crops: [Buffer.concat([png, Buffer.alloc(70000)]).toString('base64')] })).status, 200);
  assert.deepEqual(Buffer.from(await (await fetch(base + 'image/r1')).arrayBuffer()), png);
  const copy = await (await post('copy', { id: 'r1' })).json();
  const result = await queue(dir).wait(0);
  assert.equal(copy.text, formatMessage(result, { dir, reviewDir }));
  const tools = /--plan|--explain|--sketch|--variants/;
  assert.doesNotMatch(copy.text, tools);
  assert.equal((await (await fetch(base + 'state')).json()).aiArrange, false);
  assert.equal((await post('ai-arrange', { enabled: 'yes' })).status, 400);
  assert.equal((await (await post('ai-arrange', { enabled: true })).json()).enabled, true);
  assert.equal((await (await fetch(base + 'state')).json()).aiArrange, true);
  const assisted = await (await post('copy', { id: 'r1' })).json();
  assert.equal(assisted.text, formatMessage(result, { dir, reviewDir }));
  assert.match(assisted.text, /--plan.*--explain.*--sketch.*--variants/);
  await post('ai-arrange', { enabled: false });
  assert.equal((await (await post('copy', { id: 'r1' })).json()).text, copy.text);
  assert.ok(copy.text.split('\n').length <= 40);
  assert.deepEqual(result.request.issues[0].selection.items[0].from, [10,100]);
  assert.equal((await post('withdraw', { id: 'r1' })).status, 400);
  const tab = await (await post('board', {})).json();
  const edit = { revision:tab.draft.revision, version:'v0', action:{ type:'delete', targets:['v1'] } };
  const edited = await (await post('edit', edit)).json();
  assert.equal(edited.status.dirty, true);
  assert.equal((await post('edit', edit)).status, 409, '第二个标签页不能覆盖草稿');
  assert.match((await (await post('send', { ...body, revision:edited.draft.revision })).json()).error, /先保存/);
  assert.equal(edited.status.exportable, false);
});

test('ui：热点默认结果字节不变', () => {
  const { design, geometry } = board();
  design.pcb.tracks[0].points.push([450,200], [450,280]);
  assert.equal(createHash('sha256').update(JSON.stringify(findHotspots(design, geometry))).digest('hex'),
    'b336778f0d30274244cde78eece2f98ddb950cb959237b54265b378d5f9a95df');
});

test('ui：直接加选、去掉、循环只替换最后一项，框选追加与逐项移除', () => {
  const { design, geometry } = board(), pick = makePicker(design, geometry);
  const via = { ...point, coords: [90,200] };
  const v = pick(via);
  assert.deepEqual(ids(pick(via, v)), []);
  assert.equal(pick(via, v).hit, true);
  assert.equal(pick({ ...point, coords: [-40,-40] }, v).hit, false);
  let sel = v;
  for (let n = 0; n < 4; n++) sel = pick(point, sel);
  assert.deepEqual(ids(sel), ['v1']);
  sel = pick({ type: 'box', coords: [15,90,35,110] }, v);
  assert.deepEqual(ids(sel), ['v1','t1']);
  assert.deepEqual(ids(pick({ type: 'only', kind: 'track' }, sel)), ['t1']);
  assert.deepEqual(ids(pick({ type: 'remove', kind: 'track', id: 't1' }, sel)), ['v1']);
});

test('ui：分问题圈选同一器件、切换、删除、重新打开、撤回、整板与空问题', async t => {
  const dir = temp(t), q = queue(dir), { design, geometry } = board();
  design.parts.push({ id: 'C1', ic: '0805', pins: {} });
  design.pcb.place.C1 = [500,300,0];
  geometry.footprints.push({ ref: 'C1', bbox: { x1: -50, y1: -25, x2: 50, y2: 25 }, pads: [] });
  const model = { board: msg.board, pick: makePicker(design, geometry) };
  let d = draftFor(dir, model);
  const part = { ...point, coords: [500,300] };
  d.edit(part); d.edit(point); d.edit({ type: 'text', text: '甲' });
  d.edit({ type: 'add' }); d.edit(part); d.edit({ type: 'text', text: '乙' });
  d.edit({ type: 'add' }); d.edit({ type: 'delete', index: 2 });
  d.edit({ type: 'activate', index: 0 });
  const contents = draft => draft.issues.map(({ text, selection }) => [text, ids(selection), selection.bounds]);
  const expected = d.view().issues;
  assert.deepEqual(expected.map(i => ids(i.selection)), [['C1','t1.1'],['C1']]);
  d = draftFor(dir, model);
  assert.deepEqual(contents(d.view()), contents({ issues: expected }));
  assert.equal(d.view().active, 0);
  d.edit({ type: 'add' }); d.edit({ type: 'text', text: '整板' }); d.edit({ type: 'add' });
  const image = png.toString('base64');
  await d.submit({ png: image, crops: [image,image,null] }, q);
  const r = q.list()[0];
  assert.deepEqual(r.issues.map(i => i.image), ['requests/r1-1.png','requests/r1-2.png',null]);
  assert.deepEqual(r.issues[0].hotspots, ['已知问题还在计算']);
  assert.ok(formatMessage({ request: r }, { dir }).startsWith('共 3 个问题，请分开处理，逐个回复'));
  await d.withdraw(r, q);
  assert.deepEqual(contents(d.view()).slice(0,2), contents({ issues: expected }));
  for (let i = 3; i < 10; i++) d.edit({ type: 'add' });
  assert.throws(() => d.edit({ type: 'add' }), /10/);
  design.pcb.tracks[0].points[0][0]++;
  const updated = draftFor(dir, { ...model, pick: makePicker(design, geometry) }).view();
  assert.deepEqual(updated.issues[0].missing, ['t1.1']);
  assert.equal(updated.issues[0].text, '甲');
  assert.deepEqual(ids(updated.issues[0].selection), ['C1']);
});

function useHome(t) {
  const old = process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME = temp(t);
  t.after(() => { if (old === undefined) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME = old; });
  return process.env.WISHBOARD_HOME;
}

async function ui(action, options = {}) {
  let text;
  await runUi(action, { timeout: 0, ...options }, { stdout: s => { text = s; } });
  return text;
}
function register(base, name, workDir = null) {
  const reviewDir = path.join(base, 'review'), dir = path.join(workDir || reviewDir, 'ui');
  fs.mkdirSync(path.join(reviewDir, 'v0'), { recursive: true });
  fs.mkdirSync(dir);
  save(path.join(reviewDir, 'review.json'), { schema: 'wishboard-route-review/1', current: 'v0', versions: { v0: {} } });
  save(path.join(reviewDir, 'v0', 'design.json'), { name });
  remember({ dir, reviewDir, workDir });
  return { dir, reviewDir, messages: queue(dir) };
}

test('ui：跨板按发送而非最近打开顺序领取，状态、查看参数和连续空等计数正确', async t => {
  useHome(t);
  const work = temp(t), a = register(work, '甲板', work);
  assert.equal(await ui('status'), '所有板子都没有未回复的消息');
  await a.messages.send(msg, png);
  await new Promise(resolve => setTimeout(resolve, 20));
  const b = register(temp(t), '乙板');
  await b.messages.send(msg, png);
  await b.messages.send(msg, png);
  await b.messages.withdraw('r2');
  for (const [name, flag, ctx] of [['甲板', '--work "' + work + '"', a], ['乙板', '--dir "' + b.reviewDir + '"', b]]) {
    const result = await ui('wait');
    assert.ok(result.startsWith('板子：' + name + ' · ' + flag));
    assert.ok(result.includes('route review show ' + flag + ' --version v0'));
    assert.ok(result.includes(path.join(ctx.dir, 'requests', 'r1.json')));
    assert.ok((await ui('status')).includes(name + ' · 未回复 1 条 · ' + flag));
  }
  assert.doesNotMatch(await ui('wait', { work }), /停止等待/);
  assert.doesNotMatch(await ui('wait'), /停止等待/);
  assert.match(await ui('wait', { dir: b.reviewDir }), /停止等待/);
  await a.messages.send(msg, png);
  assert.match(await ui('wait', { work }), /r2 · v0/);
  assert.equal(await ui('wait'), '暂时没有新消息');
});

test('ui：跨板等待也能发现后来打开的板子，和指定板并发领取不重复', async t => {
  const root = useHome(t);
  const waiting = ui('wait', { timeout: 2 });
  const b = register(temp(t), '新板');
  assert.equal(queue(b.dir, root).state().ai, 'waiting');
  await b.messages.send(msg, png);
  assert.match(await waiting, /^板子：新板/);
  await b.messages.send(msg, png);
  const results = await Promise.all([ui('wait'), ui('wait', { dir: b.reviewDir })]);
  assert.equal(results.filter(s => s.includes('r2 · v0')).length, 1);
});

test('ui：起始页令牌、Host、Origin、编号和上传边界', async t => {
  const dir = useHome(t);
  const { server, info } = await listen({ home: true, dir });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${info.port}`;
  assert.equal((await fetch(origin + '/list')).status, 403);
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { origin, authorization: `Bearer ${info.admin}` } })).json();
  const base = (await fetch(url)).url;
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(base + 'list', { headers: { origin: 'null' } })).status, 403);
  const raw = (route, headers) => new Promise((resolve, reject) => {
    const req = http.request(base + route, { method: 'POST', headers: { origin, connection: 'close', ...headers } }, r => { r.resume(); resolve(r.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(await raw('open', { host: 'evil' }), 403);
  assert.equal(await raw('upload', { 'content-length': 50 * 1024 ** 2 + 1 }), 413);
  assert.equal(await raw('send', { 'content-length': 65537 }), 413);
  for (const filename of ['a.exe', '..\\escape.epro2', 'bad.epro2']) {
    const res = await fetch(base + 'upload', { method: 'POST', body: 'not a zip', headers: { origin, 'x-filename': encodeURIComponent(filename), 'content-type': 'application/octet-stream' } });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, filename === 'bad.epro2' ? /损坏/ : /扩展名/);
  }
  assert.throws(() => openBoard('../escape'), /编号/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('ui：示例打开的是副本，起始页不泄露本地路径', t => {
  const dir = useHome(t), ctx = openBoard('555');
  fs.mkdirSync(ctx.dir); remember(ctx);
  assert.deepEqual(openBoard('555'), ctx);
  const list = library();
  assert.deepEqual(list.samples.map(s => s.id), ['51-ai','51-hand','555']);
  assert.equal(list.recent.length, 1);
  assert.equal(JSON.stringify(list).includes(JSON.stringify(dir).slice(1,-1)), false);
  assert.equal(openBoard(list.recent[0].id).reviewDir, ctx.reviewDir);
  assert.ok(ctx.reviewDir.startsWith(dir));
  assert.equal(fs.existsSync(path.join(ctx.reviewDir, '..', 'original.epro2')), false);
});

test('ui：重新开始才新建带时间的示例，保留旧板及消息，默认继续新板', async t => {
  useHome(t);
  const first = openBoard('555');
  fs.mkdirSync(first.dir); remember(first);
  await queue(first.dir).send(msg, png);
  const old = library().recent[0];
  const next = openBoard('555', true);
  assert.notEqual(next.dir, first.dir);
  fs.mkdirSync(next.dir); remember(next);
  assert.deepEqual(openBoard(old.id), first);
  remember(first);
  assert.deepEqual(openBoard('555'), next);
  const { recent } = library();
  assert.equal(recent.length, 2);
  assert.equal(recent.find(b => b.id === old.id).pending, 1);
  assert.match(recent.find(b => b.id !== old.id).name, /^555 定时器 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.throws(() => openBoard(old.id, true), /只有示例/);
});
