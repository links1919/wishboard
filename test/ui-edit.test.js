import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { importProject } from '../src/import/index.js';
import { buildEpro2 } from '../src/import/export.js';
import { initReviewFromRouted, loadReviewState, loadVersionDesign, reviewDone, reviewTry, reviewPick, reviewShow, formatReviewShow, formatReviewTry } from '../src/route/review.js';
import { routesHash, writeProvenance } from '../src/route/provenance.js';
import { editRoutes } from '../src/route/edit.js';
import { current } from '../src/ui/library.js';
import { openChanges, change, exportBoard } from '../src/ui/changes.js';
import { queue, formatMessage } from '../src/ui/events.js';
import { respond, decide, comparison } from '../src/ui/responses.js';
import { inspect, applyAction, draw, tryMoves } from '../src/ui/pcb.js';

function sample() {
  const place = { R1: [100,100,0], R2: [700,100,0], R3: [100,400,0], R4: [700,400,0], R5: [820,520,0] };
  const parts = Object.keys(place).map((id,i) => ({ id, ic: 'R_0603', pins: { 1: ['SIG','SIG','B','B','GND'][i] } }));
  const tracks = ['SIG','B'].map((net,i) => ({ net, layer: 1, width: 10, points: [[100,100+i*300],[700,100+i*300]] }));
  const design = { board: { width: 900, height: 650, layers: 2 }, parts, pcb: { place, tracks, vias: [] } };
  const geometry = { footprints: parts.map(({ id: ref }) => ({ ref, bbox: { x1:-20,y1:-20,x2:20,y2:20 },
    pads: [{ num: '1', at: [0,0], width: 34, height: 34, layer: 1 }] })) };
  return { design, geometry };
}
function setup(t, input = sample()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-edit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { design, geometry } = input;
  initReviewFromRouted({ reviewDir: dir, designObj: design, geometryObj: geometry });
  const open = () => openChanges(dir, current(dir));
  return { dir, open };
}
const line = { type:'draw', net:'SIG', layer:1, width:10, from:[100,100], at:[700,100] };
const move = { type:'move', refs:['R1'], delta:[0,75] };
const rip = { type:'delete', targets:['t1'] };
const save = { type:'save' };
const bytes = m => JSON.stringify([m.design, m.geometry]);

test('网页编辑：所有动作可逐字节撤销重做，重开保留游标；移动只断开相连的线，补线全通', async t => {
  const { dir, open } = setup(t);
  let m = open();
  async function step(action) {
    const before = bytes(m);
    const after = (await change(dir, m, action)).pcb;
    assert.notEqual(bytes(after), before);
    assert.equal(bytes(open()), bytes(after));
    assert.equal(bytes((await change(dir, open(), { type:'undo' })).pcb), before);
    m = (await change(dir, open(), { type:'redo' })).pcb;
    assert.equal(bytes(m), bytes(after));
  }
  const untouched = JSON.stringify(m.design.pcb.tracks[1]);
  await step(move);
  assert.equal(JSON.stringify(m.design.pcb.tracks), '[' + untouched + ']');
  assert.deepEqual(m.info.unconnected, ['SIG']);
  await step({ type:'rotate', refs:['R1'] });
  await step({ type:'flip', refs:['R5'] });
  await step({ type:'reconnect' });
  assert.deepEqual(m.info.unconnected, []);
  assert.deepEqual(m.info.errors, []);
  await step({ type:'via', at:[550,250], net:'GND' });
  assert.throws(() => draw(m, { type:'via', at:[550,250], net:'GND' }), /重叠/);
  await step({ type:'delete', targets:['v1'] });
  await step({ type:'delete', targets:['t1.1'] });
  await step({ ...line, net:'B', from:[100,400], at:[300,400], via:true });
  await step({ ...line, net:'B', from:[300,400], at:[500,400], layer:2 });
  await step({ ...move, refs:['R3','R4'] });
});

