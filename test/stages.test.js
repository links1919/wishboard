import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { load, read, pack } from '../src/exam/pack.js';
import { positionedFrame } from '../src/exam/placement.js';
import { assemble } from '../src/exam/run.js';
import { modulesFile } from '../src/placement/modules.js';
import { arrange } from '../src/placement/arrange.js';
import { initReviewFromRouted } from '../src/route/review.js';
import { initialize, recordSource } from '../src/stages/create.js';
import { suggest, updateNets, choose } from '../src/stages/nets.js';
import { initial, progress, pass, back, inspect, boardDir } from '../src/stages/progress.js';
import { stages } from '../src/ui/stages.js';
import { finish } from '../src/stages/finish.js';
import { main } from '../src/cli/main.js';
import { writeReport } from '../src/stages/final-report.js';
import { stitchVias } from '../src/floorplan/expand.js';

const fixture = 'test/fixtures/adc-module', rails = ['$2N42','$2N43','$2N45','$2N46','$2N49','$2N52'];
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'wish-stages-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const put = (dir,name,value) => fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(value));
const get = (dir,name) => read(path.join(dir,name+'.json'));
function adc(t) {
  const dir = temp(t);
  initialize(dir,load(fixture));
  return dir;
}

test('符号与网名分开；晶振、接口、模拟和时钟不靠子串误判', () => {
  const names = 'DGND VSS AGND VCC XTAL1 BICK LRCK SCLK SCK XIN XOUT BCLK CLK AIN1 AOUT VREF VCOM MIC MICK BLOCK IO OSC_A'.split(' ');
  const nets = names.map(网络 => ({网络,类型:'信号',引脚:[]}));
  const parts = ['J1','Y1'].map((位号,i) => ({位号,焊盘:[{num:'1',net:i ? 'OSC_A' : 'IO'}]}));
  const a = suggest({parts,nets,board:{}});
  for (const [role,ns] of [['地',names.slice(0,3)],['电源',['VCC']],['时钟',names.slice(4,13)],['模拟',names.slice(13,18)]]) {
    for (const n of ns) assert.deepEqual([a[n]?.角色,a[n]?.状态,a[n]?.来源],[role,'待确认','网名'],n);
  }
  for (const [n,r] of [['IO','对外接口'],['OSC_A','时钟']]) assert.deepEqual([a[n].角色,a[n].状态],[r,'确定']);
  assert.ok(!a.MICK && !a.BLOCK && !a.IO.线宽);
});

test('局部电源允许同芯片多脚、串阻感磁珠；多芯片、接口、缺对地电容或旁路信号排除', () => {
  function local(extra,cap = 'GND') {
    const parts = Object.entries({U1:['N','N'],C1:['N',cap],...extra}).map(([位号,pins]) => ({位号,焊盘:pins.map((net,num) => ({net,num}))}));
    const nets = ['N','GND','VCC'].map(网络 => ({网络,类型:'信号',引脚:[]}));
    return suggest({parts,nets,board:{规则:{trackWidth:7}}}).N;
  }
  for (const id of ['R1','L1','FB1']) assert.equal(local({[id]:['N','VCC']})?.线宽,7);
  for (const p of [{J1:['N']},{U2:['N']},{R1:['N','IO']},{D1:['N','VCC']},{R1:['N','VCC','VCC']}]) assert.notEqual(local(p)?.角色,'局部电源');
  assert.equal(local({},'IO'),undefined);
});

