import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { group } from '../src/placement/group.js';
import { readInput } from '../tools/eval-groups.js';
import { placementAnswers, evaluate, blockAnswers } from '../tools/group-score.js';

const part = (id, ...nets) => ({ id, pins: Object.fromEntries(nets.map((n, i) => [i + 1, n])) });
const powers = { P: 'up', Q: 'up', Z: 'down' };
const run = (...parts) => group({ parts, powers });
const sets = (g, id) => g.分组.find(p => p.主件 === id).小组;
const member = (g, id) => sets(g, id)[0].成员[0];

test('一个信号主件：上拉只跟信号，不跟同电源的开关；空脚不猜', () => {
  const g = run(part('U1', 'reset'), part('SW1', 'P'), part('R1', 'reset', 'P'), part('C1', 'NC', 'Z'));
  assert.deepEqual(g.主件, ['SW1', 'U1']);
  assert.equal(member(g, 'U1').状态, '确定');
  assert.match(member(g, 'U1').理由, /reset.*只连 U1/);
  assert.match(g.没分组[0].理由, /C1.*无可归属/);
});

test('晶振与两个负载电容作为同一小组', () => {
  const g = run(part('U1', 'a', 'b'), part('X1', 'a', 'b'), part('C1', 'a', 'Z'), part('C2', 'b', 'Z'));
  const [set] = sets(g, 'U1');
  assert.equal(set.核心, 'X1');
  assert.deepEqual(set.成员.map(p => p.位号), ['C1', 'C2', 'X1']);
  assert.ok(set.成员.every(p => p.状态 === '确定' && p.理由.includes('晶振')));
});

test('串联链跟芯片脚；改成电源到地则独立，悬空不算独立', () => {
  const led = n => run(part('U1', 'P', 'io'), part('LED2', 'k', 'Z'), part('R5', n, 'k'));
  const [set] = sets(led('io'), 'U1');
  assert.deepEqual(set.成员.map(p => p.位号), ['LED2', 'R5']);
  assert.ok(set.成员.every(p => p.状态 === '确定' && /串联链.*io.*U1/.test(p.理由)));
  const [pair] = led('P').独立小组;
  assert.deepEqual(pair.成员, ['LED2', 'R5']);
  assert.match(pair.理由, /串联.*独立/);
  assert.equal(led('NC').没分组.length, 2);
});

test('各自供电时两个去耦都确定，共用时按脚数排序且保留全部候选', () => {
  const caps = [part('C1', 'P', 'Z'), part('C2', 'Q', 'Z')];
  const g = run(part('U1', 'P'), part('U2', 'Q'), ...caps);
  for (const i of [1, 2]) {
    const m = member(g, 'U' + i);
    assert.equal(m.位号, 'C' + i);
    assert.equal(m.状态, '确定');
    assert.match(m.理由, /去耦.*接地.*只连/);
  }
  const m = member(run(part('U1', 'P'), part('U2', 'P', 'P'), caps[0]), 'U2');
  assert.equal(m.状态, '待定');
  assert.deepEqual(m.候选, ['U2', 'U1']);
  assert.match(m.排序依据, /脚数降序/);
});