test('补线：取断线最宽值，保留未断的工具铜，不给别处的地焊盘打孔；跨步骤及保存仍记得线宽', async t => {
  const input = sample(), { design, geometry } = input;
  const [sig, b] = design.pcb.tracks;
  const stub = { ...sig, width: 32, points: [[700,100],[780,100]] };
  design.pcb.tracks = [{ ...sig, width: 27, points: [[100,100],[300,100]] },
    { ...sig, points: [[300,100],[700,100]] }, b, stub];
  writeProvenance(design, ['tool','tool','tool','tool'], []);
  const { dir, open } = setup(t, input);
  await change(dir, open(), move);
  await change(dir, open(), { type:'rotate', refs:['R1'] });
  await change(dir, open(), save);
  const m = (await change(dir, open(), { type:'reconnect' })).pcb;
  assert.deepEqual(m.info.unconnected, []);
  assert.deepEqual(m.info.errors, []);
  assert.deepEqual(m.design.pcb.vias, []);
  assert.deepEqual(m.design.pcb.tracks.slice(0,2), [b,stub]);
  const added = m.design.pcb.tracks.slice(2);
  assert.ok(added.length && added.every(t => t.net === 'SIG' && t.width === 27));
  assert.equal(m.design.nets, undefined);
  const ai = await tryMoves(design, geometry, [{ ref:'R1', at:[100,175], angle:90 }]);
  assert.deepEqual(ai.design.pcb,m.design.pcb);
});

test('补线：恢复原有窄焊盘的引线宽度；规定了线宽则优先用网络规则', async () => {
  const { design, geometry } = sample();
  design.pcb.tracks[0].width = 27;
  geometry.footprints[1].pads[0].height = 17;
  for (const width of [27, 12]) {
    if (width === 12) {
      design.nets = { SIG:{ class:'signal' } };
      design.netClasses = { signal:{ width } };
    }
    const out = await tryMoves(design, geometry, [{ ref:'R1', at:[100,175] }]);
    assert.equal(out.remaining,0);
    assert.deepEqual([...new Set(out.design.pcb.tracks.filter(t => t.net === 'SIG').map(t => t.width))], [width]);
  }
});

test('补地：底层铺铜，只给原先经过孔接地而移动后断开的顶层焊盘补孔', async t => {
  const input = sample(), { design, geometry } = input;
  design.meta = { layout:{ pours:[{ net:'GND', layers:[2], outline:[0,0,900,650] }] } };
  design.parts[2].pins[1] = design.parts[3].pins[1] = 'GND';
  for (const fp of geometry.footprints.slice(2,4)) fp.pads[0].layer = 2;
  design.pcb.tracks[1] = { net:'GND', layer:1, width:18, points:[[820,520],[760,520]] };
  design.pcb.vias = [{ net:'GND', at:[760,520], diameter:24, drill:12 }];
  writeProvenance(design,['tool','tool'],['tool']);
  const { dir, open } = setup(t, input);
  assert.deepEqual(open().info.unconnected,[]);
  await change(dir,open(),{ type:'move', refs:['R5'], delta:[-300,0] });
  assert.deepEqual(open().info.unconnected,['GND']);
  assert.deepEqual(open().design.pcb.vias,[]);
  const m = (await change(dir,open(),{ type:'reconnect' })).pcb;
  assert.deepEqual(m.info.unconnected,[]);
  assert.deepEqual(m.info.errors,[]);
  assert.equal(m.design.pcb.vias.length,1);
  assert.equal(m.design.pcb.tracks.length,2);
  assert.equal(m.design.pcb.tracks[1].width,18);
});

test('网页布线：与默认 editRoutes 同结果，作者画线不允许 AI 拆除', () => {
  const { design, geometry } = sample();
  design.pcb.tracks.shift();
  const doc = { version:1, routesHash:routesHash(design), edits:[{ op:'draw', net:'SIG', layer:1, points:[line.from,line.at], reason:'补线' }] };
  const normal = editRoutes(design, geometry, doc);
  const quick = editRoutes(design, geometry, doc, { skipMetrics:true });
  assert.ok(normal.ok && quick.ok, JSON.stringify(normal.report?.failures));
  assert.equal(JSON.stringify(normal.design), JSON.stringify(quick.design));
  const hand = draw(inspect(design, geometry), line).design;
  const ai = editRoutes(hand, geometry, { version:1, routesHash:routesHash(hand), edits:[{ op:'rip', targets:['t2'], reason:'测试保护' }] });
  assert.equal(ai.ok, false);
  assert.match(JSON.stringify(ai), /protected_author/);
});

