// AI 的草稿：看板自己认出板目录里的中间版本，留底、回放、对着提意见。数据用仓库示例板现造。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initialize } from '../src/stages/create.js';
import { placeCtx } from '../src/ui/library.js';
import { placeStatus } from '../src/ui/placeflow.js';
import { listen } from '../src/ui/server.js';
import { queue } from '../src/ui/events.js';
import { createSketches, recognize } from '../src/ui/sketches.js';

const example = name => JSON.parse(fs.readFileSync(new URL('../examples/boards/51-ai/' + name + '.json', import.meta.url)));
const design = example('design'), geometry = example('geometry');
const rows = Object.entries(design.pcb.place).map(([ref, [x, y, rot]]) => ({ ref, x, y, rot, side: 'top' }));
const { tracks, vias } = design.pcb;
const shift = (dx, list = rows) => list.map(r => ({ ...r, x: r.x + dx }));
const pairs = list => Object.fromEntries(list.map(r => [r.ref, [r.x, r.y, r.rot]]));
const full = (list, pcb = {}) => ({ board: design.board, parts: design.parts, pcb: { place: pairs(list), tracks: [], vias: [], ...pcb } });

function board(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-sketch-')), dir = path.join(root, 'b');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nets = new Map();
  const parts = design.parts.map(p => {
    const f = geometry.footprints.find(f => f.ref === p.id);
    for (const [pin, net] of Object.entries(p.pins)) if (net !== 'NC') nets.set(net, [...nets.get(net) || [], p.id + '.' + pin]);
    return { 位号: p.id, 名称: p.ic, 值: p.value || '', 封装: f.title, 功能: p.ic, 本体来源: '占位框', 本体框: f.bbox, 占位框: f.bbox,
      本体尺寸: [f.bbox.x2 - f.bbox.x1, f.bbox.y2 - f.bbox.y1], 焊盘: f.pads.map(q => ({ ...q, net: q.net ?? null, 类型: q.layer === 12 ? '直插' : '贴片' })) };
  });
  initialize(dir, { parts, nets: [...nets].map(([网络, 引脚]) => ({ 网络, 引脚, 类型: { up: '电源', down: '地' }[design.powers[网络]] || '信号' })),
    board: { 方式: 'C', 单位: 'mil', ...design.board, 圆角: 0, 安装孔: [], 建议板边距离: 40, 规则: design.pcb.rules } }, { name: '示例板' });
  let clock = Date.now() - 3600000;
  // 每写一个文件晚一秒，和 AI 真实存盘一样有先后。
  const put = (name, data, time = clock += 1000) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    fs.utimesSync(file, time / 1000, time / 1000);
    return file;
  };
  const step = n => {
    const p = JSON.parse(fs.readFileSync(path.join(dir, '进度.json')));
    p.当前 = n;
    p.步骤.forEach((s, i) => { s.状态 = i + 1 < n ? '已过关' : i + 1 === n ? '进行中' : '未开始'; });
    put('进度.json', p);
  };
  return { root, dir, put, step };
}
// 不测画图的用例用假的画笔，省掉展开整块板。
function sketches(t, dir, options = {}) {
  const s = createSketches(dir, { draw: async ({ place }) => ({ svg: '<svg/>', parts: place.map(r => r.ref), stats: { cross: 1 } }), ...options });
  t.after(() => s.close());
  return s;
}
const saved = (dir, no) => JSON.parse(fs.readFileSync(path.join(dir, 'ui/sketches', String(no).padStart(3, '0') + '.json')));
const brief = s => s.list().list.map(r => [r.no, r.from, r.routedFrom]);

test('识别：摆放数组、带摆放的走线、完整设计都认，其他数据不认', () => {
  assert.equal(recognize(rows).place, rows);
  assert.equal(recognize({ place: pairs(rows), tracks, vias }).tracks.length, tracks.length);
  assert.equal(recognize(full(rows)).tracks.length, 0);
  assert.equal(recognize({ tracks: [{ net: 'A', layer: 1, width: 10, points: [[0, 0], [1, 'x']] }, tracks[0]], vias: [{ net: 'A' }] }).tracks.length, 1);
  for (const data of [null, 3, 'ref', [], [1], [{ ref: 'R1' }], [{ ref: 'R1', x: null, y: null }], {}, { place: pairs(rows) }, { tracks: [] }, { board: {}, pcb: {} }])
    assert.equal(recognize(data), null, JSON.stringify(data)?.slice(0, 40));
});