test('ADC 只建议六条；看板确认与否决均受保护，重算保留来源且不动摆放', async t => {
  const dir = adc(t), ctx = {placeDir:dir}, before = fs.readFileSync(path.join(dir,'placement.json'));
  const a = get(dir,'电路要点').网络;
  assert.deepEqual(Object.keys(a).filter(n => a[n].角色 === '局部电源').sort(),rails);
  assert.deepEqual([a.MCLK.角色,a.MCLK.状态],['时钟','待确认']);
  for (const id of ['GND','A3V3','A5V_QSD']) assert.deepEqual([a[id].来源,a[id].状态,a[id].线宽],['原理图符号','确定',id==='GND'?20:27]);
  assert.throws(() => updateNets(dir,{MCLK:{角色:'时钟',线宽:10}}),/线宽/);
  assert.throws(() => updateNets(dir,{'$2N45':{角色:'局部电源',线宽:0}}),/线宽/);
  await stages(ctx,null,{action:'net',changes:{'$2N45':{角色:'局部电源',线宽:11},MCLK:'普通'}});
  for (const id of ['$2N45','MCLK']) assert.throws(() => updateNets(dir,{[id]:'普通'}),/作者/);
  assert.equal(updateNets(dir).MCLK.来源,'作者');
  const seed = get(fixture,'起点'), data = load(dir);
  assert.equal(data.nets.find(n => n.网络==='$2N45').线宽,11);
  assert.equal(positionedFrame(data,seed).ex.design.nets.$2N45.width,11);
  await stages(ctx,null,{action:'net',changes:{'$2N45':'普通'}});
  assert.equal(load(dir).nets.find(n => n.网络==='$2N45').线宽,undefined);
  assert.deepEqual(fs.readFileSync(path.join(dir,'placement.json')),before);
});

test('模块按归属预留空间，检查重叠、板边和孔，候选保留锁定主件与作者尺寸', t => {
  const dir = adc(t);
  choose(dir,{R13:'U1',R14:'U1',R21:'U1',R22:'U1',C90:'U1'});
  const rows = get(fixture,'起点');
  const root = rows.find(r => r.ref==='U1');
  root.locked = true;
  Object.assign(rows.find(r => r.ref==='J3'),{x:1650,y:790,rot:90});
  put(dir,'placement',rows);
  const {plan} = inspect(dir,2);
  assert.ok(plan.overlaps.some(o => /J3.*U1.*mil/.test(o.text)));
  const modules = get(dir,'模块'), u = modules.find(m => m.主件==='U1');
  assert.equal(u.成员.length,21);
  assert.ok(u.宽>324 && u.高>324 && u.来源==='试摆');
  Object.assign(u,{来源:'作者',宽:u.宽+10});
  put(dir,'模块',modules);
  assert.throws(() => modulesFile(dir,path.join(dir,'placement.json')),/覆盖/);
  const {out,failed,feedback} = modulesFile(dir);
  assert.deepEqual(failed,[]);
  assert.match(feedback,/整板快速试布 .*非地过孔 .*未通干线.*过孔较多/);
  assert.equal(fs.existsSync(path.join(dir,'review')),false);
  assert.deepEqual(get(dir,'placement'),rows);
  assert.deepEqual(get(dir,'模块'),modules);
  const next = read(out);
  assert.deepEqual(next.find(r => r.ref==='U1'),root);
  put(dir,'placement',next);
  assert.ok(inspect(dir,2).ok);
  Object.assign(root,{x:150,y:150});
  put(dir,'placement',rows);
  const {bounds} = inspect(dir,2).plan;
  assert.match(bounds.join(),/U1 出板.*mil/);
  assert.match(bounds.join(),/U1 压 H101.*mil/);
});