test('起点、线宽、跨网和碰撞在预览和落笔时都受约束；走线上放孔跟随网络', () => {
  const { design, geometry } = sample(), m = inspect(design, geometry);
  assert.throws(() => draw(m, { type:'start', at:[300,300] }), /空白/);
  for (const [op, why] of [[{ at:[200,200], width:1 },/宽/],[{ at:[100,400] },/接到/],[{ at:[100,560] },/B/]]) {
    assert.match(draw(m, { ...line,...op }, true).error, why);
    assert.throws(() => draw(m, { ...line,...op }), why);
  }
  assert.equal(draw(m, { type:'via', at:[300,100], net:'GND' }).design.pcb.vias[0].net, 'SIG');
  assert.throws(() => applyAction(m, { type:'delete', targets:['R1'] }), /原理图/);
});

test('剪到内部 T 点，保留分叉、干线；不能移动锁定器件', () => {
  const { design, geometry } = sample();
  design.pcb.tracks.push({ net:'SIG', layer:1, width:10, points:[[300,100],[300,250]] });
  const moved = applyAction(inspect(design, geometry), move).design;
  assert.deepEqual(moved.pcb.tracks[0].points, [[300,100],[700,100]]);
  assert.deepEqual(moved.pcb.tracks.slice(1), design.pcb.tracks.slice(1));
  design.parts[0].locked = true;
  assert.throws(() => applyAction(inspect(design, geometry), move), /锁定/);
});

test('草稿拒绝并发写和复查试改；未布完可采用、不用轮数，但不可结束和导出', async t => {
  const { dir, open } = setup(t), a = open(), b = open();
  await change(dir, a, rip);
  await assert.rejects(change(dir, b, move), /刷新/);
  await assert.rejects(reviewTry({ dir, goal:'改线' }), /草稿/);
  await change(dir, open(), save);
  const review = loadReviewState(dir);
  assert.equal(review.current, 'v1');
  assert.equal(review.roundsUsed, 0);
  assert.match(review.versions.v1.goal, /未布完/);
  assert.equal(open().status.dirty, false);
  await assert.rejects(reviewDone({ dir, reason:'检查' }), /未布通/);
  assert.throws(() => exportBoard({ ...open(), original:path.join(dir,'review.json') }), /未布完/);
});

test('老复查目录兼容；碰撞仍落在新位置、禁止保存；只改位置也能区别版本', async t => {
  const { dir, open } = setup(t), file = path.join(dir, 'review.json');
  const review = loadReviewState(dir);
  delete review.versions.v0.boardHash;
  fs.writeFileSync(file, JSON.stringify(review));
  const a = open();
  const bad = (await change(dir, a, { ...move, delta:[0,300] })).pcb;
  assert.deepEqual(bad.design.pcb.place.R1,[100,400,0]);
  assert.ok(bad.info.errors.length);
  await assert.rejects(change(dir, open(), save));
  await change(dir, open(), { type:'undo' });
  await change(dir, open(), { ...move, refs:['R5'] });
  await change(dir, open(), save);
  const b = open();
  assert.equal(routesHash(b.design), routesHash(a.design));
  assert.equal(b.head.base, 'v1');
  assert.ok(current(dir).boardHash);
  assert.deepEqual(b.design.pcb.place.R5,[820,595,0]);
});