test('扫描：内容相同只留一条，后来的试布并到同一版，换了摆放才另开一版', async t => {
  const { dir, put } = board(t), s = sketches(t, dir);
  assert.equal(s.state(), undefined, '没有草稿就不带字段');
  put('layout2/A.json', shift(10));
  put('layout2/A/placement.json', shift(10));
  await s.scan();
  assert.deepEqual(brief(s), [[1, 'layout2/A.json', undefined]]);
  put('layout2/A-test.json', { place: pairs(shift(10)), tracks, vias });
  await s.scan();
  assert.deepEqual(brief(s), [[1, 'layout2/A.json', 'layout2/A-test.json']]);
  assert.equal(saved(dir, 1).tracks.length, tracks.length);
  put('试/整板.json', full(shift(20), { tracks, vias }));
  put('B.json', shift(30, rows.map((r, i) => i ? r : { ...r, side: 'bottom' })));
  put('B-test.json', { place: pairs(shift(30)), tracks: tracks.slice(1), vias });
  await s.scan();
  assert.deepEqual(brief(s), [[1, 'layout2/A.json', 'layout2/A-test.json'], [2, '试/整板.json', undefined], [3, 'B.json', 'B-test.json']]);
  assert.equal(saved(dir, 3).place[0].side, 'bottom', '[x,y,角度] 不带正反面，从同一摆放里补');
  assert.equal(s.list().list[0].parts, rows.length);
  const first = s.list().list[0];
  assert.equal(first.at, fs.statSync(path.join(dir, 'layout2/A.json')).mtimeMs, '时间用文件修改时间');
  // 改来改去又回到旧内容，不重复收。
  put('layout2/C.json', shift(10));
  await s.scan();
  assert.equal(s.list().list.length, 3);
});

test('扫描：半成品、正式摆放、看板自己的文件、太深太大和链接都不算', async t => {
  const { root, dir, put } = board(t), s = sketches(t, dir);
  put('placement.json', rows);
  put('复制的正式版.json', rows);
  put('少.json', shift(5, rows.slice(0, rows.length / 2 - 1)));
  put('结果.json', { cross: 3, legal: true });
  let n = 0;
  for (const name of ['sch/a.json', 'ui/a.json', '摆放历史/001.json', 'node_modules/a.json', '__pycache__/a.json', '原理图核对资料_v3/a.json', '.cache/a.json',
    '一/二/三/a.json', 'layout2/器件.json', 'design.json']) put(name, shift(40 + n++));
  put('大.json', JSON.stringify(shift(60)) + ' '.repeat(3 * 1024 ** 2));
  const outside = path.join(root, '外面');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x.json'), JSON.stringify(shift(70)));
  fs.symlinkSync(outside, path.join(dir, '链接'), 'junction');
  fs.linkSync(path.join(outside, 'x.json'), path.join(dir, '硬链接.json'));
  await s.scan();
  assert.deepEqual(brief(s), []);
  put('一/二/刚好三层.json', shift(80));
  await s.scan();
  assert.deepEqual(brief(s), [[1, '一/二/刚好三层.json', undefined]]);
});

test('写到一半的坏 JSON 下次再看；没变化时不重读文件', async t => {
  const { dir, put } = board(t), s = sketches(t, dir), text = JSON.stringify(shift(10));
  put('A.json', text.slice(0, text.length / 2), Date.now());
  put('坏的.json', '{"ref":', Date.now() - 60000);
  await s.scan();
  assert.equal(s.list().list.length, 0);
  put('A.json', text, Date.now());
  await s.scan();
  assert.equal(s.list().list.length, 1);
  await s.view(1);
  const reads = t.mock.method(fs, 'readFileSync');
  await s.scan();
  assert.equal(reads.mock.callCount(), 0);
  put('A.json', shift(20));
  await s.scan();
  assert.ok(reads.mock.callCount());
});

test('AI 覆盖或删掉文件后，旧版照样能回放；重开服务清单还在', async t => {
  const { dir, put } = board(t), s = sketches(t, dir);
  put('A.json', shift(10));
  await s.scan();
  put('A.json', shift(20));
  await s.scan();
  fs.rmSync(path.join(dir, 'A.json'));
  await s.scan();
  const again = sketches(t, dir);
  for (const one of [s, again]) {
    assert.equal(one.list().list.length, 2);
    assert.ok((await one.view(1)).length);
  }
  assert.equal(saved(dir, 1).place[0].x, rows[0].x + 10);
  assert.equal(saved(dir, 2).place[0].x, rows[0].x + 20);
});