test('看懂电路→模块落位→小件就位：重检、孔位、布局、记录、退回', t => {
  const dir = adc(t);
  assert.throws(() => pass(dir,'作者'),/关键网络/);
  const changes = Object.fromEntries(rails.map(n => [n,{角色:'局部电源'}]));
  const entries = updateNets(dir,{...changes,MCLK:{角色:'时钟'}});
  assert.equal(entries.$2N45.来源,'AI');
  assert.throws(() => pass(dir,'作者'),/待定/);
  const groups = choose(dir,{R13:'U1',R14:'U1',R21:'U1',R22:'U1',C90:'U1'});
  assert.match(pass(dir,'作者'),/模块落位/);
  const first = progress(dir).步骤[0];
  assert.ok(first.过关时间 && first.确认人==='作者' && first.检查摘要.length);
  assert.throws(() => pass(dir,'作者',1),/步骤/);
  assert.throws(() => back(dir,3),/退回/);
  assert.throws(() => pass(dir,'作者'),/主件/);
  const seed = get(fixture,'起点'), data = load(dir);
  put(dir,'placement',seed);
  put(dir,'板子',{...data.board,安装孔:[]});
  assert.ok(inspect(dir).ok);
  put(dir,'板子',data.board);
  assert.ok(inspect(dir).ok && inspect(dir).items.some(i=>i.advice && i.label==='WL-MECH-001'));
  const positions = {J1:[65,790,90],J2:[1000,65,0],J3:[2691,630,90],J4:[1920,1510,0]};
  const legal = structuredClone(seed);
  for (const r of legal) if (positions[r.ref]) [r.x,r.y,r.rot] = positions[r.ref];
  put(dir,'placement',legal);
  const caps = arrange(data,legal,groups).details.layout.results.find(r => r.id==='WL-PWR-001');
  assert.equal(caps.status,'pass');
  assert.ok(caps.evidence.some(line => line.includes('C96') && line.includes('U1.20')));
  pass(dir,'作者');
  assert.throws(() => pass(dir,'作者'),/确定成员/);
  const {rows,summary} = arrange(data,seed,groups);
  assert.match(summary,/局部引线 20\/20/);
  put(dir,'placement',rows);
  assert.ok(inspect(dir).ok && inspect(dir).items.some(i=>i.advice && i.label==='WL-MECH-001'));
  for (const r of rows) if (positions[r.ref]) [r.x,r.y,r.rot] = positions[r.ref];
  put(dir,'placement',rows);
  const design = assemble(data,rows).design;
  for (const n of rails) assert.equal(design.nets[n].width,data.board.规则.trackWidth);
  assert.match(pass(dir,'作者'),/route review start/);
  assert.throws(() => pass(dir,'作者'),/复查版本/);
  back(dir,2);
  assert.deepEqual(progress(dir).步骤.map(s=>s.状态),['已过关','进行中','未开始','未开始','未开始']);
  assert.deepEqual(get(dir,'placement'),rows);
  put(dir,'placement',[]);
  assert.throws(() => pass(dir,'作者'),/主件/);
});

const delivery = {
  exportProject(dir) {
    fs.mkdirSync(path.join(dir,'pcb'),{recursive:true});
    fs.writeFileSync(path.join(dir,'pcb/PCB1.epcb2'),'fixture');
    const file = path.join(dir,'WishBoard.eprj3');
    fs.writeFileSync(file,'fixture');
    return file;
  },
  verify:()=>({issues:[],summary:'DRC 0，飞线 0'})
};
function routed(t) {
  const dir = temp(t), p = initial();
  for (const s of p.步骤.slice(0,3)) s.状态 = '已过关';
  p.当前 = 4; p.步骤[3].状态 = '进行中'; put(dir,'进度',p);
  const parts = ['R1','R2'].map(id => ({id,ic:'R',pins:{1:'SIG'}}));
  const tracks = [{net:'SIG',layer:1,width:10,points:[[200,250],[700,250]]}];
  const design = {board:{width:900,height:650,layers:2},parts,pcb:{place:{R1:[200,250,0],R2:[700,250,0]},tracks,vias:[]}};
  const geometry = {footprints:parts.map(({id:ref})=>({ref,bbox:{x1:-20,y1:-20,x2:20,y2:20},pads:[{num:'1',at:[0,0],width:34,height:34,layer:1}]}))};
  initReviewFromRouted({reviewDir:path.join(dir,'review'),designObj:design,geometryObj:geometry});
  return {dir,design,tracks};
}
test('布线后又改过摆放：提醒重新布线，不拦', t => {
  const {dir} = routed(t), rows = [{ref:'R1',x:200,y:250,rot:0,side:'top'},{ref:'R2',x:700,y:250,rot:0,side:'top'}];
  const tip = () => inspect(dir).items.find(i => i.label==='摆放和布线不同');
  put(dir,'placement',rows);
  assert.equal(tip(),undefined);
  rows[1].x = 650;
  put(dir,'placement',rows);
  assert.match(tip().detail,/1 个器件（R2）.*review start/);
  assert.ok(inspect(dir).ok);
});

