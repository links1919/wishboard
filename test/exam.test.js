import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { main } from '../src/cli/main.js';
import { pack, load, json, read } from '../src/exam/pack.js';
import { check, baseline, frame } from '../src/exam/placement.js';
import { attempt } from '../src/exam/run.js';
import { score } from '../src/exam/score.js';
import { planes } from '../src/exam/planes.js';
import { distances, wires } from '../src/exam/metrics.js';

function setup(t,mode='A') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wish-exam-'));
  t.after(() => fs.rmSync(root,{ recursive:true,force:true }));
  const dir = path.join(root,'exam'), src = buildFixture({blank:true});
  const files = pack(src,dir,mode), data = load(dir), rows = baseline(data);
  const file = path.join(dir,'placement.json');
  return { root,dir,src,files,data,rows,file };
}

test('pack 只收空板，生成可复现的七件套，不接受参照参数或已布板', async t => {
  const { root,dir,src,files,data,file } = setup(t);
  assert.deepEqual(files,['任务说明.md','器件.json','网络.json','板子.json','placement.json','wish.cmd','wish']);
  assert.equal(data.parts.length,4);
  assert.equal(data.board.安装孔.length,4);
  assert.ok(read(file).every(p => ['x','y','rot','side'].every(k => p[k] === null)));
  const other = path.join(root,'other');
  assert.throws(() => pack(buildFixture(),other),/空 PCB/);
  assert.throws(() => pack(src,other,'A','ref'));
  assert.equal(await main(['exam','pack','x','--out',other,'--ref','ref'],{ stderr:()=>{} }),2);
  assert.ok(!fs.existsSync(other));
  pack(src,other);
  for (const f of files) assert.deepEqual(fs.readFileSync(path.join(dir,f)),fs.readFileSync(path.join(other,f)));
});

test('check 累计缺失、重复、未摆、角度、面、板边、圆角、孔、重叠；直插占双面', t => {
  const { data,rows,file } = setup(t);
  const [c,j,r] = rows;
  assert.deepEqual(check(data,rows),[]);
  assert.match(check(data,read(file)).join(),/未摆/);
  const msg = check(data,[c,c,{...j,rot:45,side:'bottom',x:-1},{...r,x:150,y:150}]).join();
  for (const word of ['缺失','重复','重叠','角度','直插','出板','禁布区']) assert.ok(msg.includes(word),msg);
  const conflict = p => check(data,[c,j,{...r,side:'bottom',x:p.x,y:p.y},rows[3]]);
  assert.deepEqual(conflict(c),[]);
  assert.match(conflict(j).join(),/重叠/);
  const b = data.parts[0].占位框;
  assert.match(check(data,[{...c,x:20-b.x1,y:20-b.y1}]).join(),/离板边过近/);
  const back = frame(data,[{...c,side:'bottom'},...rows.slice(1)]).geometry.footprints[0];
  assert.equal(back.pads[0].layer,2);
  assert.equal(back.pads[0].at[0],-data.parts[0].焊盘[0].at[0]);
});