test('翻面按版本读几何，不污染旧版；导出读回位置、角度、面别、焊盘和铜一致', async t => {
  const input = fs.readFileSync(new URL('./fixtures/import/mini.epro2', import.meta.url));
  const { design, geometry } = importProject(input);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-flip-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  initReviewFromRouted({ reviewDir:dir, designObj:design, geometryObj:geometry });
  const open = () => openChanges(dir, current(dir));
  assert.throws(() => applyAction(open(), { ...move, refs:['MH1'] }), /安装孔/);
  await change(dir, open(), { type:'flip', refs:['C1','R2'] });
  await change(dir, open(), { ...move, refs:['C1'] });
  await change(dir, open(), { type:'rotate', refs:['C1'] });
  await change(dir, open(), save);
  const m = open();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'geometry.json'))), geometry);
  assert.ok(fs.existsSync(path.join(dir,'v1','geometry.json')));
  assert.notDeepEqual(m.geometry, geometry);
  const built = buildEpro2(input, m.design, m.geometry);
  built.verify(built.bytes);
  const back = importProject(built.bytes);
  assert.deepEqual(back.geometry, m.geometry);
  for (const key of ['place','tracks','vias']) assert.deepEqual(back.design.pcb[key], m.design.pcb[key]);
  assert.deepEqual(back.design.meta.wishboard.bottomParts, m.design.meta.wishboard.bottomParts);
});

test('布线：两次普通点击跨过重绘或发生在请求中，都只在第一击端点打一个孔', async () => {
  const source = fs.readFileSync(new URL('../src/ui/public/editor.js', import.meta.url), 'utf8');
  for (const wait of [false, true]) {
    const actions = [];
    let pending = Promise.resolve();
    const click = vm.runInNewContext(source + `
      tool = 'w'; wire = { layer: 1, net: 'P3.7', at: [2350,250], history: [] };
      (x, timeStamp) => editorUp({ clientX: x, clientY: 229, timeStamp }, {});
    `, {
      svg: { getScreenCTM: () => ({ a: 1 }) }, eventPoint: e => [e.clientX,e.clientY], boardPoint: p => p,
      enqueue: fn => pending = pending.then(fn), $: () => ({ value: '10' }), session: () => ({}),
      api: async (_, { action }) => { actions.push(action); return { result: { at: action.at } }; },
      loadBoard: async () => {}, layer: 0
    });
    click(2509, 100);
    if (wait) await pending; else await Promise.resolve();
    click(2510, 310);
    await pending;
    assert.deepEqual(actions.map(a => [a.via, ...a.at]), [[false,2509,229], [true,2509,229]]);
    click(2600, 400);
    await pending;
    assert.equal(actions[2].layer, 2);
  }
});

// 试改与网页编辑用同一块小板，避免靠截图或仿造版本验证采用结果。
async function requested(t, count = 1, input, items = []) {
  const { dir, open } = setup(t,input), ctx = { reviewDir:dir, dir:path.join(dir,'ui') };
  fs.mkdirSync(ctx.dir);
  const q = queue(ctx.dir), issues = Array.from({ length:count }, (_,i) => ({ text:'原话'+i,
    selection:{ items, parts:[], nets:[] }, hotspots:[] }));
  await q.send({ board:current(dir), issues }, Buffer.from('png'));
  await q.take('r1');
  const trial = (issue=1, x=800, extra={}) => reviewTry({ dir, noPng:true, request:'r1', issue,
    moves:{ reason:'排齐', moves:[{ ref:'R5', at:[x,520] }] }, ...extra });
  const reply = (...versions) => respond(ctx, 'reply', 'r1', { message:'<script>1</script>',
    issues:versions.map((version,i) => ({ no:i+1, version, message:'说明' })) });
  const key = () => ({ id:'r1', token:q.list()[0].response.token });
  const act = (action, no=1, rest={}) => decide(ctx, { ...key(), action, no, ...rest });
  return { dir, open, ctx, q, trial, reply, key, act };
}

test('按问题试改：不占轮数，不动手动草稿，第九次拒绝，普通 try 仍拒绝草稿', async t => {
  const { dir, open, trial } = await requested(t,2);
  await change(dir, open(), move);
  const before = bytes(open());
  for (let i=0; i<8; i++) assert.equal((await trial()).autoAdopted, false);
  await assert.rejects(trial(), /8 次/);
  await assert.rejects(trial(1,800,{ request:'r99' }), /消息不存在/);
  await assert.rejects(reviewTry({ dir }), /草稿/);
  assert.equal((await trial(2,780)).from, 'v8');
  assert.equal(loadReviewState(dir).roundsUsed,0);
  assert.equal(current(dir).version,'v0');
  assert.equal(bytes(open()),before);
});

