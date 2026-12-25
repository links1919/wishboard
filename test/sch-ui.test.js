import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { readZipEntries } from '../src/import/zip.js';
import { writeZip } from '../src/client/zip.js';
import { bytesOf, confirm, openSheet, previewRevise, propose, sheetView, stateOf, use } from '../src/sch/workspace.js';
import { run } from '../src/sch/cli-board.js';
import { importBoard, library, newSheet, openBoard, placeCtx, recentBoards, remember, schCtx, thumbnail } from '../src/ui/library.js';
import { live, nextStep, saidLog } from '../src/ui/live.js';
import { listen } from '../src/ui/server.js';
import { queue } from '../src/ui/events.js';
import { progress } from '../src/stages/progress.js';
import { commands } from '../src/cli/commands/stages.js';

// 合成工程的图页没有标题，补上，和真实工程一致。
const titled = bytes => writeZip(readZipEntries(bytes).map(e => [e.rawName,e.name.endsWith('.epru') ? Buffer.from(e.data().toString().replace(/^(.*"docType":"SCH_PAGE".*)$/m,
  '$1\n{"type":"META","ticket":1,"id":"META"}||{"title":"P1"}|')) : e.data(),e.utf8]));
const blank = titled(buildFixture({ blank:true }));
const pins = [{ op:'text', text:'说明', at:[100,-700] }];
const value = v => [{ op:'set', ref:'R1', value:v }];
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'wish-sch-ui-')), old = process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME = path.join(dir,'home');
  t.after(() => {
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME = old;
    fs.rmSync(dir,{ recursive:true, force:true, maxRetries:5 });
  });
  return dir;
}
const fresh = () => { const ctx = newSheet('小板','按一下亮灯'); return { ctx, dir:ctx.schDir }; };
async function serve(t, ctx) {
  fs.mkdirSync(ctx.dir,{ recursive:true });
  const { server, info } = await listen(ctx), origin = 'http://127.0.0.1:'+info.port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { url } = await (await fetch(origin+'/open',{ method:'POST', headers:{ Origin:origin, Authorization:'Bearer '+info.admin } })).json();
  const base = origin+(await fetch(url,{ redirect:'manual' })).headers.get('location');
  const call = async (route, body, headers = {}) => {
    const res = await fetch(base+route, body ? { method:'POST', headers:{ Origin:origin, 'Content-Type':'application/json', ...headers }, body:JSON.stringify(body) } : {});
    return { status:res.status, type:res.headers.get('content-type'), text:await res.text(), get json() { return JSON.parse(this.text); } };
  };
  return { call, admin:() => fetch(origin+'/open',{ method:'POST', headers:{ Origin:origin, Authorization:'Bearer '+info.admin } }) };
}
const settle = async ai => { for (let i=0; i<200 && (ai.status().busy || ai.status().queued); i++) await sleep(50); };

