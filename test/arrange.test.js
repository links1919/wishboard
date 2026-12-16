import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { pack, load, json, read } from '../src/exam/pack.js';
import { baseline, check, frame } from '../src/exam/placement.js';
import { attempt } from '../src/exam/run.js';
import { resolveGroups } from '../src/placement/choices.js';
import { layoutChecks } from '../src/placement/checks.js';
import { buildContext } from '../src/lint/context.js';
import { spacingPairs } from '../src/lint/dfm.js';
import { arrange, moveGroup } from '../src/placement/arrange.js';
import { placePoint } from '../src/geom/index.js';

function part(位号, nets, w = 60, h = 30, 值 = '') {
  const box = { x1:-w/2, y1:-h/2, x2:w/2, y2:h/2 };
  return { 位号, 名称:位号, 值, 占位框:box, 本体框:box, 焊盘:nets.map(([net,x,y],i) =>
    ({ num:String(i+1), at:[x,y], net, width:10, height:10, layer:1 })) };
}
const two = (id,a,b,value) => part(id,[[a,-20,0],[b,20,0]],60,30,value);
const dataOf = (...parts) => ({ parts, board:{ width:1200, height:800, 圆角:0, 安装孔:[], 规则:{ clearance:6,edgeClearance:10 } },
  nets:[{ 网络:'P', 类型:'电源', 引脚:[] },{ 网络:'Z', 类型:'地', 引脚:[] }] });
const at = (ref,x,y,side='top') => ({ ref,x,y,side,rot:0 });
const pick = (rows,id) => rows.find(r => r.ref === id);
const pos = (r,pad) => placePoint([r.x,r.y,r.rot],[pad,0]);
const dist = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);

test('整组选择、冲突、候选范围、已确定改判与多轮合并', () => {
  const d = dataOf(two('U1','a','b'),two('U2','a','P'),two('U3','c','d'),two('R1','a','k'),two('D1','k','Z'),two('R2','b','P'));
  assert.throws(() => resolveGroups(d,{}, {},{ D1:'U3' }),/可选：U1、U2、独立/);
  assert.throws(() => resolveGroups(d,{}, {},{ D1:'U2',R1:'独立' }),/矛盾/);
  assert.throws(() => resolveGroups(d,{}, {},{ R2:'U3' }),/可选/);
  const a = resolveGroups(d,{}, {},{ R1:'U2' });
  const b = resolveGroups(d,{},a.选择,{ R2:'U2' });
  const members = b.分组.find(g => g.主件 === 'U2').小组.flatMap(u => u.成员);
  assert.equal(members.length,3);
  assert.ok(members.every(m => m.来源 && m.状态 === '确定'));
  assert.equal(members.find(m => m.位号 === 'R2').改判,true);
  assert.deepEqual(resolveGroups(d,{},b.选择,{ D1:'独立' }).独立小组[0].成员,['D1','R1']);
});

test('去耦电源脚朝内，小电容更近；主件和其他组原样，重复运行与重摆确定', () => {
  const d = dataOf(part('U1',[['P',85,0],['Z',-85,0]],200,180),two('C1','P','Z','10uF'),two('C2','P','Z','100nF'),
    two('U2','a','b'),two('R1','a','Z'));
  const input = [{ ...at('U1',350,400), note:1 },at('U2',900,400),at('R1',800,100),at('C1',1100,100)];
  const g = resolveGroups(d), opts = { only:'U1',redo:true };
  const { rows } = arrange(d,input,g,opts);
  assert.deepEqual(check(d,rows),[]);
  assert.deepEqual(rows.slice(0,3),input.slice(0,3));
  assert.equal(json(rows),json(arrange(d,input,g,opts).rows));
  assert.equal(json(rows),json(arrange(d,rows,g).rows));
  const c = pick(rows,'C2'), pin = [435,400];
  assert.equal(c.side,'top');
  assert.ok(dist(pos(c,-20),pin) < dist(pos(c,20),pin));
  assert.ok(dist(pos(c,-20),pin) < dist(pos(pick(rows,'C1'),-20),pin));
  assert.ok(rows.every(r => !(r.x%5 || r.y%5)));
});

