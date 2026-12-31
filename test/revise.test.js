import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { readZipEntries } from '../src/import/zip.js';
import { writeZip } from '../src/client/zip.js';
import { importProject, openProject } from '../src/import/index.js';
import { exportEpro2 } from '../src/import/export.js';
import { openChanges, exportBoard } from '../src/ui/changes.js';
import { current, home } from '../src/ui/library.js';
import { finish } from '../src/stages/finish.js';
import { load, read } from '../src/exam/pack.js';
import { assemble } from '../src/exam/run.js';
import { baseline } from '../src/exam/placement.js';
import { fromSchematic, fromPcb, recordSource } from '../src/stages/create.js';
import { currentBoard } from '../src/stages/current.js';
import { updateNets, choose } from '../src/stages/nets.js';
import { pass, progress } from '../src/stages/progress.js';
import { setLock } from '../src/stages/trunks.js';
import { resize } from '../src/stages/size.js';
import { main } from '../src/cli/main.js';
import { placeRoutes, initReviewFromRouted } from '../src/route/review.js';
import { revise, refreshRoutes, ROUTES } from '../src/stages/revise.js';

const edit = (bytes,fn) => writeZip(readZipEntries(bytes).map(e=>[e.rawName,e.name.endsWith('.epru') ? Buffer.from(fn(e.data().toString())) : e.data(),e.utf8]));
const get = (dir,name) => read(path.join(dir,name));
const rec = (type,id,body) => JSON.stringify({type,ticket:9,id})+'||'+JSON.stringify(body)+'|\n';
const drop = (text,id) => text.split('\n').filter(l=>!l.includes('"id":"'+id+'"') && !l.includes('"parentId":"'+id+'"')).join('\n');
// 新电阻 R9：SIG 到 GND
const r9 = rec('COMPONENT','s_r9',{partId:'part1',x:900,y:-100,rotation:0,isMirror:false})+
  Object.entries({Designator:'R9',Device:'dev-r',Value:'2k','Unique ID':'gge0009'}).map(([key,value],i)=>rec('ATTR','r9a'+i,{parentId:'s_r9',key,value})).join('')+
  [['w91',870,'SIG'],['w92',930,'GND']].map(([id,x,net])=>rec('WIRE',id,{})+rec('LINE',id+'l',{lineGroup:id,startX:x,startY:-100,endX:x,endY:-60})+rec('ATTR',id+'n',{parentId:id,key:'NET',value:net})).join('');
const blank = buildFixture({blank:true});

