// 可制造性类规则（WL-DFM-001～005）：每条至少一个通过、一个不通过的用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutChecks } from '../src/placement/checks.js';
import { confirmedGroups } from '../src/placement/confirmed.js';
import { makeBoard, expectStatus, holeFootprint } from './helpers.js';

const R = (id, x, y, rot = 0, pins = { 1: 'VCC', 2: 'GND' }) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const U = (id, x, y, rot) => ({ id, fp: 'SOIC8', at: [x, y, rot], pins: { 8: 'VCC', 4: 'GND' } });

test('WL-DFM-001 通过：两颗电阻外框间隙 180 mil', () => {
  expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 600, 300)] }), 'WL-DFM-001', 'pass');
});
test('WL-DFM-001 不通过：两颗电阻外框间隙 5 mil', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 425, 300)] }), 'WL-DFM-001', 'fail');
  assert.match(r.evidence.join('\n'), /R1–R2 5\.0 mil/);
});

test('WL-DFM-002 通过：无极性电阻转 180° 仍同向', () => {
  expectStatus(makeBoard({ blocks: [{ title:'A', parts:['R1','R2','C1'] }], parts: [R('R1', 300, 300), R('R2', 600, 300, 180), R('C1', 900, 300)] }), 'WL-DFM-002', 'pass');
});
test('WL-DFM-002 不通过：横竖混放，并且用了 180°', () => {
  const r = expectStatus(makeBoard({ blocks:[{ title:'A', parts:['R1','R2'] }], parts: [R('R1', 300, 300), R('R2', 600, 300, 90), R('C1', 900, 300, 180)] }), 'WL-DFM-002', 'fail');
  assert.match(r.evidence.join('\n'), /块内横竖混放/);
});

test('WL-DFM-003 通过：两颗 IC 的 1 脚同向', () => {
  expectStatus(makeBoard({ blocks:[{ title:'A', parts:['U1','U2'] }], parts: [U('U1', 500, 700, 0), U('U2', 1200, 700, 0)] }), 'WL-DFM-003', 'pass');
});
test('WL-DFM-003 不通过：一颗 IC 转了 180°，1 脚朝向相反', () => {
  expectStatus(makeBoard({ blocks:[{ title:'A', parts:['U1','U2'] }], parts: [U('U1', 500, 700, 0), U('U2', 1200, 700, 180)] }), 'WL-DFM-003', 'fail');
});

test('WL-DFM-004 通过：坐标都在 5 mil 网格上', () => {
  expectStatus(makeBoard({ parts: [R('R1', 500, 500)] }), 'WL-DFM-004', 'pass');
});
test('WL-DFM-004 通过：不在网格上，但焊盘与同网络焊盘对齐', () => {
  expectStatus(makeBoard({ parts: [R('R1', 503.3, 500), R('R2', 800, 500)] }), 'WL-DFM-004', 'pass');
});
test('WL-DFM-004 不通过：不在网格上，也没有对齐的同网络焊盘', () => {
  expectStatus(makeBoard({ parts: [R('R1', 503.3, 500, 0, { 1: 'A', 2: 'B' })] }), 'WL-DFM-004', 'fail');
});

test('WL-DFM-005 通过：VCC 和 GND 各有一个测试点', () => {
  const parts = [R('R1', 500, 500), { id: 'TP1', fp: 'TP', at: [800, 500, 0], pins: { 1: 'VCC' } }, { id: 'TP2', fp: 'TP', at: [900, 500, 0], pins: { 1: 'GND' } }];
  expectStatus(makeBoard({ parts }), 'WL-DFM-005', 'pass');
});
test('WL-DFM-005 不通过：电源轨没有测试点', () => {
  expectStatus(makeBoard({ parts: [R('R1', 500, 500)] }), 'WL-DFM-005', 'fail');
});
test('WL-DFM-005 通过：可探测焊盘登记在 meta.layout.testPoints 中', () => {
  const b = makeBoard({ parts: [R('R1', 500, 500)], meta: { layout: { testPoints: [{ net: 'VCC', pad: 'R1.1' }, { net: 'GND', pad: 'R1.2' }] } } });
  expectStatus(b, 'WL-DFM-005', 'pass');
});

test('WL-DFM-002 只比较确定组内同类件，忽略待定成员和翻转', () => {
  const board = makeBoard({ parts:[R('R1',300,300), R('R2',600,300,90), R('C1',900,300,90)] });
  assert.match(expectStatus(board, 'WL-DFM-002', 'unknown').evidence.join(), /无法判断（未分块）/);
  const status = 状态 => {
    const 成员 = [{ 位号:'R1', 状态:'确定' }, { 位号:'C1', 状态:'确定' }, { 位号:'R2', 状态 }];
    const groups = confirmedGroups({ 分组:[{ 主件:'U1', 小组:[{ 成员 }] }] });
    return layoutChecks(board, groups).results.find(r => r.id === 'WL-DFM-002').status;
  };
  assert.equal(status('待定'), 'pass');
  assert.equal(status('确定'), 'fail');
  board.design.pcb.place.R2[2] = 270;
  assert.equal(status('待定'), 'pass');
  expectStatus(board, 'WL-DFM-002', 'unknown');
});

test('WL-DFM-004 机械定位的安装孔不计，普通器件照查', () => {
  const hole = { id:'H101', fp:holeFootprint(160,120), at:[102.36,102.36,0], pins:{} };
  for (const x of [500,501]) {
    const r = expectStatus(makeBoard({ parts:[hole, R('R1',x,500)] }), 'WL-DFM-004', x === 500 ? 'pass' : 'fail');
    assert.ok(r.evidence.includes('固定件不计：H101'));
  }
});

test('WL-DFM-005 借用排针通孔需确认丝印，缺一轨仍失败', () => {
  const fp = { bbox:[-100,-50,100,50], pads:[-50,50].map((x,i) => ({ num:String(i+1), at:[x,0], width:80, height:80, layer:12, hole:40 })) };
  const header = { id:'H1', ic:'HDR-M_2.54_1x2P', fp, at:[300,300,0], pins:{ 1:'VCC', 2:'GND' } };
  const board = () => makeBoard({ parts:[header, R('R1',500,500)] });
  assert.match(expectStatus(board(),'WL-DFM-005','manual').evidence.join(), /H1\.1.*H1\.2.*丝印是否标出网络名，需要人工确认/);
  header.pins[2] = 'CLK';
  assert.match(expectStatus(board(),'WL-DFM-005','fail').evidence.join(), /没有测试点.*GND/);
});

test('WL-DFM-003 反向 IC 未分块无法判断，分属不同确定组通过', () => {
  const b = makeBoard({ parts:[U('U1',500,700,0), U('U2',1200,700,180)] });
  expectStatus(b,'WL-DFM-003','unknown');
  const groups = ['U1','U2'].map(main => ({ main, refs:[main] }));
  assert.equal(layoutChecks(b,groups).results.find(r => r.id === 'WL-DFM-003').status,'pass');
});