test('晶振在时钟脚旁，负载在朝芯片的一侧，留足 20 mil 禁布扩边', () => {
  const d = dataOf(part('U1',[['a',-20,85],['b',20,85]],200,200),two('X1','a','b'),two('C1','a','Z'),two('C2','b','Z'));
  const {rows} = arrange(d,[at('U1',500,400)],resolveGroups(d));
  assert.deepEqual(check(d,rows),[]);
  const x = pick(rows,'X1');
  assert.equal(x.x,500);
  const left = pick(rows,'C1'), right = pick(rows,'C2');
  assert.ok(x.y%5===0 && x.y>left.y && left.y>500);
  assert.equal(left.y,right.y);
  assert.equal(left.x+right.x,2*x.x);
  const clock = () => layoutChecks(frame(d,rows)).results.find(r => r.id === 'WL-SIG-002');
  for (const ref of ['C1','C2']) {
    const c = pick(rows,ref), leg = pos(x,ref === 'C1' ? -20 : 20);
    assert.ok(c.y < x.y);
    const signal = c.side === 'bottom' ? 20 : -20;
    assert.ok(dist(pos(c,signal),leg) < dist(pos(c,-signal),leg));
  }
  assert.equal(clock().status,'pass');
  pick(rows,'C1').y = x.y + 100;
  assert.equal(clock().status,'fail');
  assert.match(clock().evidence[0],/负载电容 C1.*>.*10 mil/);
  assert.doesNotMatch(clock().evidence.join(),/走线|过孔|C2/);
});

function clockBoard(blocked) {
  const pins = [['a',-15,190],['b',15,190],['left',-190,0],['right',190,0],['base',0,-190]];
  if (blocked) pins.push(['c',-50,190],['d',50,190]);
  const u = part('U1',pins,400,400), x = part('X1',[['a',-96,0],['b',96,0]],600,250);
  for (const pad of x.焊盘) pad.layer = 12;
  const d = dataOf(u,x,two('C1','a','Z'),two('C2','b','Z'));
  d.board.height = 1100;
  return d;
}

for (const blocked of [false,true]) test(`QFP 与直插晶振：${blocked ? '多出的悬空引脚不留通道' : '两脚均衡，负载在朝芯片的一侧'}`, () => {
  const d = clockBoard(blocked), input = [at('U1',600,250)], g = resolveGroups(d);
  const result = arrange(d,input,g), x = pick(result.rows,'X1');
  assert.equal(json(result),json(arrange(d,input,g)));
  assert.deepEqual(check(d,result.rows),[]);
  assert.deepEqual(result.details.results[0].chosen.channels,[]);
  assert.equal(x.side,'top');
  assert.ok(dist([x.x,x.y],[585,440]) <= 300);
  assert.ok(Math.abs(dist(pos(x,-96),[585,440])-dist(pos(x,96),[615,440])) < 5);
  for (const ref of ['C1','C2']) assert.ok(pick(result.rows,ref).y < x.y);
});

test('晶振 400 mil 内无槽位时不超距硬放', () => {
  const x = part('X1',[['a',-96,0],['b',96,0]],400,160);
  for (const pad of x.焊盘) pad.layer = 12;
  const d = dataOf(part('U1',[['a',-15,0],['b',15,0]],660,660),x);
  // 只有左右有空间，中心到最近时钟脚为 330 + 20 + 80 - 15。
  const result = arrange(d,[at('U1',600,400)],resolveGroups(d));
  assert.equal(pick(result.rows,'X1').x,null);
  assert.match(result.summary,/X1：.*400 mil.*无合法/);
});

test('同面放不下才翻面，两面都被挡时报告原因；直插不翻面', () => {
  const d = dataOf(part('U1',[['a',0,0]],760,760),two('R1','a','Z'));
  const input = [at('U1',600,400)];
  const r = arrange(d,input,resolveGroups(d));
  assert.equal(pick(r.rows,'R1').side,'bottom');
  assert.deepEqual(check(d,r.rows),[]);
  d.parts.push(part('U2',[['b',0,0]],760,760));
  const both = arrange(d,[...input,at('U2',600,400,'bottom')],resolveGroups(d));
  assert.match(both.summary,/R1.*两面.*无合法位置/);
  d.parts.pop(); d.parts[1].焊盘[0].layer = 12;
  assert.match(arrange(d,input,resolveGroups(d)).summary,/正面.*无合法位置/);
});