async function board(t,bytes=blank,size,root=os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(root,'wish-revise-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fromSchematic(dir,importProject(bytes).project,'小板');
  fs.writeFileSync(path.join(dir,'original.epro2'),bytes);
  recordSource(dir,path.join(dir,'original.epro2'),bytes);
  updateNets(dir,{VCC:{角色:'电源',线宽:15,理由:'主电源'}},'作者');
  if (size) resize(dir,size);
  const loose = get(dir,'电路要点.json').未处理;
  if (loose.待定.length) choose(dir,Object.fromEntries(loose.待定.map(r=>[r,'独立'])));
  fs.writeFileSync(path.join(dir,'placement.json'),JSON.stringify(baseline(load(dir)).map(r=>r.ref==='R1' ? {...r,locked:true} : r)));
  for (let i=0;i<3;i++) pass(dir,'作者');
  const data = load(dir), {design,geometry} = assemble(data,get(dir,'placement.json'));
  if (size) {
    // 四层板只看改图，放一根现成的内层线，不自动布线
    design.pcb.tracks = [{net:'SIGNAL',layer:16,width:10,points:[[1000,1500],[1200,1500]]}];
    initReviewFromRouted({reviewDir:path.join(dir,'review'),designObj:design,geometryObj:geometry});
  } else {
    await placeRoutes({dir:path.join(dir,'review'),design,geometry,variants:1,tool:true,png:false,nets:new Set(data.nets.map(n=>n.网络))});
    pass(dir,'作者');
  }
  fs.writeFileSync(path.join(dir,'笔记.md'),'# 板子笔记\n\n- 用户：排针靠左\n');
  // 原理图页面的版本和消息，换板子时不能动
  fs.mkdirSync(path.join(dir,'sch'));
  fs.writeFileSync(path.join(dir,'sch','v1.json'),'{}');
  return dir;
}
const copper = (d,...nets) => ['tracks','vias'].flatMap(k=>d.pcb[k].filter(t=>nets.includes(t.net))).map(({net,...t})=>t);
const files = dir => fs.readdirSync(dir,{recursive:true}).filter(f=>fs.statSync(path.join(dir,f)).isFile()).sort()
  .map(f=>[f,fs.readFileSync(path.join(dir,f)).toString('base64')]);

test('从原理图做起的板：终审前后都能在看板导出，终审过的给终审那一份', async t=>{
  const dir = await board(t,blank,undefined,home()), review = path.join(dir,'review');
  const model = ()=>openChanges(review,current(review));
  const first = exportBoard(model(),dir);
  assert.ok(!first.final);
  assert.ok(importProject(first.bytes).cmp.ok);
  for (const [verify,ok] of [[()=>({skipped:true,reason:'没装嘉立创EDA'}),true],[()=>({issues:[],summary:'违规 0'}),true],[()=>({issues:[{rule:'间距',text:'太近',step:4}],summary:'违规 1'}),false]]) {
    const report = finish(dir,{verify}), got = exportBoard(model(),dir);
    assert.equal(report.ok,ok,report.conclusion);
    assert.equal(!!got.final,ok);
    if (ok) assert.deepEqual(got.bytes,fs.readFileSync(report.out));
    assert.ok(importProject(got.bytes).cmp.ok);
  }
});

test('换值：摆放、走线、确认都保留，停在第 4 步并带上布线，交付后网表一致', async t=>{
  const dir = await board(t), rows = get(dir,'placement.json'), old = currentBoard(dir).design;
  setLock(dir,'SIGNAL',true);
  const {report,step,text} = revise(dir,edit(blank,s=>s.replace('"value":"10k"','"value":"22k"')));
  assert.equal(step,4);
  assert.deepEqual(report.器件.换值,[{位号:'R1',旧:'10k',新:'22k'}]);
  assert.deepEqual(report.网络,[]);
  assert.deepEqual(get(dir,'placement.json'),rows);
  const now = currentBoard(dir);
  assert.deepEqual(copper(now.design,'VCC','GND','SIGNAL'),copper(old,'VCC','GND','SIGNAL'));
  assert.equal(now.design.parts.find(p=>p.id==='R1').value,'22k');
  assert.deepEqual(get(dir,'route-plan.json').locks.map(l=>l.net),['SIGNAL']);
  const e = get(dir,'电路要点.json').网络.VCC;
  assert.deepEqual([e.来源,e.线宽],['作者',15]);
  assert.ok(fs.existsSync(path.join(dir,'改图前-1/review/review.json')) && fs.existsSync(path.join(dir,'改图前-1/original.epro2')));
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/排针靠左[\s\S]*原理图已改/);
  assert.equal(fs.readFileSync(path.join(dir,'改图报告.md'),'utf8'),text);
  assert.match(pass(dir,'作者'),/检查交付/);
  const out = path.join(dir,'交付.epro2');
  const r = exportEpro2({base:fs.readFileSync(path.join(dir,'original.epro2')),...now,out,initializeBlank:true,preserveSilk:true});
  assert.ok(r.ok,r.error);
  assert.ok(importProject(out).cmp.ok);
});

