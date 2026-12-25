import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { readZipEntries } from '../src/import/zip.js';
import { writeZip } from '../src/client/zip.js';
import { load } from '../src/exam/pack.js';
import { save } from '../src/util/atomic.js';
import { evaluate } from '../src/ui/place.js';
import { newSheet } from '../src/ui/library.js';
import { confirm, propose, stateOf, bytesOf } from '../src/sch/workspace.js';
import { readSheet } from '../src/sch/sheet.js';
import { applyPins, bestPins, planPins, pinsText, withPins } from '../src/stages/pins.js';
import { choose, updateNets } from '../src/stages/nets.js';
import { inspect, pass, progress } from '../src/stages/progress.js';

const titled = bytes => writeZip(readZipEntries(bytes).map(e => [e.rawName,e.name.endsWith('.epru') ? Buffer.from(e.data().toString().replace(/^(.*"docType":"SCH_PAGE".*)$/m,
  '$1\n{"type":"META","ticket":1,"id":"META"}||{"title":"P1"}|')) : e.data(),e.utf8]));
const json = f => JSON.parse(fs.readFileSync(f,'utf8'));
const netOf = (dir,pin) => json(path.join(dir,'网络.json')).find(n => n.引脚.includes(pin))?.网络;

// J2 两个脚各接一颗电阻：一根用标签，一根直接连线、没起名。摆放时上下放反，两根线交叉。
function board(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wish-pins-')), old = process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME = path.join(root,'home');
  t.after(() => {
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME = old;
    fs.rmSync(root,{ recursive:true, force:true, maxRetries:5 });
  });
  const dir = newSheet('小板','两颗电阻').schDir;
  propose(dir,titled(buildFixture({ blank:true })));
  propose(dir,[{ op:'add', ref:'J2', like:'J1', at:[900,-300] },{ op:'add', ref:'R3', like:'R1', at:[800,-500] },{ op:'add', ref:'R4', like:'R1', at:[1000,-500] },
    { op:'connect', net:'COL', pins:['J2.1','R3.2'] },{ op:'wire', points:['J2.2',[950,-300],[950,-500],'R4.1'] },{ op:'connect', net:'GND', pins:['R3.1','R4.2'] }]);
  assert.equal(confirm(dir,{ force:true }).step,1);
  updateNets(dir,{ VCC:{ 角色:'电源' }, GND:{ 角色:'地' } });
  const left = json(path.join(dir,'分组.json')).待定?.map(x => x.位号 ?? x) || [];
  if (left.length) choose(dir,Object.fromEntries(left.map(r => [r,'独立'])));
  const rows = json(path.join(dir,'placement.json')).map((r,i) => ({ ...r, x:300+i*350, y:300, rot:0, side:'top' })), at = new Map(rows.map(r => [r.ref,r]));
  Object.assign(at.get('J2'),{ x:1200, y:1200 }); Object.assign(at.get('R3'),{ x:800, y:1000 }); Object.assign(at.get('R4'),{ x:800, y:1300 });
  save(path.join(dir,'placement.json'),Buffer.from(JSON.stringify(rows)));
  return { dir, rows };
}
const mark = (dir,rows) => save(path.join(dir,'sch','可换脚.json'),rows);

test('换脚：标了哪些能换才算；电源、写错的脚、只有一个脚的组都不行', t => {
  const { dir } = board(t);
  assert.throws(() => planPins(dir),/还没标[^]*可换脚\.json/);
  mark(dir,[{ ref:'J2', pins:['1','9'] }]); assert.throws(() => planPins(dir),/J2\.9 在图里找不到/);
  mark(dir,[{ ref:'J2', pins:['1'] }]); assert.throws(() => planPins(dir),/至少两个脚/);
  mark(dir,[{ ref:'J2', pins:['1','1'] }]); assert.throws(() => planPins(dir),/重复写了 J2\.1/);
  mark(dir,[{ ref:'J1', pins:['1','2'] }]); assert.throws(() => planPins(dir),/J1\.1、J1\.2 接的是电源或地/);
  mark(dir,[{ ref:'J2', pins:['1','2'] }]);
  assert.throws(() => planPins(dir,{ wish:{ 'J2.1':'COL2' } }),/对不上[^]*多了 COL2/);
  assert.throws(() => planPins(dir,{ wish:{ 'R3.1':'COL' } }),/R3\.1 不在/);
  assert.equal(planPins(dir,{ wish:{ 'J2.1':'COL' } }).plan.size,0);
});