test('独立链必须有起点，待定不摆；局部主件在前，私网件跟随', () => {
  const d = dataOf(two('U1','a','b'),two('U2','b','d'),two('R1','b','Z'),two('R2','P','k'),two('D1','k','Z'),
    part('Q1',[['a',-20,0],['c',20,0],['Z',0,0]]),two('R3','c','P'));
  const input = [at('U1',300,250),at('U2',800,250)], g = resolveGroups(d);
  const a = arrange(d,input,g);
  assert.match(a.summary,/R1：待定/);
  assert.match(a.summary,/独立小组须先摆/);
  assert.ok(dist([pick(a.rows,'Q1').x,pick(a.rows,'Q1').y],[300,250]) < 100);
  assert.ok(Number.isFinite(pick(a.rows,'R3').x));
  const b = arrange(d,[...input,at('R2',800,600)],resolveGroups(d,{}, {},{ R1:'U1' }));
  assert.deepEqual(check(d,b.rows),[]);
  assert.ok(dist([pick(b.rows,'D1').x,pick(b.rows,'D1').y],[800,600]) < 100);
});

test('考场默认逐字节相同；分组版白名单、位置、选择重置、日志与快照', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wish-groups-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const [a,b,dir] = ['a','b','c'].map(name => path.join(root,name));
  const src = buildFixture({blank:true});
  pack(src,a,'C'); pack(src,b,'C',{},false); pack(src,dir,'C',{},true);
  assert.deepEqual(fs.readdirSync(a),fs.readdirSync(b));
  for (const f of fs.readdirSync(a)) assert.deepEqual(fs.readFileSync(path.join(a,f)),fs.readFileSync(path.join(b,f)));
  const file = f => path.join(dir,f);
  for (const f of ['wish','wish.cmd','任务说明.md']) {
    assert.doesNotMatch(fs.readFileSync(path.join(a,f),'utf8'),/\bgroup\b/);
    assert.match(fs.readFileSync(file(f),'utf8'),/\bgroup\b[\s\S]*arrange/);
  }
  assert.match(fs.readFileSync(file('任务说明.md'),'utf8'),/--side top.*--side bottom/);
  assert.equal(read(file('原理图位置.json')).C1.x,500);
  const win = process.platform === 'win32';
  const run = args => spawnSync(win ? 'cmd.exe' : 'sh',win ? ['/d','/c','.\\wish.cmd','place',...args] : ['./wish','place',...args],{cwd:dir,windowsHide:true});
  assert.notEqual(run(['group','--place','..']).status,0);
  assert.notEqual(run(['group','--choose','../a/placement.json']).status,0);
  assert.equal(run(['group']).status,0);
  fs.writeFileSync(file('pick.json'),json({C1:'独立'}));
  assert.equal(run(['group','--choose','pick.json']).status,0);
  assert.equal(read(file('分组.json')).选择.C1,'独立');
  attempt(dir,'group',null,null,{reset:true});
  assert.equal(read(file('分组.json')).选择,undefined);
  fs.writeFileSync(file('placement.json'),json(baseline(load(dir))));
  assert.equal(run(['arrange','--only','J1','--redo','--side','top']).status,0);
  const log = fs.readFileSync(file('记录.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(e => e.命令),[...Array(5).fill('group'),'arrange']);
  assert.equal(log.at(-1).整理.指定面,'top');
  assert.equal(log.at(-1).摆放编号,'001');
});

test('看板文件重排：只改输出，可原地覆盖，检查不编号、不记日志', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wish-file-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root,'考场'), file = f => path.join(dir,f);
  pack(buildFixture({blank:true}),dir,'C',{},true);
  const data = load(dir), rows = baseline(data);
  fs.writeFileSync(file('placement.json'),json(rows));
  attempt(dir,'group'); attempt(dir,'check');
  const snapshot = () => fs.readdirSync(dir,{ recursive:true }).filter(f => fs.statSync(file(f)).isFile())
    .map(f => [f,fs.readFileSync(file(f))]);
  const before = snapshot(), src = path.join(root,'起 点.json'), out = path.join(root,'新摆放.json');
  const run = (...args) => spawnSync(process.execPath,['bin/wish.js','place','arrange','--place',dir,...args],{ encoding:'utf8',windowsHide:true });
  const input = rows.map(r => r.ref === 'J1' ? { ...r, y:1000 } : r);
  fs.writeFileSync(src,json(input));
  for (const flag of ['--file','--out']) assert.match(run(flag,src).stderr,/--file 和 --out 必须一起用/);
  for (const target of ['placement.json','记录.jsonl','摆放历史/001.json','摆放历史/002.json']) {
    assert.notEqual(run('--file',src,'--out',file(target)).status,0);
  }
  fs.writeFileSync(out,'旧稿');
  const result = run('--file',src,'--out',out,'--only','J1','--redo','--side','bottom');
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.match(result.stdout,/检查合法/);
  assert.doesNotMatch(result.stdout,/编号|还剩/);
  assert.deepEqual(read(src),input);
  assert.deepEqual(read(out),arrange(data,input,read(file('分组.json')),{ only:'J1',redo:true,side:'bottom' }).rows);
  assert.equal(pick(read(out),'C1').side,'bottom');
  assert.equal(read(out+'.details.json').results[0].main,'J1');
  const moved = spawnSync(process.execPath,['bin/wish.js','place','move-group','--place',dir,'--file',out,'--out',out,'--group','J1','--by','0,5'],{encoding:'utf8',windowsHide:true});
  assert.equal(moved.status,0,moved.stderr+moved.stdout);
  assert.equal(pick(read(out),'J1').y,1005);
  fs.writeFileSync(out,json(rows.filter(r => r.ref !== 'J1')));
  const invalid = run('--file',out,'--out',out);
  assert.equal(invalid.status,1);
  assert.match(invalid.stdout,/检查不合法[\s\S]*J1 未摆/);
  assert.equal(pick(read(out),'J1').x,null);
  assert.deepEqual(snapshot(),before);
  const win = process.platform === 'win32';
  const denied = spawnSync(win ? 'cmd.exe' : 'sh',[...(win ? ['/d','/c','.\\wish.cmd'] : ['./wish']),'place','arrange','--file','x','--out','y'],{cwd:dir,windowsHide:true,encoding:'utf8'});
  assert.match(denied.stderr,/未知参数：--file/);
});