test('跨两个主件：符号距离只重排不升确定，跨页不可比较；不读 PCB、功能块、布局声明', () => {
  const parts = [part('U1', 'a'), part('J1', 'b'), part('R1', 'a', 'b')];
  const g = group({ parts });
  assert.deepEqual(member(g, 'J1').候选, ['J1', 'U1']);
  const positions = { R1: { page: 0, x: 0, y: 0 }, U1: { page: 0, x: 50, y: 0 }, J1: { page: 1, x: 1, y: 0 } };
  const m = member(group({ parts }, { positions }), 'U1');
  assert.equal(m.状态, '待定');
  assert.deepEqual(m.候选, ['U1', 'J1']);
  assert.match(m.理由, /多个主件/);
  assert.match(m.排序依据, /同页.*U1\(50\.0.*J1\(—/);
  const design = { parts, pcb: { place: { R1: [1, 2], U1: [1, 2] } }, blocks: [{ parts: ['R1', 'U1'] }],
    meta: { layout: { connectors: [{ ref: 'R1' }] } } };
  assert.equal(JSON.stringify(group(design)), JSON.stringify(g));
  assert.equal(JSON.stringify(group(design)), JSON.stringify(group(design)));
  assert.equal(evaluate(g, blockAnswers(design)).统计.候选命中, 1);
  assert.equal(evaluate(g, blockAnswers(design)).统计.首选正确, 0);
});

test('从考场两份 JSON 取引脚和电源类型，不要求摆放数据', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  write('器件.json', [{ 位号: 'U1', 焊盘: [{ num: '1' }] }, { 位号: 'C1', 焊盘: [{ num: '1' }, { num: '2' }] }]);
  write('网络.json', [{ 类型: '电源', 网络: 'P', 引脚: ['U1.1', 'C1.1'] }, { 类型: '地', 网络: 'Z', 引脚: ['C1.2'] }]);
  assert.match(member(group(readInput(dir).netlist), 'U1').理由, /去耦/);
});

test('答案按同网焊盘边距、不同主件取前二；背面同投影、排地、300 mil 含边界', () => {
  const parts = ['U1', 'U2', 'C1', 'C2', 'C3'].map(id => ({ id, pads: [] }));
  function pad(i, x, net = 'P') {
    const p = parts[i];
    p.pads.push({ part: p, ref: p.id, num: p.pads.length + 1, net, rect: { x1: x, x2: x + 10, y1: 0, y2: 10 } });
  }
  pad(0, 310); pad(0, 312); pad(1, 340); pad(1, 0, 'GND');
  pad(2, 0); pad(2, 0, 'GND'); pad(3, -0.1); pad(4, 0, 'NC');
  const [a, b, c] = placementAnswers({ partList: parts, pads: parts.flatMap(p => p.pads), isGround: n => n === 'GND',
    meta: { wishboard: { bottomParts: { C1: true } } } });
  assert.deepEqual(a.距离.map(d => [d.ref, d.gap]), [['U1', 300], ['U2', 330]]);
  assert.ok(a.背面 && a.接近);
  assert.deepEqual(a.答案, ['U1']);
  assert.deepEqual(b.答案, ['独立']);
  assert.deepEqual(c.距离, []);
});

test('局部主件先收私网支路，再按自身信号选择、确定或独立', () => {
  const q = part('Q1','gate','drain','Z'), r = part('R1','gate','P');
  const g = run(q,r,part('U1','drain'),part('CN1','drain'));
  const unit = sets(g,'CN1')[0];
  assert.equal(unit.局部主件,'Q1');
  assert.deepEqual(unit.成员.map(m => m.位号),['Q1','R1']);
  assert.deepEqual(unit.成员[0].候选,['CN1','U1']);
  assert.equal(member(run(q,r,part('U1','drain')),'U1').状态,'确定');
  assert.deepEqual(run(q,r).独立小组[0].成员,['Q1','R1']);
});

test('跨电源看单负载，两边都共用则待定；跨地独立，机械和全空脚不计', () => {
  const parts = [part('L1','P','Q'),part('U1','P'),part('U2','P'),part('U3','Q')];
  assert.equal(member(run(...parts),'U3').状态,'确定');
  const g = run(...parts,part('U4','Q'),part('R1','Z','AGND'),part('MH1','Z'),part('U5','NC'));
  assert.deepEqual(member(g,'U1').候选,['U1','U2','U3','U4']);
  assert.equal(g.独立小组[0].理由,'地之间的连接点，按接地规划放');
  assert.deepEqual(g.不计.map(x => x.位号),['MH1','U5']);
});

test('去耦候选只跨一只电感或磁珠，到另一条电源或私有开关节点；间接唯一仍待定', () => {
  const c = part('C1','P','Z');
  for (const [id,net] of [['FB1','Q'],['L1','sw']]) {
    const filter = part(id,net,'P'), source = part('U1',net,'Z');
    const find = (...extra) => run(c,filter,source,...extra).分组.flatMap(g => g.小组)
      .find(u => u.类型 === '去耦电容')?.成员[0];
    assert.equal(find().状态,'待定');
    assert.deepEqual(find().候选,['U1']);
    assert.deepEqual(find(part('U2','P'),part('U3','other'),part('L2',net,'other')).候选,net === 'Q' ? ['U2','U1'] : undefined);
    assert.deepEqual(find(part('U2','P')).候选,['U2','U1']);
    assert.ok(find().理由.includes(id));
  }
  for (const bridge of [part('R1','P','Q'),part('L1','P','Z'),part('FB1','P','Q','NC')]) {
    const g = run(c,bridge,part('U1','P'),part('U2','Q','Z'));
    assert.equal(sets(g,'U1').find(u => u.类型 === '去耦电容').成员[0].状态,'确定');
  }
});