test('AI 移动和网页移动后补线逐字节相同；不动 B，不能用命令行采用', async t => {
  const { dir, open, trial } = await requested(t);
  const cut = (await change(dir, open(), move)).pcb;
  const manual = (await change(dir, open(), { type:'reconnect' })).pcb;
  const out = await trial(1,800,{ moves:{ reason:'向上移', moves:[{ ref:'R1', at:[100,175] }] } });
  assert.equal(JSON.stringify(loadVersionDesign(dir,'v1')),JSON.stringify(manual.design));
  assert.deepEqual(cut.design.pcb.tracks,[sample().design.pcb.tracks[1]]);
  assert.equal(out.moveReport.removed,1); assert.equal(out.moveReport.restored,1);
  assert.ok(formatReviewTry(out).split('\n').length <= 30);
  await change(dir, open(), { type:'discard' });
  assert.throws(() => reviewPick({ dir, version:'v1', reason:'好' }), /网页/);
});

test('AI 移动：碰撞、越界、锁定、功能块、安装孔、翻面均拒绝', async () => {
  const { design:d, geometry:g } = sample();
  const attempt = (at, extra) => tryMoves(d,g,[{ ref:'R5', at, ...extra }]);
  await assert.rejects(attempt([100,100]),/太近|重叠|碰撞|间距/);
  await assert.rejects(attempt([899,600]),/板边|越界|板框/);
  await assert.rejects(attempt([800,520],{ flip:true }),/翻面/);
  d.parts[4].locked = true;
  await assert.rejects(attempt([800,520]),/锁定/);
  d.parts[4].locked = false;
  // 05-4：只有含多个器件（或带模板走线）的功能块才受保护；单器件的“块”（考场展开的样子）可以挪。
  d.meta = { wishboard:{ refMap:{ 'block.R1':'R5', 'block.R2':'R6' } } };
  await assert.rejects(attempt([800,520]),/功能块/);
  const hole = importProject(fs.readFileSync(new URL('./fixtures/import/mini.epro2', import.meta.url)));
  await assert.rejects(tryMoves(hole.design,hole.geometry,[{ ref:'MH1',at:[80,90] }]),/安装孔/);
});

test('逐题回复：只回话、更新、校验出处和质量、同一版本可解决两题', async t => {
  const { dir, ctx, q, trial, reply, key } = await requested(t,2);
  await assert.rejects(respond(ctx,'reply','r8',{ message:'问' }), /不存在/);
  await respond(ctx,'reply','r1',{ message:'请确认' });
  const old = key();
  await trial(); await trial(2,780,{ from:'v0' });
  await assert.rejects(reply('v1','v2'), /应从 v1/);
  await assert.rejects(reply('v8'), /每个问题/);
  await assert.rejects(reply('v8',undefined), /不存在/);
  const file = path.join(dir,'v1','metrics.json'), m = JSON.parse(fs.readFileSync(file));
  const write = () => fs.writeFileSync(file,JSON.stringify(m));
  m.drc.errors = 1; write(); await assert.rejects(reply('v1','v1'),/DRC/);
  m.drc.errors = 0; m.connectivity.unconnected.push('B'); write();
  await assert.rejects(reply('v1','v1'),/没连上/);
  m.connectivity.unconnected.pop(); write(); await reply('v1','v1');
  assert.equal(q.state().messages[0].response.message,'<script>1</script>');
  await assert.rejects(decide(ctx,{ ...old, action:'return' }),/已更新/);
});

test('采用前缀，剩余问题带原选区重新发送，决定只投递一次', async t => {
  const { dir, ctx, q, trial, reply, key, act } = await requested(t,2);
  await trial(); await trial(2,780); await reply('v1','v2');
  assert.deepEqual(comparison(ctx,{ ...key(),no:2 }).moved,['R5']);
  await act('adopt');
  assert.equal(current(dir).version,'v1');
  assert.equal(loadVersionDesign(dir,'v1').pcb.place.R5[0],800);
  assert.match((await q.take('r1')).decision.summary,/没要问题 2/);
  assert.equal(await q.take('r1'),undefined);
  await assert.rejects(act('refine',1,{ text:'继续' }), /已经决定/);
  await act('feedback',1,{ text:'再挪一点' });
  const next = await q.take('r2');
  assert.equal(next.relatedTo,'r1'); assert.equal(next.board.version,'v1');
  assert.equal(next.issues.length,1); assert.equal(next.issues[0].text,'原话1');
  assert.match(next.feedback,/再挪一点/);
});