test('只给组外网络让路，区分两面与通孔；悬空脚不占通道', () => {
  const root = part('U1',[['a',85,0],['b',85,10],['nc',85,-10]],200,200);
  const d = dataOf(root,two('R1','a','Z'),two('U2','b','x')), g = resolveGroups(d);
  const run = (side,out=true) => arrange(d,[at('U1',300,400),...(out?[at('U2',850,410)]:[])],g,{only:'U1',side});
  const original = run('top',false), front = run('top');
  assert.deepEqual(original.details.results[0].chosen.channels,[]);
  assert.equal(pick(original.rows,'R1').y,400);
  assert.deepEqual(front.details.results[0].chosen.channels.map(c => c.pin),['U1.2']);
  assert.deepEqual(front.details.results[0].chosen.blocked,[]);
  assert.notEqual(pick(front.rows,'R1').y,400);
  assert.equal(pick(run('bottom').rows,'R1').y,400);
  root.焊盘[1].layer = 12;
  assert.notEqual(pick(run('bottom').rows,'R1').y,400);
});

test('--side 要指定主件，已摆的贴片整组换面，直插不能翻到背面', () => {
  const d = dataOf(two('U1','a','b'),two('R1','a','Z'),two('R2','b','Z'),two('U2','c','d'),two('R3','c','Z'));
  const input = [at('U1',300,350),at('R1',105,75),at('U2',900,400),at('R3',980,400)], g = resolveGroups(d);
  const run = (opts,rows=input) => arrange(d,rows,g,opts).rows;
  assert.throws(() => run({side:'bottom'}),/--only/);
  assert.throws(() => run({only:'U1',side:'left'}),/top.*bottom/);
  const back = run({only:'U1',side:'bottom'});
  const front = run({only:'U1',side:'top'},back);
  for (const rows of [back,front]) {
    assert.deepEqual(check(d,rows),[]);
    for (const id of ['R1','R2']) assert.equal(pick(rows,id).side,rows === back ? 'bottom' : 'top');
    for (const id of ['U1','U2','R3']) assert.deepEqual(pick(rows,id),pick(input,id));
  }
  d.parts[2].焊盘[0].layer = 12;
  assert.throws(() => run({only:'U1',side:'bottom'}),/R2.*直插/);
  assert.equal(pick(run({only:'U1',side:'top'}),'R2').side,'top');
});