test('摆放页和布线页两个服务同时扫，不重号、不重复', async t => {
  const { dir, put } = board(t), a = sketches(t, dir), b = sketches(t, dir);
  for (let i = 1; i <= 6; i++) put(`v${i}.json`, shift(i));
  await Promise.all([a.scan(), b.scan()]);
  assert.deepEqual(a.list().list.map(r => r.no), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(brief(a), brief(b));
});

test('只留最近若干版，序号接着往下排', async t => {
  const { dir, put } = board(t), s = sketches(t, dir, { keep: 3 });
  for (let i = 1; i <= 5; i++) put(`v${i}.json`, shift(i));
  await s.scan();
  assert.deepEqual(s.list().list.map(r => r.no), [3, 4, 5]);
  assert.deepEqual([s.state().last, s.state().total], [5, 3]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'ui/sketches')).filter(n => /^\d+\.json$/.test(n)), ['003.json', '004.json', '005.json']);
  await assert.rejects(s.view(1), /没有这一版草稿/);
});

test('统计一次只画一版，先画最新的；画不出来的不反复画', async t => {
  const { dir, put } = board(t), order = [];
  let running = 0;
  const s = sketches(t, dir, { draw: async ({ place }) => {
    assert.equal(++running, 1);
    await new Promise(done => setTimeout(done, 5));
    running--;
    const no = place[0].x - rows[0].x;
    order.push(no);
    if (no === 2) throw Error('坏');
    return { svg: '<svg/>', stats: { cross: no } };
  } });
  for (let i = 1; i <= 4; i++) put(`v${i}.json`, shift(i));
  await s.scan();
  while (order.length < 4) await new Promise(done => setTimeout(done, 5));
  await new Promise(done => setTimeout(done, 40));
  assert.deepEqual(order, [4, 3, 2, 1]);
  assert.deepEqual(s.list().list.map(r => r.cross), [1, undefined, 3, 4]);
  await assert.rejects(s.view(2), /画不出来/);
});

test('自动跟随：正式板空着跟最新；摆好就不抢；第 4 步没走线时跟试布；有正式走线又不抢', async t => {
  const { dir, put, step } = board(t), s = sketches(t, dir);
  put('A.json', shift(10));
  await s.scan();
  assert.equal(s.state().follow, 1);
  put('placement.json', rows);
  assert.equal(s.state().follow, 0);
  put('旧试布.json', { place: pairs(shift(11)), tracks: tracks.slice(2), vias });
  await s.scan();
  assert.equal(s.state().follow, 0);
  step(4);
  put('placement.json', shift(1));
  put('AI走线.json', { tracks, vias });
  await s.scan();
  assert.deepEqual(brief(s).at(-1), [3, 'AI走线.json', undefined], '只有走线的配正式摆放');
  assert.equal(saved(dir, 3).place[0].x, rows[0].x + 1);
  assert.equal(s.state().follow, 3);
  put('review/v0/design.json', full(shift(1), { tracks: tracks.slice(1), vias }));
  put('review/review.json', { current: 'v0', versions: { v0: {} } });
  assert.equal(s.state().follow, 0);
});

test('第 4 步 review 里的版本也收：当前正式版和用户手动版不收，没登记完的下次再看', async t => {
  const { dir, put, step } = board(t), s = sketches(t, dir);
  put('placement.json', rows);
  step(4);
  put('review/v0/design.json', full(rows, { tracks, vias }));
  put('review/v1/design.json', full(rows, { tracks: tracks.slice(1), vias }));
  put('review/v2/design.json', full(rows, { tracks: tracks.slice(2), vias }));
  put('review/v3/design.json', full(rows, { tracks: tracks.slice(3), vias }), Date.now());
  put('review/manual/1/design.json', full(rows, { tracks: tracks.slice(4), vias }));
  put('review/review.json', { current: 'v0', versions: { v0: {}, v1: {}, v2: { kind: 'manual' } } });
  await s.scan();
  assert.deepEqual(brief(s), [[1, 'review/v1/design.json', undefined]]);
  put('review/review.json', { current: 'v0', versions: { v0: {}, v1: {}, v2: { kind: 'manual' }, v3: {} } });
  await s.scan();
  assert.deepEqual(brief(s).at(-1), [2, 'review/v3/design.json', undefined]);
});

