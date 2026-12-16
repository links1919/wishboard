// 信号类规则（WL-SIG-001、002、003、005、006）：每条至少一个通过、一个不通过的用例。
import { layoutChecks } from '../src/placement/checks.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, expectStatus, track, via } from './helpers.js';

// ---------------------------------------------------------------- WL-SIG-001
const fbBoard = (len) => makeBoard({
  parts: [{ id: 'R1', fp: 'R0603', at: [500, 500, 0], pins: { 1: 'FB', 2: 'GND' } }],
  tracks: [track('FB', [[470, 500], [470 - len, 500]], 8)]
});
test('WL-SIG-001 通过：反馈网络 FB 走线 200 mil（按网络名推断）', () => {
  expectStatus(fbBoard(200), 'WL-SIG-001', 'pass');
});
test('WL-SIG-001 不通过：反馈网络 FB 走线 800 mil > 500 mil', () => {
  expectStatus(fbBoard(800), 'WL-SIG-001', 'fail');
});

// ---------------------------------------------------------------- WL-SIG-002
// 晶振 X1 在 (700, 700)，芯片 U1 在 (1000, 700)；负载电容 C1、C2 在晶振朝芯片的一侧
const xtalParts = [
  { id: 'X1', fp: 'XTAL', at: [700, 700, 0], pins: { 2: 'XIN', 3: 'XOUT', 1: 'GND', 4: 'GND' } },
  { id: 'U1', fp: 'SOIC8', at: [1000, 700, 0], ic: 'TEST_MCU', pins: { 3: 'XIN', 2: 'XOUT', 8: 'VCC', 4: 'GND' } },
  { id: 'C1', fp: 'R0603', at: [810, 560, 180], pins: { 1: 'XIN', 2: 'GND' } },
  { id: 'C2', fp: 'R0603', at: [810, 840, 180], pins: { 1: 'XOUT', 2: 'GND' } }
];
const xtalTracks = [track('XIN', [[745, 665], [900, 665]], 8), track('XOUT', [[745, 735], [900, 735]], 8)];
const guardVias = [[575, 500], [700, 470], [820, 470], [575, 700], [575, 900], [700, 930], [820, 930], [560, 800]].map(([x, y]) => via('GND', x, y));
test('WL-SIG-002 通过：晶振紧靠芯片，走线 165 mil，周围 8 个 GND 过孔包地', () => {
  expectStatus(makeBoard({ parts: xtalParts, tracks: xtalTracks, vias: guardVias }), 'WL-SIG-002', 'pass');
});
test('WL-SIG-002 不通过：走线和包地不变，但负载电容在远侧', () => {
  const parts = xtalParts.map(p => p.id === 'C1' ? { ...p, at: [700, 560, 0] } : p);
  const r = expectStatus(makeBoard({ parts, tracks: xtalTracks, vias: guardVias }), 'WL-SIG-002', 'fail');
  assert.match(r.evidence.join(), /负载电容 C1\.1 到 U1\.3 .* > X1\.2 .*10 mil/);
});
test('WL-SIG-002 不通过：包地没有打 GND 过孔（单点接地或悬空的包地会变成天线）', () => {
  const r = expectStatus(makeBoard({ parts: xtalParts, tracks: xtalTracks }), 'WL-SIG-002', 'fail');
  assert.match(r.evidence.join('\n'), /0 个 GND 过孔/);
});
test('WL-SIG-002 不通过：晶振 200 mil 内有无关器件', () => {
  const parts = [...xtalParts, { id: 'R9', fp: 'R0603', at: [500, 700, 90], pins: { 1: 'VCC', 2: 'LED' } }];
  expectStatus(makeBoard({ parts, tracks: xtalTracks, vias: guardVias }), 'WL-SIG-002', 'fail');
});

test('WL-SIG-002 仅共用电源或接时钟但不接地的电容不算负载', () => {
  const x = { ...xtalParts[0], pins:{ ...xtalParts[0].pins, 1:'VCC' } };
  const parts = [x,...xtalParts.slice(1),
    { id:'C3', fp:'R0603', at:[500,700,0], pins:{ 1:'VCC', 2:'GND' } },
    { id:'C4', fp:'R0603', at:[500,820,0], pins:{ 1:'XIN', 2:'OUT' } }];
  const r = layoutChecks(makeBoard({ parts })).results.find(r => r.id === 'WL-SIG-002');
  assert.match(r.evidence.join(),/其他器件 C3、C4/);
});

// ---------------------------------------------------------------- WL-SIG-003
const pairBoard = (dnLayer) => makeBoard({
  expect: { pairs: [['DP', 'DN']] },
  tracks: [track('DP', [[100, 500], [900, 500]], 8), track('DN', [[100, 520], [900, 520]], 8, dnLayer)]
});
test('WL-SIG-003 通过：D+/D− 同层平行、等长、间距不变', () => {
  expectStatus(pairBoard(1), 'WL-SIG-003', 'pass');
});
test('WL-SIG-003 不通过：D− 走在另一层', () => {
  expectStatus(pairBoard(2), 'WL-SIG-003', 'fail');
});