test('--redo 及强制换面放不下时保留原位，先摆的件不得占用退路', () => {
  const d = dataOf(part('U1',[['a',-365,0],['b',0,0]],760,760),two('R1','a','Z'),two('R2','b','Z'),part('U2',[['c',0,0]],760,760));
  const input = [at('U1',600,400),at('U2',600,400,'bottom'),{ ...at('R2',190,400), note:'手摆' }];
  for (const opts of [{redo:true},{only:'U1',side:'bottom'}]) {
    const result = arrange(d,input,resolveGroups(d),opts);
    assert.deepEqual(pick(result.rows,'R2'),input[2]);
    assert.match(result.summary,/R2.*保留原位/);
    assert.deepEqual(check(d,result.rows),[]);
  }
});

// 右侧仅剩 140 mil，U1.2 和 U1.3 都没有组外端点。
function tightBoard() {
  const u = part('U1',[['a',75,0],['b',80,-55],['c',80,55]],180,220);
  u.焊盘[0].layer = 12;
  u.焊盘[1].height = u.焊盘[2].height = 90;
  const d = dataOf(u,two('R1','a','Z')), input = [at('U1',90,110)];
  d.board.width = 320; d.board.height = 220;
  return {u,d,input};
}

test('未用引脚不迫使成员翻面，保留原摆放并附布局检查', () => {
  const {d,input} = tightBoard();
  const res = arrange(d,input,resolveGroups(d));
  assert.deepEqual(res.rows[0],input[0]);
  assert.equal(pick(res.rows,'R1').side,'top');
  assert.deepEqual(res.details.results[0].chosen.channels,[]);
  assert.equal(res.details.layout.totals,layoutChecks(frame(d,res.rows),[{main:'U1',refs:['U1','R1']}]).totals);
  assert.deepEqual(check(d,res.rows),[]);
});

test('窄板没有让位空间，仍合法放下并报告实际被挡的通道', () => {
  const u = part('U1',[['a',40,0],['b',40,8]],100,60);
  u.焊盘[1].layer = 12;
  const d = dataOf(u,two('R1','a','Z'),two('U2','b','c'));
  d.board.width=500; d.board.height=80;
  const res = arrange(d,[at('U1',100,40),at('U2',450,48)],resolveGroups(d),{only:'U1',side:'top'});
  assert.deepEqual(check(d,res.rows),[]);
  const ctx = buildContext(frame(d,res.rows));
  assert.deepEqual(spacingPairs(ctx.partList.filter(p => p.kind !== 'mountingHole')), []);
  assert.equal(res.details.results[0].chosen.blockedCount,1);
  assert.match(res.summary,/R1 压住 U1\.2（b）/);
});

test('间距是硬条件：通道可放宽，直插件的背面也不能挤；原有冲突另列', () => {
  const { d,input } = tightBoard();
  d.board.width = 225; // 剩 45 mil，最窄的方向也需要 30 + 20。
  const crowded = arrange(d,input,resolveGroups(d));
  assert.match(crowded.summary, /没放 1 件/);
  assert.match(crowded.summary, /R1.*间距/);
  assert.equal(pick(crowded.rows,'R1').x,null);
  const board = dataOf(two('U1','a','P'),two('U2','b','P'),two('R1','a','Z'));
  const rows = [at('U1',300,300),at('U2',365,300)];
  const result = arrange(board,rows,resolveGroups(board));
  assert.match(result.summary, /主件之间：间距不足 1 对：U1–U2/);
  const r = layoutChecks(frame(board,result.rows)).results.find(r => r.id === 'WL-DFM-001');
  assert.equal(r.status,'fail');
  assert.doesNotMatch(r.evidence.join(), /R1/);
});