test('四层板改原理图：层数和内层铺铜不变，写回的工程仍是四层', async t=>{
  const dir = await board(t,blank,{layers:4,inner:{16:{net:'VCC',tracks:true}}}), file = get(dir,'板子.json');
  assert.deepEqual([file.层数,file.内层[15].网络,file.内层[16].网络],[4,'GND','VCC']);
  revise(dir,edit(blank,s=>s.replace('"value":"10k"','"value":"22k"')));
  const now = currentBoard(dir), out = path.join(dir,'交付.epro2');
  assert.deepEqual([get(dir,'板子.json').内层,now.design.board.layers],[file.内层,4]);
  assert.deepEqual(now.design.meta.layout.pours.map(p=>[p.net,p.layers]),[['GND',[1,15,2]],['VCC',[16]]]);
  assert.deepEqual(now.design.pcb.tracks.map(t=>t.layer),[16]);
  const r = exportEpro2({base:fs.readFileSync(path.join(dir,'original.epro2')),...now,out,initializeBlank:true,preserveSilk:true});
  assert.ok(r.ok,r.error);
  assert.deepEqual(importProject(out).design.board.inner,now.design.board.inner);
});

test('加件并整条重布：旧位置不动，新小件留空停在第 3 步，受影响的锁写进报告', async t=>{
  const dir = await board(t), rows = get(dir,'placement.json');
  setLock(dir,'SIGNAL',true); setLock(dir,'VCC',true);
  const {report,step,text} = revise(dir,edit(blank,s=>s+r9),{keepGrown:false});
  assert.deepEqual([report.器件.新增,report.没摆],[['R9'],['R9']]);
  assert.deepEqual(get(dir,'placement.json').filter(r=>r.ref!=='R9'),rows);
  assert.equal(step,report.待处理.length ? 1 : 3);
  assert.deepEqual(report.失效锁,['SIGNAL']);
  assert.match(text,/锁定已解除.*SIGNAL/);
  assert.deepEqual(get(dir,'route-plan.json').locks.map(l=>l.net),['VCC']);
  assert.deepEqual([...new Set(get(dir,ROUTES).tracks.map(x=>x.net))],['VCC']);
  assert.ok(!fs.existsSync(path.join(dir,'review')));
  // 之后又挪了旧件，沿用的线要再减。
  const next = get(dir,'placement.json');
  next.find(r=>r.ref==='J1').y += 50;
  fs.writeFileSync(path.join(dir,'placement.json'),JSON.stringify(next));
  assert.deepEqual(refreshRoutes(dir),['VCC']);
  assert.equal(get(dir,ROUTES).tracks.length,0);
});

test('默认只多接引脚的网络沿用旧铜和锁定，报告列为只补线；命令行布线前去掉不合适的网络', async t=>{
  const dir = await board(t), old = currentBoard(dir).design;
  setLock(dir,'SIGNAL',true);
  const {report,text} = revise(dir,edit(blank,s=>s+r9));
  assert.deepEqual([report.走线.重布,report.失效锁],[[],[]]);
  assert.deepEqual(report.走线.只补线.sort(),['GND','SIG'].filter(n=>copper(old,n==='SIG' ? 'SIGNAL' : n).length));
  assert.match(text,/只补线的网络.*SIG/);
  assert.equal(get(dir,ROUTES).tracks.length,old.pcb.tracks.length);
  const data = load(dir), rows = baseline(data);
  fs.writeFileSync(path.join(dir,'placement.json'),JSON.stringify(rows.map(r=>r.ref==='J1' ? {...r,y:r.y-50} : r)));
  const said = [], io = {stdout:s=>said.push(s),stderr:s=>said.push(s)};
  assert.equal(await main(['route','review','start','--place',dir,'--from',path.join(dir,ROUTES),'--no-png'],io),0,said.join('\n'));
  assert.match(said.join('\n'),/已去掉并重布：.*VCC/);
  assert.ok(!get(dir,ROUTES).tracks.some(x=>x.net==='VCC'));
});