test('决定：先处理草稿，再提示差异；可明确覆盖、退回或按最新版重做', async t => {
  for (const action of ['adopt','refine','return','redo']) {
    const { dir, open, ctx, q, trial, reply, act } = await requested(t);
    await trial(); await reply('v1');
    await change(dir,open(),move);
    assert.ok((await act('adopt')).draft);
    assert.deepEqual(await act('refine',1,{ text:'继续' }), await act('adopt'));
    await change(dir,open(),save);
    await assert.rejects(act('adopt',1,{ confirmVersion:'../bad' }), /版本不存在/);
    assert.match((await act('adopt')).conflict,/R1/);
    assert.equal(current(dir).version,'v2');
    assert.deepEqual(await act('refine',1,{ text:'继续' }), await act('adopt'));
    await act(action,1,{ confirmVersion:'v2', text:action === 'refine' ? '继续' : undefined });
    assert.equal(current(dir).version,['adopt','refine'].includes(action) ? 'v1':'v2');
    if (action==='redo') {
      const next = await q.take('r2');
      assert.equal(next.board.version,'v2');
      assert.equal(next.comment,'请在最新版 v2 上重做');
      const msg = formatMessage({ request: next },ctx);
      assert.match(msg,/请在最新版 v2 上重做/);
      assert.doesNotMatch(msg,/用户已采用|接着改/);
    }
  }
});

test('继续改遇到冲突后改发重做，保留用户写的要求并校验长度', async t => {
  const { dir, open, q, trial, reply, act } = await requested(t);
  await trial(); await reply('v1');
  await change(dir,open(),move);
  await change(dir,open(),save);
  const text = '再把 R5 向下移 20 mil';
  assert.ok((await act('refine',1,{ text })).conflict);
  await assert.rejects(act('redo',1,{ text:'改'.repeat(501) }), /1 到 500/);
  assert.equal(q.list().length,1);
  await act('redo',1,{ text });
  const next = await q.take('r2');
  assert.equal(next.board.version,'v2');
  assert.equal(next.comment,`请在最新版 v2 上重做；用户还说：${text}`);
  assert.equal(next.feedback,`r1：用户退回了回复，并说：${next.comment}`);
});

test('ask：版本方案、纯文字选择和都不要；保留原文', async t => {
  for (const no of [1,2,0]) {
    const { dir, ctx, q, trial, act } = await requested(t);
    await trial();
    const ask = version => respond(ctx,'ask','r1',{ question:'<script>2</script>', options:[
      { name:'移', message:'改位置', version },{ name:'留', message:'不改' }] });
    await assert.rejects(ask('../v1'), /不存在/);
    await ask('v1');
    await assert.rejects(act('refine',1,{ text:'继续' }), /有效的操作/);
    assert.equal(q.state().messages[0].response.question,'<script>2</script>');
    await act(no?'choose':'feedback',no,{ text:'都不合适' });
    assert.equal(current(dir).version,no===1?'v1':'v0');
    if (no) assert.match((await q.take('r1')).decision.summary,/选择了/);
    else assert.equal((await q.take('r2')).comment,'都不合适');
  }
});

test('AI 移动：补不通也存为未布完，不送回新增的断网', async t => {
  const input = sample();
  input.design.pcb.tracks = [];
  input.design.meta = { layout:{ keepouts:[{ id:'wall',kind:'mechanical',rect:[400,0,500,650],
    layers:[1,2],prohibit:['TRACK','VIA','COMPONENT'],reason:'机械隔断' }] } };
  const { dir, trial } = await requested(t,1,input);
  const out = await trial();
  assert.match(formatReviewTry(out),/未布完/);
  assert.ok(loadReviewState(dir).versions.v1.unconnected > 0);
  await assert.rejects(trial(1,450), /禁布|隔断|禁止/);
});