test('晶振净空跨面硬避让；已有主件冲突另列，放不下说明原因', () => {
  const d = dataOf(two('U1','a','P'),two('X1','b','c'),two('R1','a','Z'));
  const input = [at('U1',160,160),at('X1',250,160)];
  const groups = resolveGroups(d);
  const res = arrange(d,input,groups,{only:'U1',side:'bottom'});
  const r = pick(res.rows,'R1');
  assert.equal(r.side,'bottom');
  assert.match(res.summary,/主件之间：晶振净空 X1–U1/);
  const sig = layoutChecks(frame(d,res.rows)).results.find(r => r.id === 'WL-SIG-002');
  assert.doesNotMatch(sig.evidence.join(),/R1/);
  d.board.width = 430;
  d.board.height = 320;
  const blocked = arrange(d,input,groups);
  assert.equal(pick(blocked.rows,'R1').x,null);
  assert.match(blocked.summary,/R1：.*晶振净空 WL-SIG-002/);
});

test('晶振第一轮优先净空干净的候选，无干净解仍可放并列出冲突', () => {
  const d = dataOf(part('U1',[['a',-20,85],['b',20,85]],200,200),two('X1','a','b'),two('U2','p','q'));
  const input = [at('U1',500,400),at('U2',710,535)];
  const g = resolveGroups(d);
  const res = arrange(d,input,g);
  assert.ok(pick(res.rows,'X1').x != null);
  assert.match(res.summary,/由晶振位置引起的 无冲突/);
  assert.doesNotMatch(res.summary,/其他器件 U2/);
  input[0] = at('U1',200,110);
  input[1] = at('U2',200,240);
  d.board.width = 400;
  d.board.height = 450;
  const tight = arrange(d,input,g);
  assert.ok(pick(tight.rows,'X1').x != null);
  assert.match(tight.summary,/由晶振位置引起的 X1–U2/);
});

test('考场的安装孔块不遮住确定分组，也不能单独算作功能块', () => {
  const d = dataOf(two('U1','a','P'),two('U2','b','P'),two('R1','a','Z'),two('R2','b','Z'));
  const ex = frame(d,[at('U1',300,300),{...at('U2',800,300),rot:180},at('R1',300,500),{...at('R2',800,500),rot:90}]);
  const status = groups => layoutChecks(ex,groups).results.filter(r => ['WL-DFM-002','WL-DFM-003'].includes(r.id)).map(r => r.status);
  assert.deepEqual(status(),['unknown','unknown']);
  assert.deepEqual(status([{main:'U1',refs:['U1','U2','R1','R2']}]),['fail','fail']);
});

test('QFP：每脚先一颗、容量从内到外、同排对齐且同向，目标覆盖生效', () => {
  const u = part('U1',[['P',90,-55],['P',90,55],['Z',-90,0],['a',0,90]],200,200);
  const d = dataOf(u,...['100nF','100nF','10uF','10uF'].map((v,i) => two(`C${i+1}`,'P','Z',v)));
  const input = [at('U1',400,400)], g = resolveGroups(d);
  const a = arrange(d,input,g), {chosen,candidates} = a.details.results[0];
  assert.equal(json(a),json(arrange(d,input,g)));
  assert.ok(candidates.length<=8 && !chosen.trial.fallback && chosen.trial.lines.every(l => l.ok));
  assert.deepEqual(check(d,a.rows),[]);
  for (const n of [1,2]) {
    const row = chosen.items.filter(r => r.row===n).sort((a,b) => a.y-b.y);
    assert.deepEqual(row.map(r => r.target),['U1.1','U1.2']);
    assert.equal(row[0].x,row[1].x);
    assert.equal(row[0].rot,row[1].rot);
    for (const r of row) {
      assert.equal(+r.ref.slice(1)<=2,n===1);
      const pin = [490,r.target==='U1.1'?345:455];
      assert.ok(dist(pos(r,-20),pin)<dist(pos(r,20),pin));
    }
  }
  const target = chosen.items.find(r => r.ref==='C1').target==='U1.1'?'U1.2':'U1.1';
  const b = arrange(d,input,g,{targets:{C1:target}});
  assert.equal(b.details.results[0].chosen.items.find(r => r.ref==='C1').target,target);
  assert.throws(() => arrange(d,input,g,{targets:{C1:'U1.4'}}),/同网/);
});