test('换脚：按摆放选不交叉的接法，写回原理图和板子；直接连线的脚也接得对，没换的不动', t => {
  const { dir, rows } = board(t);
  mark(dir,[{ ref:'J2', pins:['1','2'], note:'普通 IO' }]);
  const was = { a:netOf(dir,'J2.1'), b:netOf(dir,'J2.2') }, done = planPins(dir);
  assert.ok(done.after.cross<done.before.cross,pinsText(done));
  assert.deepEqual(Object.fromEntries(done.plan),{ 'J2.1':was.b, 'J2.2':was.a });
  assert.match(pinsText(done),/要换 2 个脚[^]*普通 IO/);
  assert.throws(() => applyPins(dir,done.plan),/第 2 步/);
  assert.equal(netOf(dir,'J2.1'),was.a,'没写回时板子不变');

  pass(dir,'作者');
  const files = ['器件','网络','原始网络','电路要点','进度'].map(n => fs.readFileSync(path.join(dir,n+'.json'),'utf8')), v = stateOf(dir).当前;
  save(path.join(dir,'分组.md.lock'),{ pid:process.pid }); // 不相关的锁不影响
  fs.mkdirSync(path.join(dir,'ui'),{ recursive:true });
  save(path.join(dir,'ui','proposals.json'),[{ seq:1, request:'ai', auto:false }]);
  assert.throws(() => applyPins(dir,done.plan),/等用户采用/);
  save(path.join(dir,'ui','proposals.json'),[]);
  const { todo } = applyPins(dir,done.plan,'试一下');
  assert.deepEqual(todo,[]);
  assert.notDeepEqual(['器件','网络'].map(n => fs.readFileSync(path.join(dir,n+'.json'),'utf8')),files.slice(0,2));
  const st = stateOf(dir), nets = json(path.join(dir,'网络.json')), group = pin => nets.find(n => n.引脚.includes(pin)).引脚;
  assert.equal(st.当前,'v'+(+v.slice(1)+1));
  assert.equal(st.已确认,st.当前);
  assert.deepEqual(group('J2.2'),['J2.2','R3.2']);
  assert.deepEqual([...group('J2.1')].sort(),['J2.1','R4.1']);
  assert.deepEqual(group('J1.2').filter(p => /^R[34]/.test(p)).sort(),['R3.1','R4.2']);
  assert.ok(evaluate(load(dir),rows).stats.cross<done.before.cross);
  assert.equal(json(path.join(dir,'器件.json')).find(p => p.位号==='J2').焊盘.find(q => q.num==='2').net,netOf(dir,'J2.2'));
  assert.equal(json(path.join(dir,'电路要点.json')).网络.GND.角色,'地');
  const sheet = readSheet(bytesOf(dir,st.当前)).parts.find(p => p.ref==='J2');
  assert.deepEqual(sheet.pins.map(p => p.net),['J2.1','J2.2'].map(p => netOf(dir,p)));
  assert.match(fs.readFileSync(path.join(dir,'sch','换脚对照.md'),'utf8'),/J2\.1（A） \| COL/);
  const tip = inspect(dir,2).items.find(i => i.label==='换过引脚');
  assert.match(tip.detail,/^2 个/); assert.ok(tip.ok && tip.advice);

  // 换回来就没有记录了
  applyPins(dir,planPins(dir,{ wish:{ 'J2.1':netOf(dir,'J2.2'), 'J2.2':netOf(dir,'J2.1') } }).plan);
  assert.equal(inspect(dir,2).items.some(i => i.label==='换过引脚'),false);
  assert.equal(progress(dir).当前,2);
});

test('换脚：中途写不进去时，板子和原理图都原样留着', t => {
  const { dir } = board(t);
  mark(dir,[{ ref:'J2', pins:['1','2'] }]);
  pass(dir,'作者');
  const { plan } = planPins(dir), all = () => ['器件.json','网络.json','原始网络.json','电路要点.json','分组.json','进度.json','original.epro2','sch/状态.json'].map(f => fs.readFileSync(path.join(dir,f)).toString('base64'));
  const before = all();
  fs.mkdirSync(path.join(dir,'sch','换脚对照.md'));
  assert.throws(() => applyPins(dir,plan));
  assert.deepEqual(all(),before);
});

test('换脚：真实规模的板子，结果不比原来差，同样的输入同样的结果', () => {
  const dir = 'test/fixtures/adc-module', data = load(dir), rows = json(path.join(dir,'起点.json'));
  const net = new Map(data.nets.flatMap(n => n.引脚.map(p => [p,n]))), pads = new Set(evaluate(data,rows).ctx.pads.map(p => p.ref+'.'+p.num));
  const pins = data.parts.find(p => p.位号==='U1').焊盘.map(q => 'U1.'+q.num).filter(p => pads.has(p) && net.get(p)?.类型==='信号');
  const groups = [{ ref:'U1', note:'', pins }], options = { rounds:1, steps:3000 }, plan = bestPins(data,rows,groups,options), next = withPins(data,plan);
  assert.ok(plan.size>1);
  assert.ok(evaluate(next,rows).stats.cross<=evaluate(data,rows).stats.cross);
  assert.deepEqual(next.nets.map(n => n.引脚.length),data.nets.map(n => n.引脚.length));
  assert.deepEqual([...bestPins(data,rows,groups,options)],[...plan]);
});