test('客户端网表差异要求从原理图导入变更，其他 DRC 仍回布线', t => {
  const issues = ['Netlist Error','Import Changes','Safe Spacing'].map(rule => ({rule,step:4,text:rule}));
  const report = writeReport(temp(t),{version:'v0'},{issues,stop:'客户端',steps:[{status:'未通过'}]});
  assert.equal(report.ok,false);
  for (const i of report.issues.slice(0,2)) {
    assert.match(i.line,/在嘉立创里打开 PCB，从原理图导入变更，核对后重跑/);
    assert.doesNotMatch(i.line,/回第 4 步/);
  }
  assert.match(report.issues[2].line,/回第 4 步/);
});
test('复查检查当前版连通与 DRC，交付必须重新检查', t => {
  const {dir,design,tracks} = routed(t);
  const replace = lines => put(dir,'review/v0/design',{...design,pcb:{...design.pcb,tracks:lines}});
  replace([]);
  assert.throws(() => pass(dir,'作者'),/SIG/);
  const bad = [...tracks,{net:'B',layer:1,width:10,points:[[400,200],[400,300]]}];
  replace(bad);
  assert.throws(() => pass(dir,'作者'),/drc-lite/);
  replace(tracks);
  pass(dir,'作者');
  replace(bad);
  assert.throws(() => pass(dir,'作者'),/drc-lite/);
  replace(tracks);
  assert.ok(inspect(dir).items.some(i=>i.advice && i.label==='WL-MECH-003'));
  design.parts.push({id:'MH1',ic:'安装孔',pins:{}});
  design.pcb.place.MH1 = [450,470,0];
  replace(tracks);
  assert.throws(() => pass(dir,'作者'),/终审未跑/);
  assert.equal(finish(dir,delivery).ok,true);
  assert.match(fs.readFileSync(path.join(dir,'终审报告.md'),'utf8'),/不能直接下单[\s\S]*WishBoard.eprj3/);
  assert.equal(progress(dir).步骤[4].状态,'进行中');
  replace([]);
  assert.throws(() => pass(dir,'作者'),/终审未跑或已过期/);
  replace(tracks);
  assert.match(pass(dir,'作者'),/完成/);
  assert.throws(() => pass(dir,'作者'),/已完成/);
});