test('工作区：新建空图，交版只增不覆盖，可换起点、退回、比较；改错时不留半版', t => {
  setup(t);
  const { dir } = fresh();
  assert.equal(stateOf(dir).当前,'v1');
  assert.throws(() => confirm(dir),/还是空的/);
  const first = fs.readFileSync(path.join(dir,'sch/v1.epro2'));
  assert.equal(propose(dir,blank,{ note:'导入一张' }).v,'v2');
  const r = propose(dir,value('2k'),{ note:'R1 改 2k\n第二行' });
  assert.deepEqual([r.v,r.from],['v3','v2']);
  assert.ok(r.did.some(s => /2k/.test(s)));
  assert.equal(propose(dir,value('3k'),{ from:'v2' }).v,'v4');
  assert.throws(() => propose(dir,[{ op:'set', ref:'R404', value:'1' }]),/没有交成[^]*R404/);
  assert.throws(() => propose(dir,{}),/数组/);
  assert.throws(() => propose(dir,pins,{ from:'v9' }),/没有这一版/);
  assert.throws(() => use(dir,'../v1'),/没有这一版/);
  use(dir,'v3');
  const st = stateOf(dir);
  assert.deepEqual(st.版本.map(x => [x.v,x.来自]),[['v1',null],['v2','v1'],['v3','v2'],['v4','v2']]);
  assert.equal(st.当前,'v3');
  assert.equal(st.版本[2].说明,'R1 改 2k 第二行');
  assert.deepEqual(bytesOf(dir,'v1'),first);
  const view = sheetView(dir,'v3',{ against:'v2' });
  assert.match(view.diff,/R1：值 .* → 2k/);
  assert.match(view.svg,/#ea580c/);
  assert.equal(sheetView(dir,'v3').diff,null);
});

test('命令：propose 报版本、做了什么、检查和图；status 列各版和用户要求', async t => {
  const root = setup(t), { ctx, dir } = fresh(), out = [], io = { stdout:s => out.push(s) };
  propose(dir,blank);
  await queue(ctx.dir).notify('用户要求：灯要绿色',{ stage:0 });
  const file = path.join(root,'改图.json');
  fs.writeFileSync(file,'\uFEFF'+JSON.stringify(value('4.7k')));
  assert.equal(await run('propose',['--board',dir,'--file',file,'--note','换阻值'],io),0);
  assert.match(out[0],/已交 v3（从 v2 改）[^]*4\.7k[^]*错误 \d+ 条，提醒 \d+ 条[^]*图：.*v3\.(png|svg)/);
  await run('status',['--board',dir],io);
  assert.match(out[1],/小板 · 还没有板子 · 当前 v3[^]*需求：按一下亮灯[^]*v3（当前） · 从 v2 · AI[^]*换阻值[^]*未处理 用户要求：灯要绿色/);
  await assert.rejects(run('propose',['--board',dir],io),/--file/);
});

test('起始页：新图显示“原理图”和渲染图；确认后同一张卡片变成板子；跨板 wait 能看到要求', async t => {
  setup(t);
  assert.throws(() => newSheet('',''),/名称/);
  assert.throws(() => newSheet('x','a'.repeat(1001)),/需求/);
  const { ctx, dir } = fresh();
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/原理图 · 用户：/);
  propose(dir,blank);
  fs.mkdirSync(ctx.dir);
  remember(ctx);
  let [card] = library().recent;
  assert.equal(card.name,'小板 · 原理图');
  assert.match(thumbnail(card.id),/data-ref="R1"/);
  assert.deepEqual(openBoard(card.id),ctx);
  await queue(ctx.dir).notify('用户要求：改一下',{ stage:0 });
  assert.equal(recentBoards()[0].first.summary,'用户要求：改一下');
  confirm(dir,{ force:true });
  assert.ok(openBoard(card.id).placeDir);
  remember(openBoard(card.id)); remember(ctx);
  assert.equal(library().recent.length,1);
  assert.match(library().recent[0].name,/摆放中/);
  assert.ok(recentBoards().some(b => b.alias && b.first && b.ctx.schDir));
});