test('check 不用额度，非法 try 也记录，拒绝第九次', t => {
  const { dir,file,rows } = setup(t);
  for (let i=0;i<8;i++) assert.throws(() => attempt(dir,'try'),/未摆/);
  fs.writeFileSync(file,json(rows));
  assert.match(attempt(dir,'check'),/^合法/);
  assert.throws(() => attempt(dir,'try'),/最多 8 次/);
  const log = fs.readFileSync(path.join(dir,'记录.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.length,10); assert.match(log[8].SHA256,/^[a-f0-9]{64}$/);
  assert.ok(!fs.existsSync(path.join(dir,'预览.svg')));
});

test('B 原样检查短路、间距不足、断开、死头；同摆放另评自动布线', t => {
  const { dir,file,rows,root } = setup(t,'B');
  const f = path.join(dir,'routes.json');
  assert.deepEqual(read(f),{tracks:[],vias:[]});
  const raw = json({ tracks:['VCC','SIGNAL','SIGNAL'].map((net,i) => ({ net,width:10,layer:1,points:[[500,500+i*7],[600,500+i*7]] })),vias:[] });
  fs.writeFileSync(file,json(rows)); fs.writeFileSync(f,raw);
  const text = attempt(dir,'try');
  for (const s of ['短路','间距不足','断开','死头 VCC']) assert.ok(text.includes(s),text);
  const out = path.join(root,'score');
  score(file,{pack:dir,out});
  const cols = read(path.join(out,'评分.json'));
  assert.equal(cols.length,3); assert.equal(cols[1].stats.死头,6);
  assert.deepEqual(cols[0].stats,cols[2].stats);
  assert.equal(fs.readFileSync(f,'utf8'),raw);
});

test('A 试布与两轮评分结果、预览一致（时钟单独输出）', t => {
  const { root,dir,file,rows } = setup(t);
  fs.writeFileSync(file,json(rows));
  assert.match(attempt(dir,'try'),/布通/);
  const dirs = ['a','b'].map(k => path.join(root,k));
  for (const out of dirs) score(file,{pack:dir,out});
  for (const f of ['评分.json','对比.md','01.svg','01.txt']) assert.deepEqual(...dirs.map(d => fs.readFileSync(path.join(d,f))));
  assert.deepEqual(read(path.join(dirs[0],'评分.json'))[0].stats,read(path.join(dir,'记录.jsonl')).指标);
});

test('曼哈顿 MST、非地交叉和最近电源焊盘边距手算', () => {
  const pads = [[0,0,'A'],[10,10,'A'],[12,10,'A'],[0,10,'B'],[10,0,'B'],[0,5,'G'],[20,5,'G']]
    .map(([x,y,net],num) => ({ref:'U',num,net,at:[x,y]}));
  const isGround = n => n === 'G';
  assert.deepEqual(wires({pads,isGround,design:{}}),{ 非地飞线:42,地飞线:20,飞线交叉:1,背面器件:0 });
  const pin = x => ({ref:'U1',num:x,part:{kind:'ic'},net:'V',rect:{x1:x,y1:0,x2:x+2,y2:2}});
  const cap = { id:'C1',kind:'capacitor',pads:[pin(0),{net:'G'}] };
  const s = distances({pads:[pin(30),pin(10)],partList:[cap],isGround,powerUp:new Set(['V']),board:{}},[]);
  assert.equal(s.去耦.C1,'U1.10: 8'); assert.equal(s.去耦平均,8); assert.equal(s.去耦最大,8);
});

test('地铜估算：顶层被异网铜分开，地过孔只接左岛，底层完整；不足四格不计', () => {
  const design = { board:{width:100,height:60},pcb:{ rules:{clearance:1,edgeClearance:1},
    tracks:[{net:'A',layer:1,width:10,points:[[50,0],[50,60]]}],
    vias:[{net:'GND',at:[15,15],diameter:12,drill:6}] } };
  const ctx = { design,isGround:n => n === 'GND' };
  assert.deepEqual(planes(ctx),[
    {岛数:2,最大占比:0.5,死铜数:1,'死铜面积mil²':2400},
    {岛数:1,最大占比:1,死铜数:0,'死铜面积mil²':0}
  ]);
  design.board = {width:10,height:30};
  assert.equal(planes(ctx)[0].岛数,0);
});

import { Space } from '../src/route/space.js';
import { resolveParams } from '../src/route/params.js';
import { spawnSync } from 'node:child_process';

test('定制孔参数同步到安装孔焊盘、E14 禁布圆及路由几何', t => {
  const {root,src} = setup(t), dir = path.join(root,'custom');
  pack(src,dir,'A',{edge:2.6,drill:3,pad:4});
  const data = load(dir), ex = frame(data,baseline(data));
  assert.deepEqual(data.board.安装孔,ex.holes);
  assert.deepEqual(ex.holes[0].at,[102.362,102.362]);
  for (const h of ex.holes) {
    const pad = ex.geometry.footprints.find(f => f.ref === h.ref).pads[0];
    assert.equal(pad.hole,h.drill); assert.equal(pad.width,h.pad);
    assert.equal(ex.design.meta.layout.keepouts.find(k => k.ref === h.ref).circle.r,h.r);
    assert.ok(Math.abs(h.r*0.0254-3)<1e-6 && Math.abs(h.pad*0.0254-4)<1e-6);
  }
  assert.throws(() => pack(src,path.join(root,'bad'),'A',{ref:'x'}));
});

test('仅操作方向可出板，检查旋转、背面、铜边距，40 mil 非硬约束', t => {
  const {data:{board}} = setup(t);
  const box = {x1:-40,x2:10,y1:-10,y2:10};
  const part = {位号:'USB1',板边方向:'-X',本体框:box,占位框:box,焊盘:[{num:'1',at:[0,0],width:10,height:10,layer:1}]};
  const run = (x,y,rot,side='top') => check({board,parts:[part]},[{ref:'USB1',x,y,rot,side}]);
  assert.deepEqual(run(20,600,0),[]);
  assert.deepEqual(run(600,20,90),[]);
  assert.deepEqual(run(board.width-20,600,0,'bottom'),[]);
  assert.match(run(16,600,0).join(),/离板边过近/);
  part.板边方向 = '未知';
  assert.match(run(20,600,0).join(),/本体出板/);
  assert.deepEqual(run(41,600,0),[]);
});

test('本地启动器只转发 place check/try，拒绝额外参数', t => {
  const {dir,rows,file} = setup(t);
  fs.writeFileSync(file,json(rows));
  const win = process.platform === 'win32';
  const launcher = path.join(dir, win ? 'wish.cmd' : 'wish');
  const run = (extraEnv, ...args) => spawnSync(win ? 'cmd.exe' : 'sh', win ? ['/d', '/c', launcher, ...args] : [launcher, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...extraEnv }
  });
  for (const cmd of ['check','try']) {
    const proc = run({}, 'place', cmd);
    assert.equal(proc.status, 0, proc.stderr);
  }
  for (const args of [['place','score'],['route'],['place','try','--ref']]) assert.equal(run({}, ...args).status, 2);
  // 环境变量 NoDefaultCurrentDirectoryInExePath=1 禁用 cmd 在当前目录查找无路径命令，用完整路径调用不受影响
  const strictEnv = { NoDefaultCurrentDirectoryInExePath: '1' };
  const strictCheck = run(strictEnv, 'place', 'check');
  assert.equal(strictCheck.status, 0, strictCheck.stderr);
  assert.equal(run(strictEnv, 'place', 'score').status, 2);
});

test('04d：圆焊盘斜角处，过孔表放行的异网过孔应通过复核', () => {
  const design = {board:{width:400,height:400,layers:2},parts:[{id:'H1',ic:'HDR',pins:{1:'A'}}],
    pcb:{place:{H1:[200,200,0]},rules:{clearance:6},tracks:[],vias:[]}};
  const geometry = {footprints:[{ref:'H1',bbox:{x1:-35,y1:-35,x2:35,y2:35},
    pads:[{num:'1',at:[0,0],width:70,height:70,shape:'ELLIPSE',layer:12,hole:40}]}]};
  const s = new Space(design,geometry,resolveParams()), at = [240,240];
  assert.equal(s.via.fixed[s.grid.cellAt(at)],0);
  assert.ok(Math.hypot(40,40)-35-12 > 6);
  assert.deepEqual(s.checkVia('B',at),[]);
});