test('普通 try 的输出与 05-2 逐字节相同；相同的改线绑定消息后，断网增加不能送回', async t => {
  const { dir, reply } = await requested(t);
  const opts = { dir, goal:'移除 SIG', noPng:true, release:['SIG'], edits:{ version:1,
    routesHash:routesHash(sample().design), edits:[{ op:'rip', targets:['t1'], reason:'重新布线' }] } };
  const text = formatReviewTry(await reviewTry(opts)).replaceAll(dir.replaceAll('\\','/'),'<dir>');
  assert.equal(text, `断开网络：SIG
第 1/8 轮 → v1（出发 v0，routesHash 4cbe4e5eb87d64da）| 目标：移除 SIG
第 4 级代价（相对当前）：非地过孔 0→0，非地线长(mil) 1200→600，弯数 0→0，小台阶+锯齿 0→0
结论：未自动采用（相对当前版「更差」，相对 v0「更差」，当前仍为 v0）
变化指标（相对出发版）：
  [↓] 未布通网络：0 → 1
  [↑] 非地线长(mil)：1200 → 600
改前图：<dir>/v1/before.svg
改后图：<dir>/v1/after.svg
剩余轮数：7/8（WishBoard 默认值，待校准）`);
  const out = await reviewTry({ ...opts, request:'r1', issue:1 });
  await assert.rejects(reply(out.version),/没连上/);
});

test('布线继续改：先验文字，合并同版本前缀，按采用后的版本重发全部问题', async t => {
  const { dir, ctx, q, trial, reply, act } = await requested(t,3,undefined,[{ kind:'part', id:'R5' },{ kind:'track', id:'gone' }]);
  await trial(); await reply('v1','v1',undefined);
  const before = loadReviewState(dir);
  for (const text of ['  ', '改'.repeat(501)]) {
    await assert.rejects(act('refine',1,{ text }), /1 到 500/);
    assert.deepEqual(loadReviewState(dir),before);
    assert.equal(q.list().length,1);
    assert.ok(!q.list()[0].decision);
  }
  await act('refine',1,{ text:'再向右挪一点' });
  assert.equal(current(dir).version,'v1');
  const [old,next] = q.list();
  assert.equal(old.decision.label,'已采用到问题 2 · 已发继续改的要求');
  assert.equal(old.decision.no,2);
  assert.equal(next.kind,'refine'); assert.equal(next.relatedTo,'r1');
  assert.equal(next.comment,'再向右挪一点');
  assert.deepEqual(next.board,current(dir));
  assert.deepEqual(next.issues[0].selection.parts,['R5']);
  assert.deepEqual(next.issues[0].missing,['gone']);
  assert.deepEqual(next.issues.map(i => i.text),old.issues.map(i => i.text));
  assert.equal(next.feedback,'r1：用户采用到问题 2（v1），没要问题 3，要在这基础上继续改：再向右挪一点');
  assert.match(formatMessage(await q.wait(0),ctx),/用户已采用.*v1.*接着改/);
  await assert.rejects(act('feedback',1,{ text:'再发' }), /已经决定/);
});

test('DL-03 提示移动器件，仍不能无请求使用 --moves', async t => {
  const input = sample(); input.design.pcb.place.R5 = [739,400,0];
  const { dir } = setup(t,input);
  const show = reviewShow({ dir, noPng:true });
  assert.match(formatReviewShow(show), /DL-03.*--request rN --issue N --moves/);
  const hint = mode => formatReviewShow({ ...show, review:{ ...show.review, mode } }).split('\n').find(s => s.startsWith('DL-03'));
  assert.match(hint('exam'), /考场脚本不支持.*--moves/);
  assert.doesNotMatch(hint('exam'), /--dir/);
  assert.match(hint('pipeline'), /第 5 步/);
  await assert.rejects(reviewTry({ dir,moves:{} }), /--request.*看板/);
  const out = await reviewTry({ dir, noPng:true, goal:'移除 SIG', release:['SIG'], edits:{ version:1,
    routesHash:routesHash(input.design), edits:[{ op:'rip', targets:['t1'], reason:'重新布线' }] } });
  assert.match(formatReviewTry(out), /DL-03.*--moves/);
});