test('删件、改连线：只去掉受影响的网络，其余逐条相同', async t=>{
  const dir = await board(t), old = currentBoard(dir).design;
  const {report,step} = revise(dir,edit(blank,s=>drop(s,'s_c1')));
  assert.deepEqual(report.器件.删除,['C1']);
  assert.deepEqual(report.走线.重布.map(x=>x.网络).sort(),['GND','VCC']);
  assert.deepEqual(copper({pcb:get(dir,ROUTES)},'SIGNAL'),copper(old,'SIGNAL'));
  assert.ok(step<=4 && !get(dir,'placement.json').some(r=>r.ref==='C1'));
  // 再改一次：R1.2 从 SIG 换到 VCC
  const again = revise(dir,edit(blank,s=>drop(s,'s_c1').replace('"key":"NET","value":"SIG"','"key":"NET","value":"VCC"')
    .replace(/"startX":350,"startY":-100,"endX":350/,'"startX":350,"startY":-150,"endX":350')));
  assert.equal(again.report.旧文件,'改图前-2');
  assert.ok(again.report.网络.some(n=>n.网络==='VCC' && n.加.includes('R1.2')));
  assert.ok(fs.existsSync(path.join(dir,'改图前-1')));
});

test('改位号跟着 Unique ID：对调两只电阻，位置、走线、选择都跟过去', async t=>{
  const dir = await board(t), rows = get(dir,'placement.json'), old = currentBoard(dir).design;
  const {report,step} = revise(dir,edit(blank,s=>s.replace('"value":"R1"','"value":"X"').replace('"value":"R2"','"value":"R1"').replace('"value":"X"','"value":"R2"')));
  assert.deepEqual(report.器件.改名.map(x=>x.旧+x.新).sort(),['R1R2','R2R1']);
  assert.deepEqual([report.网络,report.走线.重布],[[],[]]);
  assert.equal(step,4);
  const at = (list,ref) => { const {ref:_,...r} = list.find(r=>r.ref===ref); return r; };
  assert.deepEqual(at(get(dir,'placement.json'),'R2'),at(rows,'R1'));
  assert.equal(currentBoard(dir).design.pcb.tracks.length,old.pcb.tracks.length);
});