// ---------------------------------------------------------------- WL-SIG-005
const esp = { id: 'U1', fp: 'MODULE', at: [1000, 1200, 0], ic: 'ESP32-C3-MINI-1', pins: { 1: 'VCC', 2: 'GND' } };
const antennaKo = { id: 'ant-U1', kind: 'antenna', ref: 'U1', rect: [740, 1300, 1260, 1500], layers: 'all' };
test('WL-SIG-005 通过：天线禁布区贴上板边，区内没有走线、过孔和其他器件', () => {
  expectStatus(makeBoard({ parts: [esp], meta: { layout: { keepouts: [antennaKo] } } }), 'WL-SIG-005', 'pass');
});
test('WL-SIG-005 不通过：带天线的模组没有声明天线禁布区（两层板同样要求）', () => {
  expectStatus(makeBoard({ parts: [esp] }), 'WL-SIG-005', 'fail');
});
test('WL-SIG-005 不通过：天线禁布区里打了一个 GND 过孔', () => {
  const b = makeBoard({ parts: [esp], vias: [via('GND', 1000, 1400)], meta: { layout: { keepouts: [antennaKo] } } });
  expectStatus(b, 'WL-SIG-005', 'fail');
});

// ---------------------------------------------------------------- WL-SIG-006
// X1 外框 X 625–775、Y 640–760，外扩 20 mil 为 X 605–795、Y 620–780
const x1 = { id: 'X1', fp: 'XTAL', at: [700, 700, 0], pins: { 2: 'XIN', 3: 'XOUT', 1: 'GND', 4: 'GND' } };
const x1Ko = { id: 'ko-X1', kind: 'nocopper', ref: 'X1', rect: [600, 615, 800, 785], layers: 'all', prohibit: ['COPPER', 'TRACK', 'VIA'] };
test('WL-SIG-006 通过：晶振下方没有走线，所有层的禁铺区覆盖外框外扩 20 mil', () => {
  expectStatus(makeBoard({ parts: [x1], meta: { layout: { keepouts: [x1Ko] } } }), 'WL-SIG-006', 'pass');
});
test('WL-SIG-006 不通过：底层有信号线从晶振下方穿过', () => {
  const b = makeBoard({ parts: [x1], tracks: [track('LED', [[500, 700], [900, 700]], 10, 2)], meta: { layout: { keepouts: [x1Ko] } } });
  expectStatus(b, 'WL-SIG-006', 'fail');
});
test('WL-SIG-006 不通过：没有声明禁铺区', () => {
  expectStatus(makeBoard({ parts: [x1] }), 'WL-SIG-006', 'fail');
});
test('WL-SIG-006 手册要求保留地（keepGround + reason）时，下方的 GND 走线不计入', () => {
  const ko = { ...x1Ko, keepGround: true, reason: '某 MCU 手册要求晶振下方保留完整地' };
  const b = makeBoard({ parts: [x1], tracks: [track('GND', [[500, 700], [900, 700]], 20, 2)], meta: { layout: { keepouts: [ko] } } });
  const r = expectStatus(b, 'WL-SIG-006', 'pass');
  assert.match(r.evidence.join('\n'), /偏离 WishBoard 默认值/);
});
test('WL-SIG-006 屏蔽电感保留地；非屏蔽电感下方连 GND 走线也不行', () => {
  const l1 = { id: 'L1', fp: 'IND', at: [1200, 700, 0], pins: { 1: 'SW', 2: 'VOUT' } };
  const gnd = [track('GND', [[1000, 700], [1400, 700]], 20, 2)];
  expectStatus(makeBoard({ parts: [l1], tracks: gnd, meta: { layout: { classes: { shielded: ['L1'] } } } }), 'WL-SIG-006', 'pass');
  expectStatus(makeBoard({ parts: [l1], tracks: gnd }), 'WL-SIG-006', 'fail');
});

test('WL-SIG-006 自网非引出段和过孔不拦截，外扩带内检查异网铜', () => {
  const board = (net, vn) => makeBoard({ parts: [x1], tracks: [track(net, [[500,630],[900,630]],10,2)],
    vias: [via(vn,700,770)], meta: { layout: { keepouts: [x1Ko] } } });
  expectStatus(board('XIN','XOUT'),'WL-SIG-006','pass');
  expectStatus(board('LED','XOUT'),'WL-SIG-006','fail');
  expectStatus(board('XIN','LED'),'WL-SIG-006','fail');
});

test('WL-SIG-002 摆放子项：晶振中心限距 400 mil', () => {
  for (const d of [399, 400, 401]) {
    // U1.3 相对原点 (-100,-25)，与晶振中心同高。
    const parts = xtalParts.map(p => p.id === 'U1' ? { ...p, at: [800 + d, 725, 0] } : p);
    const r = layoutChecks(makeBoard({ parts })).results.find(r => r.id === 'WL-SIG-002');
    assert.equal(r.status, d <= 400 ? 'pass' : 'fail', r.evidence.join());
  }
});