test('手摆共用四项检查：朝向、容量顺序、引线交叉、通道', () => {
  const u = part('U1',[['P',90,-70],['a',90,0],['b',90,60],['d',90,120]],200,280);
  const d = dataOf(u,two('C1','P','Z','100nF'),two('C2','P','Z','1uF'),two('R1','a','Z'),two('R2','b','Z'),two('U2','d','x'));
  const rows = [at('U1',350,400),at('C1',520,330),at('C2',620,330),at('R1',570,400),at('R2',570,460),at('U2',900,520)];
  const statuses = () => layoutChecks(frame(d,rows),[{main:'U1',refs:rows.slice(0,-1).map(r => r.ref)}]).results
    .filter(r => /PART-0(08|09|10|11)$/.test(r.id)).map(r => r.status);
  assert.deepEqual(statuses(),Array(4).fill('pass'));
  rows[1].rot=180; rows[1].x=730; rows[3].y=520; rows[4].y=400;
  assert.deepEqual(statuses(),Array(4).fill('fail'));
});

test('组试布超时切换几何检查；不同面无法直连的两根线分别报出', () => {
  const d = dataOf(two('U1','a','b'),two('R1','a','Z'),two('R2','b','Z'));
  const res = arrange(d,[at('U1',500,400)],resolveGroups(d),{only:'U1',side:'bottom',timeout:1});
  assert.equal(res.details.fallback,1);
  assert.ok(res.details.results[0].candidates.every(c => c.trial.fallback));
  assert.match(res.summary,/R1\.1 → U1\.1（a）：没布通/);
  assert.match(res.summary,/R2\.1 → U1\.2（b）：没布通/);
  assert.ok(res.summary.split('\n').length<=29);
});

test('整组：按主件旋转后平移，待定不跟随，越界会报错', () => {
  const d = dataOf(two('U1','a','b'),two('U2','b','c'),two('R1','a','Z'),two('R2','b','Z'));
  const input = [at('U1',300,400),at('U2',900,200),at('R1',200,400),at('R2',600,600)], g = resolveGroups(d);
  const run = opts => moveGroup(d,input,g,{group:'U1',...opts});
  const a = run({by:'50,-100',rotate:90});
  assert.deepEqual(a.rows,[at('U1',350,300),input[1],at('R1',350,200),input[3]].map((r,i) => i%2?r:{...r,rot:90}));
  assert.deepEqual(a.rows,run({to:'350,300',rotate:90}).rows);
  assert.deepEqual(check(d,a.rows),[]);
  assert.ok(run({by:'-300,0'}).details.results[0].chosen.errors.length);
  assert.throws(() => run({by:'1,1',to:'0,0'}),/二选一/);
  assert.throws(() => run({by:'1,1',rotate:45}),/90/);
});

test('串联电阻的外端朝组外负载，直出通道从外端起算', () => {
  const d = dataOf(part('U1',[['a',90,0]],200,200),two('R1','a','b'),two('U2','b','Z'));
  const groups = resolveGroups(d,{}, {},{R1:'U1'});
  const input = [at('U1',400,300),at('U2',560,700)];
  const {details,rows} = arrange(d,input,groups,{only:'U1'});
  const r = pick(rows,'R1'), {channels,blocked} = details.results[0].chosen;
  assert.ok(pos(r,20)[1]>pos(r,-20)[1]);
  assert.deepEqual(channels.map(c => [c.pin,c.from,c.net]),[['U1.1','R1.2','b']]);
  assert.deepEqual(blocked,[]);
});