test('看板：轮询只多几个数；单版页面带图和统计；意见走消息；目录外的文件读不到', async t => {
  const { root, dir, put } = board(t);
  fs.writeFileSync(path.join(root, '机密.json'), '{"机密":1}');
  put('layout2/P.json', shift(6));
  put('layout2/P-test.json', { place: pairs(shift(6)), tracks: tracks.slice(5), vias });
  const { server, info } = await listen(placeCtx(dir));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${info.port}`;
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { origin, authorization: `Bearer ${info.admin}` } })).json();
  const base = (await fetch(url)).url, get = async name => (await fetch(base + name)).json();
  const post = (name, body) => fetch(base + name, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let state;
  for (let i = 0; i < 100 && !(state = await get('state')).sketches; i++) await new Promise(done => setTimeout(done, 50));
  assert.deepEqual(Object.keys(state.sketches), ['last', 'total', 'rev', 'follow']);
  assert.equal(state.sketches.follow, 1);

  const page = await get('sketch/1'), [row] = (await get('sketches')).list;
  assert.match(page.svg, /^<svg/);
  assert.deepEqual(['R1', 'C5', 'SW1'].filter(ref => !page.parts.some(p => p.ref === ref)), []);
  assert.ok(page.lines.length, '还没连上的线照画');
  const ground = v => design.powers[v.net] === 'down';
  assert.equal(row.vias, vias.filter(v => !ground(v)).length);
  assert.equal(row.groundVias, vias.filter(ground).length);
  assert.ok(row.cross >= 0 && row.open > 0 && typeof row.legal === 'boolean');
  assert.equal(row.routedFrom, 'layout2/P-test.json');

  const port = info.port, token = new URL(base).pathname;
  const { request } = await import('node:http');
  // fetch 会先把 .. 化简掉，这里原样发出去。
  const raw = name => new Promise((yes, no) => request({ port, host: '127.0.0.1', path: token + name, headers: { host: `127.0.0.1:${port}` } }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => yes([res.statusCode, text]));
  }).on('error', no).end());
  assert.equal((await raw('sketch/1'))[0], 200);
  for (const name of ['sketch/../../机密.json', 'sketch/..%2f..%2f机密.json', 'sketch/..\\..\\机密.json', 'sketch/1.json', 'sketch/1/../index.json', 'sketch/index', 'sketch/0', 'sketch/-1', 'sketch/2', 'sketch/']) {
    const [status, text] = await raw(encodeURI(name).replaceAll('%25', '%'));
    assert.notEqual(status, 200, name);
    assert.doesNotMatch(text, /"机密"/);
  }

  for (const body of [{ no: 1, refs: [], text: ' ' }, { no: 9, refs: [], text: '好' }, { no: '../1', refs: [], text: '好' }, { no: 1, refs: ['没有'], text: '好' },
    { no: 1, refs: 'R1', text: '好' }, { no: 1, refs: [], text: '长'.repeat(501) }, { no: 1, refs: [], text: '好', from: 'x' }])
    assert.notEqual((await post('sketch', body)).status, 200, JSON.stringify(body).slice(0, 50));
  await queue(path.join(dir, 'ui')).notify('用户确认摆放', { key: 'k' });
  const words = '这两个再靠近一点\n别挡住按键';
  const sent = await (await post('sketch', { no: 1, refs: ['R1', 'C5'], text: words })).json();
  const list = queue(path.join(dir, 'ui')).list(), last = list.at(-1);
  assert.equal(list.length, 2);
  assert.equal(last.id, sent.id);
  assert.equal(last.summary, `用户在看 AI 的草稿第 1 版（还没定；来源 layout2/P.json，走线 layout2/P-test.json，存档 ui/sketches/001.json），选中 R1、C5。用户要求：${words}`);
  assert.deepEqual(last.board.sketch, { no: 1, from: 'layout2/P.json', copy: 'ui/sketches/001.json', refs: ['R1', 'C5'] });
  assert.ok(fs.existsSync(path.join(dir, last.board.sketch.copy)));
  assert.match(fs.readFileSync(path.join(dir, 'ui/said.jsonl'), 'utf8'), /（草稿第 1 版 · R1、C5）这两个再靠近一点/);
  assert.equal(placeStatus(placeCtx(dir), queue(path.join(dir, 'ui')), { rows, key: 'k', legal: true, errors: [] }, '').phase, 'waiting', '对草稿提的意见不顶掉前面的确认');
});
