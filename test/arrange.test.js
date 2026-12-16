import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { pack, load, json, read } from '../src/exam/pack.js';
import { baseline, check } from '../src/exam/placement.js';
import { attempt } from '../src/exam/run.js';
import { resolveGroups } from '../src/placement/choices.js';
import { arrange } from '../src/placement/arrange.js';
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

test('晶振在时钟脚旁，负载在外侧，留足 20 mil 禁布扩边', () => {
  const d = dataOf(part('U1',[['a',-20,85],['b',20,85]],200,200),two('X1','a','b'),two('C1','a','Z'),two('C2','b','Z'));
  const {rows} = arrange(d,[at('U1',500,400)],resolveGroups(d));
  assert.deepEqual(check(d,rows),[]);
  const x = pick(rows,'X1');
  assert.equal(x.x,500);
  assert.equal(x.y,535);
  for (const ref of ['C1','C2']) assert.ok(pick(rows,ref).y > x.y);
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
  assert.equal(read(file('原理图位置.json')).C1.x,500);
  const win = process.platform === 'win32';
  const run = args => spawnSync(win ? 'cmd.exe' : 'sh',win ? ['/d','/c','wish.cmd','place',...args] : ['./wish','place',...args],{cwd:dir,windowsHide:true});
  assert.notEqual(run(['group','--place','..']).status,0);
  assert.notEqual(run(['group','--choose','../a/placement.json']).status,0);
  assert.equal(run(['group']).status,0);
  fs.writeFileSync(file('pick.json'),json({C1:'独立'}));
  assert.equal(run(['group','--choose','pick.json']).status,0);
  assert.equal(read(file('分组.json')).选择.C1,'独立');
  attempt(dir,'group',null,null,{reset:true});
  assert.equal(read(file('分组.json')).选择,undefined);
  fs.writeFileSync(file('placement.json'),json(baseline(load(dir))));
  assert.equal(run(['arrange','--only','J1','--redo']).status,0);
  const log = fs.readFileSync(file('记录.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(e => e.命令),[...Array(5).fill('group'),'arrange']);
  assert.equal(log.at(-1).摆放编号,'001');
});