test('终审建议不阻断交付，宽度问题带位号、网络、坐标、编号圈及修法', t => {
  const {dir,design} = routed(t);
  design.powers = {SIG:'up'};
  put(dir,'review/v0/design',design);
  const before = get(dir,'进度');
  const r = finish(dir,delivery);
  assert.equal(r.ok,true);
  assert.match(r.conclusion,/建议先看/);
  const issue = r.advice.find(i=>i.rule==='WL-PWR-002');
  assert.match(issue.line,/#\d+ · WL-PWR-002 · R1.1 \/ SIG · \(200, 250\) mil · 回第 1 步 .*线宽/);
  assert.ok(fs.readFileSync(path.join(dir,'终审整板.svg'),'utf8').includes('>'+issue.no+'</text></g>'));
  assert.equal(fs.readFileSync(path.join(dir,'终审报告.md'),'utf8').split('\n').filter(l=>l.includes(issue.line)).length,1);
  assert.deepEqual(get(dir,'进度'),before);
  assert.deepEqual(get(dir,'review/v0/design'),design);
});

test('仅已确认的局部电源可用板规默认宽度，导出失败不运行客户端', t => {
  const {dir,design} = routed(t);
  design.parts.push({id:'MH1',ic:'安装孔',pins:{}});
  design.pcb.place.MH1 = [450,470,0];
  design.pcb.rules = {trackWidth:10};
  put(dir,'review/v0/design',design);
  const role = (角色,线宽) => put(dir,'电路要点',{网络:{SIG:{状态:'确定',角色,线宽}}});
  role('电源',10);
  assert.ok(finish(dir,delivery).advice.some(i=>i.rule==='WL-PWR-002'));
  role('局部电源',9);
  assert.ok(finish(dir,delivery).advice.some(i=>i.rule==='WL-PWR-002'));
  role('局部电源',10);
  let ran = false;
  const report = finish(dir,{exportProject(){throw Error('输出不可写');},verify(){ran=true;}});
  assert.equal(report.stop,'导出嘉立创工程');
  assert.match(report.issues[0].line,/输出不可写/);
  assert.equal(ran,false);
});

test('终审打地孔保留锁网，未锁地时仍补孔', t => {
  const {dir,design} = routed(t);
  const geometry = get(dir,'review/geometry');
  design.powers = {GND:'down'};
  const before = structuredClone(design.pcb);
  assert.equal(stitchVias(design,geometry,{finish:true,lockedNets:new Set(['GND'])}),0);
  assert.deepEqual(design.pcb,before);
  assert.ok(stitchVias(design,geometry,{finish:true,lockedNets:new Set(['SIG'])})>0);
  assert.deepEqual(design.pcb.tracks,before.tracks);
  assert.ok(design.pcb.vias.every(v=>v.net==='GND'));
});

test('断网停在 drc-lite；客户端不在照样交工程，写明嘉立创检查没做', async t => {
  const {dir,design,tracks} = routed(t);
  design.parts.push({id:'MH1',ic:'安装孔',pins:{}});
  design.pcb.place.MH1 = [450,470,0];
  put(dir,'review/v0/design',design);
  pass(dir,'作者');
  put(dir,'review/v0/design',{...design,pcb:{...design.pcb,tracks:[]}});
  const r = finish(dir,delivery);
  assert.equal(r.stop,'drc-lite');
  assert.equal(r.issues[0].net,'SIG');
  assert.equal(r.issues[0].step,4);
  put(dir,'review/v0/design',{...design,pcb:{...design.pcb,tracks}});
  const old = process.env.WISH_NO_CLIENT;
  process.env.WISH_NO_CLIENT = '1';
  t.after(()=>{ if (old===undefined) delete process.env.WISH_NO_CLIENT; else process.env.WISH_NO_CLIENT=old; });
  const absent = finish(dir,{exportProject:delivery.exportProject});
  assert.equal(absent.ok,true);
  assert.match(absent.conclusion,/^工程已导出，嘉立创正式检查没做/);
  assert.equal(absent.steps.at(-1).status,'没做');
  assert.match(fs.readFileSync(path.join(dir,'终审报告.md'),'utf8'),/没做的原因：[\s\S]*检查DRC/);
  const {check} = await stages({reviewDir:path.join(dir,'review')},null,{n:5});
  assert.equal(check.report.unchecked,absent.unchecked);
  assert.equal(check.ok,true);
  // 没查过的，哪里都不能写成通过。
  const io=[];
  await main(['stage','check','--board',dir],{stdout:s=>io.push(s),stderr:s=>io.push(s)});
  assert.match(io.join(''),/没做 · 嘉立创正式检查/);
  pass(dir,'作者');
  const summary=progress(dir).步骤[4].检查摘要;
  assert.ok(summary.includes('嘉立创正式检查：没做'));
  assert.ok(!summary.some(s=>/终审|可以下单/.test(s)));
});

test('已有 PCB 要核对网表和板框，跳过 2～4，退回不取消跳过；拒绝异常进度', t => {
  const dir = temp(t);
  put(dir,'进度',initial(true,false));
  put(dir,'电路要点',{网络:{}}); put(dir,'分组',{分组:[],没分组:[{位号:'C1'}]});
  assert.throws(() => pass(dir,'作者'),/C1.*网表.*板框/);
  put(dir,'进度',initial(true)); put(dir,'分组',{分组:[],没分组:[]});
  put(dir,'design',{board:{width:100,height:200}});
  pass(dir,'作者');
  assert.equal(progress(dir).当前,5);
  assert.equal(inspect(dir).ok,false);
  assert.throws(() => back(dir,3),/退回/);
  assert.equal(back(dir,1).步骤[2].状态,'跳过');
  put(dir,'进度',{...initial(),当前:3});
  assert.throws(() => progress(dir),/无效/);
});

test('旧板无五步；建板与确认不污染两种打包或旧线宽', async t => {
  const root = temp(t), src = buildFixture({blank:true});
  for (const grouped of [false,true]) {
    const a = path.join(root,'a'+grouped), b = path.join(root,'b'+grouped);
    const files = pack(src,a,'C',{},grouped);
    for (const ctx of [{placeDir:a},{reviewDir:a},{workDir:a}]) assert.deepEqual(await stages(ctx,null,{}),{legacy:true});
    assert.throws(() => progress(a),/缺少/);
    const data = load(a), dir = temp(t);
    initialize(dir,data);
    assert.equal(boardDir({reviewDir:path.join(dir,'review')}),dir);
    assert.equal(fs.existsSync(path.join(dir,'wish.cmd')),false);
    assert.ok(data.nets.every(n => !('线宽' in n)));
    assert.deepEqual(pack(src,b,'C',{},grouped),files);
    for (const f of files) assert.deepEqual(fs.readFileSync(path.join(a,f)),fs.readFileSync(path.join(b,f)));
  }
});

test('终审遇到原工程移动、变化或多板时停下，不切换到独立工程',t=>{
  const {dir,design} = routed(t);
  design.parts.push({id:'MH1',ic:'安装孔',pins:{}});
  design.pcb.place.MH1 = [450,470,0];
  put(dir,'review/v0/design',design);
  const file = path.join(dir,'source.epro2'), bytes = buildFixture({multi:true});
  recordSource(dir,file,bytes);
  const issue = ()=>finish(dir,delivery).issues[0].line;
  assert.match(issue(),/移动/);
  fs.writeFileSync(file,'changed');
  assert.match(issue(),/内容已变化/);
  fs.writeFileSync(file,bytes);
  assert.match(issue(),/多板/);
  assert.deepEqual(fs.readFileSync(file),bytes);
});

test('已有 PCB：网表差异需显式确认；另一份底稿不能继承已核对的进度', async t => {
  const { main } = await import('../src/cli/main.js');
  const dir = temp(t), file = path.join(dir,'bad.epro2'), out = path.join(dir,'board');
  fs.writeFileSync(file,buildFixture({ breakNetlist:true }));
  const errors = [], run = (source,...args) => main(['import',source,'--out',out,...args],
    {stdout:() => {},stderr:s => errors.push(s)});
  const matched = () => inspect(out).items.find(i => i.label.includes('网表一致')).ok;
  assert.equal(await run(file),1);
  assert.equal(progress(out).原工程.path,file);
  assert.equal(matched(),false);
  assert.equal(await run(file,'--allow-netlist-diff'),0,errors.join('\n'));
  assert.equal(matched(),true);
  assert.equal(await run('test/fixtures/import/mini.epro2'),2);
  assert.match(errors.at(-1),/另一块板/);
  assert.equal(matched(),true);
});

test('板子尺寸支持无孔、任意孔位、圆角和越界校验',async t=>{
  const {resize}=await import('../src/stages/size.js');
  const {frame}=await import('../src/exam/placement.js');
  const dir=adc(t);
  const size={width:100,height:80,radius:2,layers:2,holes:[]};
  assert.deepEqual(resize(dir,size),size);
  const ex=frame({board:load(dir).board});
  assert.equal(ex.holes.length,0);
  assert.deepEqual(ex.design.board,{width:3937.008,height:3149.606,layers:2});
  assert.equal(ex.design.meta.layout.board.cornerRadius,78.74);
  const holes=Array.from({length:6},(_,i)=>({at:[10+i*10,30],drill:2,pad:3,r:3}));
  resize(dir,{holes});
  const board=load(dir).board;
  assert.deepEqual(frame({board}).holes,board.安装孔);
  assert.throws(()=>resize(dir,{holes:[{at:[100,10]}]}),/安装孔/);
  assert.deepEqual(load(dir).board,board);
});

test('布线候选保留输入线，追加版本，逐项报错，只有 pick 切换',async t=>{
  const {placeRoutes,reviewPick}=await import('../src/route/review.js');
  const {dir,design}=routed(t);
  const geometry=get(dir,'review/geometry');
  const opts={dir:path.join(dir,'versions'),design,geometry,nets:new Set(['SIG']),png:false};
  await assert.rejects(placeRoutes({...opts,routes:{tracks:[{},{}],vias:[{}]}}),/tracks\[0\].*tracks\[1\].*vias\[0\]/s);
  const tracks=[{net:'SIG',layer:1,width:10,points:[[200,250],[700,250]]}];
  const r=await placeRoutes({...opts,routes:{tracks},tool:true});
  assert.equal(r.comparison.length,2);
  assert.deepEqual(get(dir,'versions/v1/design').pcb.tracks[0],tracks[0]);
  assert.equal(r.review.current,'v0');
  assert.throws(()=>reviewPick({dir:opts.dir,version:'v1'}),/理由/);
  assert.equal(reviewPick({dir:opts.dir,version:'v1',reason:'核对等长'}).review.current,'v1');
});