test('页面接口：会话和来源校验、无本机路径、选中的器件随要求送出、有错误要再点一次', async t => {
  setup(t);
  const { ctx, dir } = fresh(), { call } = await serve(t,ctx);
  propose(dir,blank);
  assert.match((await call('')).text,/id="versionList"/);
  assert.equal((await call('send',{ text:'x' },{ Origin:'http://evil' })).status,403);
  assert.equal((await call('confirm',{ v:'v2', path:'C:/x' })).status,400);
  const state = await call('state');
  assert.equal(state.json.sch.current,'v2');
  assert.ok(!JSON.stringify(state.json.sch).includes('sch-ui-'));
  const sheet = await call('sheet',{ v:'v2', against:'v1' });
  assert.ok(sheet.json.shown.some(p => p.ref==='R1'));
  assert.ok(!sheet.text.includes('sch-ui-'));
  assert.equal((await call('sheet',{ v:'../../x' })).status,400);
  assert.equal((await call('send',{ text:'  ' })).status,400);
  assert.equal((await call('send',{ text:'x', refs:'R1' })).status,400);
  const sent = await call('send',{ text:'换成 2k', refs:['R1'], nets:['GND'] });
  assert.equal(sent.json.waiting[0].text,'针对 R1、网络 GND，用户要求：换成 2k');
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/原理图 · 用户：R1、网络 GND 换成 2k/);
  assert.deepEqual(saidLog(dir).map(r => [r.step,r.user]),[[0,true]]);
  assert.match((await call('copy',{})).json.text,/第 0 步 原理图[^]*"选中器件":\["R1"\]/);
  assert.equal((await call('withdraw',{ id:sent.json.waiting[0].id })).json.waiting.length,0);
  const file = await call('export',{ v:'v2' });
  assert.match(file.type,/octet-stream/);
  // 重复位号是错误
  propose(dir,[{ op:'add', ref:'R7', like:'R1', at:[900,-300] },{ op:'wire', points:['R7.1',[800,-300]] }]);
  const wrong = await call('confirm',{ v:'v3' });
  assert.ok(wrong.json.errors>0);
  assert.ok(!fs.existsSync(path.join(dir,'进度.json')));
  assert.equal((await call('confirm',{ v:'v2' })).status,400);
  await call('use',{ v:'v2' });
  assert.equal(stateOf(dir).当前,'v2');
  assert.equal((await call('goto',{ n:1 })).status,400);
});

test('确认建板：第 1 步开始，原理图成为底稿；改一版带到板子，旧看板作废，预演不动原板', async t => {
  setup(t);
  const { dir } = fresh();
  propose(dir,blank);
  assert.equal(confirm(dir,{ force:true }).step,1);
  assert.equal(progress(dir).板名,'小板');
  assert.deepEqual(fs.readFileSync(path.join(dir,'original.epro2')),bytesOf(dir,'v2'));
  assert.equal(openSheet(dir).版本.length,2,'确认过的版本不重复登记');
  assert.throws(() => confirm(dir,{ force:true }),/没有改动/);
  const { call, admin } = await serve(t,placeCtx(dir));
  assert.equal((await call('stages',{})).json.schematic,'已确认');
  propose(dir,value('2k'));
  assert.equal((await call('stages',{})).json.schematic,'v3 还没带到板子');
  const tree = () => fs.readdirSync(dir).sort().join();
  const before = tree(), look = previewRevise(dir,'v3');
  assert.match(look.text,/R1（.*2k）/);
  assert.doesNotMatch(look.text,/已接到/);
  assert.equal(tree(),before);
  const done = confirm(dir,{ v:'v3', force:true });
  assert.ok(done.revised && done.step>=1);
  assert.equal(stateOf(dir).已确认,'v3');
  assert.equal(openSheet(dir).版本.length,3);
  assert.deepEqual((await call('stages',{})).json,{ stale:true });
  assert.equal((await call('board',{})).status,410);
  assert.equal((await admin()).status,410);
});

test('已有工程：第一版取 original.epro2；板子在别处换过原理图时补一版', t => {
  setup(t);
  const { placeDir:dir } = importBoard('小板.epro2',blank);
  assert.deepEqual(openSheet(dir).版本.map(x => x.说明),['导入时的原理图']);
  assert.equal(stateOf(dir).已确认,'v1');
  assert.equal(schCtx(dir).dir,path.join(dir,'sch','ui'));
  fs.writeFileSync(path.join(dir,'original.epro2'),buildFixture());
  assert.deepEqual([openSheet(dir).当前,stateOf(dir).已确认],['v2','v2']);
});