test('换封装：位置保留并标出，相连网络重布', async t=>{
  const dir = await board(t), rows = get(dir,'placement.json');
  const wide = s=>{ const fp = s.split('\n').slice(0,200).join('\n').match(/\{"type":"DOCHEAD","ticket":1\}\|\|\{"docType":"FOOTPRINT","uuid":"fp-r"[\s\S]*?(?=\{"type":"DOCHEAD")/)[0];
    return fp.replaceAll('fp-r','fp-x').replace('R0603','R0805').replaceAll('"centerX":35','"centerX":45')+s.replace(/("Designator","value":"R1"\}\|)/,'$1\n'+rec('ATTR','r1fp',{parentId:'s_r1',key:'Footprint',value:'fp-x'}).trimEnd()); };
  const {report} = revise(dir,edit(blank,wide));
  assert.deepEqual(report.器件.换封装,[{位号:'R1',旧:'R0603',新:'R0805',焊盘:'变了'}]);
  assert.deepEqual(get(dir,'placement.json'),rows);
  assert.deepEqual(report.走线.重布.map(x=>x.网络).sort(),['SIGNAL','VCC']);
});

test('出错时原样恢复：坏文件、缺 Unique ID、挪到一半失败', async t=>{
  const dir = await board(t), before = files(dir), good = edit(blank,s=>s.replace('"value":"10k"','"value":"22k"'));
  assert.throws(()=>revise(dir,Buffer.from('坏')),/epro2/);
  assert.throws(()=>revise(dir,edit(blank,s=>s.replace('"value":"gge0002"','"value":""'))),/R1.*Unique ID/);
  const rename = fs.renameSync;
  // 逐次让第 n 次改名失败，覆盖挪旧文件和放新文件两段。
  let hits = 0;
  for (const target of ['改图前-1'+path.sep+'review',path.join(dir,'original.epro2'),path.join(dir,'笔记.md')]) {
    const m = t.mock.method(fs,'renameSync',(a,b)=>{
      if (hits>=0 && String(b).endsWith(target) && !String(a).includes('改图前-')) { hits++; throw Object.assign(Error('占用'),{code:'EPERM',path:a}); }
      return rename(a,b);
    });
    assert.throws(()=>revise(dir,good),/占用/);
    m.mock.restore();
    assert.deepEqual(files(dir),before);
  }
  assert.equal(hits,3);
  // 客户端还开着 AI 选件用的临时工程：留在原处并说明，不拦住整件事
  fs.mkdirSync(path.join(dir,'wishboard-check-x'));
  // AI 写的交接和试摆，下一轮还要用
  for (const f of ['交接.md','试摆.json','摆放.png']) fs.writeFileSync(path.join(dir,f),f);
  const open = t.mock.method(fs,'renameSync',(a,b)=>{
    if (String(a).endsWith('wishboard-check-x')) throw Object.assign(Error('占用'),{code:'EBUSY',path:a});
    return rename(a,b);
  });
  const done = revise(dir,good);
  open.mock.restore();
  assert.equal(done.step,4);
  assert.match(done.text,/wishboard-check-x 正被别的程序打开，留在原处/);
  assert.match(fs.readFileSync(path.join(dir,'改图报告.md'),'utf8'),/wishboard-check-x/);
  assert.deepEqual([fs.existsSync(path.join(dir,'wishboard-check-x')),fs.existsSync(path.join(dir,'改图前-1/wishboard-check-x'))],[true,false]);
  assert.deepEqual([fs.existsSync(path.join(dir,'sch/v1.json')),fs.existsSync(path.join(dir,'改图前-1/sch'))],[true,false]);
  const has = f=>[fs.existsSync(path.join(dir,f)),fs.existsSync(path.join(dir,'改图前-1',f))];
  assert.deepEqual(['交接.md','试摆.json','摆放.png'].map(has),[[true,true],[true,true],[false,true]]);
});

test('已有 PCB 转成五步板：摆放、板框、孔和走线带过来，PCB 清空，丢失内容写进报告', t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'wish-revise-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bytes = buildFixture(), r = importProject(bytes);
  fs.writeFileSync(path.join(dir,'design.json'),JSON.stringify(r.design));
  fs.writeFileSync(path.join(dir,'geometry.json'),JSON.stringify(r.geometry));
  fs.writeFileSync(path.join(dir,'original.epro2'),bytes);
  fromPcb(dir,r);
  recordSource(dir,path.join(dir,'original.epro2'),bytes);
  const {report,text} = revise(dir,edit(bytes,s=>s.replace('"value":"10k"','"value":"22k"')));
  assert.equal(progress(dir).已有PCB,false);
  assert.deepEqual(report.丢失,['丝印文字 1 处','泪滴 1 处','手画的禁止区 1 处']);
  assert.match(text,/丝印文字/);
  const b = get(dir,'板子.json');
  assert.deepEqual([b.width,b.height,b.圆角,b.安装孔.length,b.安装孔[0].at],[1500,1000,100,1,[100,100]]);
  const rows = get(dir,'placement.json');
  for (const row of rows) assert.deepEqual([row.x,row.y,row.rot],r.design.pcb.place[row.ref]);
  assert.equal(rows.find(x=>x.ref==='R2').side,'bottom');
  assert.equal(get(dir,ROUTES).tracks.length,r.design.pcb.tracks.length);
  assert.ok(!openProject(path.join(dir,'original.epro2')).docs.find(d=>d.docType==='PCB').stats.byType.COMPONENT);
  const {design,geometry} = assemble(load(dir),rows), out = path.join(dir,'交付.epro2');
  Object.assign(design.pcb,{tracks:get(dir,ROUTES).tracks,vias:get(dir,ROUTES).vias});
  const done = exportEpro2({base:fs.readFileSync(path.join(dir,'original.epro2')),design,geometry,out,initializeBlank:true,preserveSilk:true});
  assert.ok(done.ok,done.error);
  const back = importProject(out);
  assert.ok(back.cmp.ok);
  assert.deepEqual(back.design.pcb.place.R2,r.design.pcb.place.R2);
});