const config = { provider:'claude', executable:process.execPath };
test('连上 AI 就按需求画，只发一次；关键步骤停时画完停下等确认', async t => {
  setup(t);
  const { ctx, dir } = fresh(), seen = [], errors = [];
  const ai = live(ctx,async (c,d,text) => {
    seen.push(text);
    propose(dir,blank);
    await nextStep(dir).catch(e => errors.push(e.message));
    return { answer:'画好了', tokens:1 };
  });
  t.after(() => ai.close());
  const q = queue(ctx.dir);
  await ai.begin(q);
  assert.equal(seen.length,0);
  ai.control({ ...config, action:'connect', mode:'key' });
  await ai.begin(q); await ai.begin(q); await settle(ai);
  assert.equal(seen.length,1);
  assert.match(seen[0],/从空图画起[^]*part common[^]*sch propose[^]*等用户确认/);
  assert.doesNotMatch(seen[0],/stage next/);
  assert.match(errors[0],/原理图要等用户/);
  assert.ok(!fs.existsSync(path.join(dir,'进度.json')));
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/原理图 · AI：画好了/);
  assert.equal(saidLog(dir)[0].step,0);
});
test('一口气画完：原理图有错误不放行，没错误用 stage next 进第 1 步；已有板子时必须用户确认', async t => {
  setup(t);
  const { ctx, dir } = fresh(), errors = [], out = [];
  let prompt, step;
  const ai = live(ctx,async (c,d,text) => { prompt = text; try { await step(); } catch (e) { errors.push(e); } return { answer:'先停在这里', tokens:1 }; });
  t.after(() => ai.close());
  const q = queue(ctx.dir), go = async () => {
    ai.control({ ...config, action:'connect', mode:'end' });
    ai.enqueue(q,(await q.notify('用户要求：继续',{ stage:0 })).id);
    await settle(ai);
    assert.deepEqual(errors,[]);
    ai.control({ action:'disconnect' });
  };
  const stage = commands.find(c => c.name==='stage');
  step = async () => {
    await assert.rejects(nextStep(dir),/空的/);
    propose(dir,blank);
    propose(dir,[{ op:'add', ref:'R7', like:'R1', at:[900,-300] },{ op:'wire', points:['R7.1',[800,-300]] }]);
    await assert.rejects(nextStep(dir),/还有错误/);
    use(dir,'v2');
    await stage.run(['next','--board',dir,'--note','电路很简单'],{ stdout:s => out.push(s) });
  };
  await go();
  assert.match(out[0],/进入第 1 步/);
  assert.match(prompt,/一口气画完[^]*stage next[^]*5\. 终审/);
  assert.equal(typeof JSON.parse(prompt.split('\n').at(-1)),'object','板子数据没有被截断');
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/原理图 · AI：电路很简单/);
  assert.ok(saidLog(dir).at(-1).step>=1);
  assert.ok(library().recent[0].name.includes('摆放中'));
  step = async () => {
    propose(dir,value('9k'));
    await assert.rejects(nextStep(dir),/用户在看板确认/);
  };
  await go();
  assert.doesNotMatch(prompt,/stage next --board/);
  assert.notEqual(stateOf(dir).已确认,stateOf(dir).当前);
});
test('一口气画完：AI 忘了过关时替它往下走；只回答问题、没交新版时不动', async t => {
  setup(t);
  const { ctx, dir } = fresh(), seen = [];
  let draw = false;
  const ai = live(ctx,async (c,d,text) => { seen.push(text); if (draw) { draw = false; propose(dir,blank); } return { answer:'好了', tokens:1 }; });
  t.after(() => ai.close());
  const q = queue(ctx.dir), ask = async () => { ai.enqueue(q,(await q.notify('用户要求：说说看',{ stage:0 })).id); await settle(ai); };
  ai.control({ ...config, action:'connect', mode:'end' });
  await ask();
  assert.ok(!fs.existsSync(path.join(dir,'进度.json')));
  draw = true;
  await ask();
  await settle(ai);
  assert.ok(progress(dir).当前>=1);
  assert.match(seen[2],/第 1 步 看懂电路/);
});
