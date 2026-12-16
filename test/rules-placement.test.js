// 功能分区（WL-PART-001～004）、电源（WL-PWR-001～005）和热（WL-THM-001、002）规则：每条至少一个通过、一个不通过的用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutChecks } from '../src/placement/checks.js';
import { confirmedGroups } from '../src/placement/confirmed.js';
import { makeBoard, expectStatus, track, via } from './helpers.js';

const R = (id, x, y, pins = { 1: 'VCC', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const C = (id, x, y, pins = { 1: 'VCC', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });

// ---------------------------------------------------------------- WL-PART-001
test('WL-PART-001 通过：两个功能块相距很远', () => {
  const b = makeBoard({
    parts: [R('R1', 300, 300), R('R2', 300, 400), R('R3', 1000, 300), R('R4', 1000, 400)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }, { title: 'B', parts: ['R3', 'R4'] }]
  });
  expectStatus(b, 'WL-PART-001', 'pass');
});
test('WL-PART-001 不通过：B 块的器件落进 A 块的区域', () => {
  const b = makeBoard({
    parts: [R('R1', 300, 300), R('R2', 300, 400), R('R3', 360, 350), R('R4', 1000, 400)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }, { title: 'B', parts: ['R3', 'R4'] }]
  });
  const r = expectStatus(b, 'WL-PART-001', 'fail');
  assert.match(r.evidence.join('\n'), /重叠/);
});

// ---------------------------------------------------------------- WL-PART-002
const flowBoard = (xs) => makeBoard({
  parts: xs.map((x, i) => R(`R${i + 1}`, x, 700)),
  blocks: xs.map((_, i) => ({ title: `B${i + 1}`, parts: [`R${i + 1}`] }))
});
test('WL-PART-002 通过：三个块按流向从左到右排成一线', () => {
  expectStatus(flowBoard([300, 900, 1500]), 'WL-PART-002', 'pass');
});
test('WL-PART-002 不通过：第 1、2 块之间夹着第 3 块（流向折返）', () => {
  expectStatus(flowBoard([300, 1500, 900]), 'WL-PART-002', 'fail');
});

// ---------------------------------------------------------------- WL-PART-003
const U = (id, x, y, pins, ic = 'TEST_IC', fp = 'SOIC8', rot = 0) => ({ id, fp, at: [x, y, rot], pins, ic });
test('WL-PART-003 通过：电阻距芯片 50 mil', () => {
  const b = makeBoard({ parts: [U('U1', 1000, 700, { 8: 'VCC', 4: 'GND' }), R('R1', 1250, 700)], blocks: [{ title: 'A', parts: ['U1', 'R1'] }] });
  expectStatus(b, 'WL-PART-003', 'pass');
});
test('WL-PART-003 不通过：电阻距芯片 400 mil', () => {
  const b = makeBoard({ parts: [U('U1', 1000, 700, { 8: 'VCC', 4: 'GND' }), R('R1', 1600, 700)], blocks: [{ title: 'A', parts: ['U1', 'R1'] }] });
  expectStatus(b, 'WL-PART-003', 'fail');
});

// ---------------------------------------------------------------- WL-PART-004
const L1 = { id: 'L1', fp: 'IND', at: [300, 300, 0], pins: { 1: 'SW', 2: 'VOUT' } };
test('WL-PART-004 通过：开关节点电感与基准电压电阻相距很远（按网络名推断）', () => {
  const r = expectStatus(makeBoard({ parts: [L1, R('R1', 1500, 1000, { 1: 'VREF', 2: 'GND' })] }), 'WL-PART-004', 'pass');
  assert.match(r.evidence.join('\n'), /按网络名/);
});
test('WL-PART-004 不通过：两者只隔 20 mil', () => {
  expectStatus(makeBoard({ parts: [L1, R('R1', 500, 300, { 1: 'VREF', 2: 'GND' })] }), 'WL-PART-004', 'fail');
});

// ---------------------------------------------------------------- WL-PWR-001
// U1.8（VCC）在 (1100, 775)
const u1 = U('U1', 1000, 700, { 8: 'VCC', 4: 'GND', 1: 'IN', 5: 'OUT' });
test('WL-PWR-001 通过：去耦电容的 VCC 焊盘距 U1.8 70 mil', () => {
  expectStatus(makeBoard({ parts: [u1, C('C1', 1200, 775)] }), 'WL-PWR-001', 'pass');
});
test('WL-PWR-001 不通过：去耦电容距 U1.8 370 mil', () => {
  const r = expectStatus(makeBoard({ parts: [u1, C('C1', 1500, 775)] }), 'WL-PWR-001', 'fail');
  assert.equal(r.severity, 'must');
});
test('WL-PWR-001 分级：两层板 150–250 mil 是 should（目标 150 mil），> 250 mil 才是 must（作者实物板校准 2026-12-12）', () => {
  const mid = expectStatus(makeBoard({ parts: [u1, C('C1', 1330, 775)] }), 'WL-PWR-001', 'fail'); // 距 U1.8 约 200 mil
  assert.equal(mid.severity, 'should');
  assert.equal(mid.severityDeclared, 'must');
  const far = expectStatus(makeBoard({ parts: [u1, C('C1', 1430, 775)] }), 'WL-PWR-001', 'fail'); // 约 300 mil
  assert.equal(far.severity, 'must');
});
test('WL-PWR-001 分级：四层板 250 mil 以内通过', () => {
  expectStatus(makeBoard({ layers: 4, parts: [u1, C('C1', 1330, 775)] }), 'WL-PWR-001', 'pass');
});

// ---------------------------------------------------------------- WL-PWR-002
test('WL-PWR-002 通过：电源网络用 class、地网络用 width 声明了线宽', () => {
  const b = makeBoard({ parts: [R('R1', 500, 500)], netClasses: { POWER: { width: 20 } }, nets: { VCC: { class: 'POWER' }, GND: { width: 12 } } });
  expectStatus(b, 'WL-PWR-002', 'pass');
});
test('WL-PWR-002 不通过：没有 nets 和 netClasses', () => {
  expectStatus(makeBoard({ parts: [R('R1', 500, 500)] }), 'WL-PWR-002', 'fail');
});
test('WL-PWR-002 不通过：声明的宽度不大于全局 trackWidth', () => {
  const b = makeBoard({ parts: [R('R1', 500, 500)], nets: { VCC: { width: 8 }, GND: { width: 12 } } });
  expectStatus(b, 'WL-PWR-002', 'fail');
});
test('WL-PWR-002 不通过：按网络名推断的电池网络（VBAT_RAW）也要声明', () => {
  const b = makeBoard({ parts: [R('R1', 500, 500, { 1: 'VBAT_RAW', 2: 'GND' })], nets: { GND: { width: 12 } } });
  const r = expectStatus(b, 'WL-PWR-002', 'fail');
  assert.match(r.evidence.join('\n'), /VBAT_RAW（按网络名推断/);
});

// ---------------------------------------------------------------- WL-PWR-003
const pathBoard = (points, withPaths = true) => makeBoard({
  parts: [R('R1', 300, 700), R('R2', 1300, 700)],
  tracks: [track('VCC', points, 20)],
  meta: withPaths ? { layout: { powerPaths: [{ net: 'VCC', from: 'R1.2', to: 'R2.1', current_mA: 300 }] } } : {}
});
test('WL-PWR-003 通过：主干走线等于曼哈顿距离', () => {
  expectStatus(pathBoard([[330, 700], [1270, 700]]), 'WL-PWR-003', 'pass');
});
test('WL-PWR-003 不通过：主干绕了一大圈（比值 2.06 > 1.3）', () => {
  expectStatus(pathBoard([[330, 700], [330, 1200], [1270, 1200], [1270, 700]]), 'WL-PWR-003', 'fail');
});
test('WL-PWR-003 无法判断：没有声明 powerPaths', () => {
  expectStatus(pathBoard([[330, 700], [1270, 700]], false), 'WL-PWR-003', 'unknown');
});

// ---------------------------------------------------------------- WL-PWR-004
const protBoard = (q1At) => makeBoard({
  parts: [
    U('U2', 800, 700, { 1: 'OD', 3: 'OC', 5: 'DWVCC', 6: 'BAT_N' }, 'DW01A'),
    { id: 'Q1', fp: 'SOIC8', at: q1At, ic: 'FS8205A', pins: { 1: 'FET_D', 2: 'GND', 3: 'GND', 4: 'OC', 5: 'OD', 6: 'BAT_N', 7: 'BAT_N', 8: 'FET_D' } },
    { id: 'J2', fp: 'CONN2', at: [1250, 450, 0], pins: { 1: 'VBAT', 2: 'BAT_N' } },
    C('C3', 1000, 560, { 1: 'DWVCC', 2: 'BAT_N' })
  ],
  tracks: [track('BAT_N', [[1290, 450], [1290, 675], [1250, 675]], 20)]
});
test('WL-PWR-004 通过：B− 走线 265 mil，保护 IC 与 MOSFET 相距 70 mil，滤波电容 95 mil', () => {
  const r = expectStatus(protBoard([1150, 700, 0]), 'WL-PWR-004', 'pass');
  assert.match(r.evidence.join('\n'), /B− 网络 BAT_N/);
});
test('WL-PWR-004 不通过：MOSFET 离保护 IC 太远', () => {
  expectStatus(protBoard([1600, 1100, 0]), 'WL-PWR-004', 'fail');
});

// ---------------------------------------------------------------- WL-PWR-005
const J1 = { id: 'J1', fp: 'CONN2', at: [500, 150, 0], pins: { 1: 'VBUS', 2: 'GND' } };
const tvs = (x, y, rot = 0) => ({ id: 'D1', fp: 'R0603', at: [x, y, rot], ic: 'SMAJ5.0A', pins: { 1: 'VBUS', 2: 'GND' } });
test('WL-PWR-005 通过：TVS 的 VBUS 焊盘距连接器 170 mil', () => {
  expectStatus(makeBoard({ parts: [J1, tvs(460, 350, 90)] }), 'WL-PWR-005', 'pass');
});
test('WL-PWR-005 不通过：TVS 离连接器 900 mil', () => {
  expectStatus(makeBoard({ parts: [J1, tvs(1200, 700)] }), 'WL-PWR-005', 'fail');
});

// ---------------------------------------------------------------- WL-THM-001
const epIc = { id: 'U1', fp: 'SOIC8_EP', at: [1000, 700, 0], ic: 'TP4056', pins: { 4: 'GND', 8: 'VCC', 9: 'GND' } };
test('WL-THM-001 通过：外露焊盘接 GND，焊盘内 2 个 GND 过孔', () => {
  expectStatus(makeBoard({ parts: [epIc], vias: [via('GND', 980, 700), via('GND', 1020, 700)] }), 'WL-THM-001', 'pass');
});
test('WL-THM-001 不通过：外露焊盘内没有过孔', () => {
  expectStatus(makeBoard({ parts: [epIc] }), 'WL-THM-001', 'fail');
});

test('E10：优先功能块，否则只用确定分组；没有分组则无法判断；辅助仅改变改法', () => {
  const parts = [R('R1',500,400), R('R2',500,480), R('R3',500,560), R('R4',500,660), R('R5',508,760), R('R6',1600,900)];
  const board = makeBoard({ parts });
  const check = (groups, assist) => layoutChecks(board, groups, assist).results.filter(x => /^WL-PART-00[567]$/.test(x.id));
  const status = groups => check(groups).map(x => x.status);
  assert.deepEqual(status([]), ['unknown','unknown','unknown']);
  const group = n => confirmedGroups({ 分组: [{ 主件:'R1', 小组:[{ 成员: parts.slice(1).map(({ id }, i) =>
    ({ 位号:id, 状态:i < n - 1 ? '确定' : '待定' })) }] }] });
  assert.deepEqual(status(group(3)), ['pass','pass','pass']);
  const all = group(6);
  assert.deepEqual(status(all), ['fail','fail','fail']);
  const off = check(all, false);
  for (const r of off) assert.doesNotMatch(r.fix, /wish tidy/);
  assert.deepEqual(check(all, true), off.map(r => ({ ...r, fix:r.fix + '；可用 wish tidy 自动整理' })));
  board.design.blocks = [{ title:'A', parts:['R1','R2','R3'] }];
  assert.deepEqual(status(all), ['pass','pass','pass']);
});

// ---------------------------------------------------------------- WL-PART-005
// helpers 的 R0603 外框为 100 × 50 mil，中心即原点
test('WL-PART-005 通过：同块内两颗相邻无源件严格对齐（Y 偏差 0）', () => {
  const b = makeBoard({
    parts: [R('R1', 400, 500), R('R2', 550, 500)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }]
  });
  expectStatus(b, 'WL-PART-005', 'pass');
});
test('WL-PART-005 不通过：同块内相邻两颗无源件“差一点对齐”（Y 偏差 8 mil）', () => {
  const b = makeBoard({
    parts: [R('R1', 400, 500), R('R2', 550, 508)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }]
  });
  const r = expectStatus(b, 'WL-PART-005', 'fail');
  assert.match(r.evidence.join('\n'), /R1–R2/);
  assert.match(r.evidence.join('\n'), /8\.0 mil/);
});
test('WL-PART-005 覆盖阈值：meta.layout.passiveAlign.nearAlignMax_mil = 5 时 8 mil 不再判差一点对齐', () => {
  const b = makeBoard({
    parts: [R('R1', 400, 500), R('R2', 550, 508)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }],
    meta: { layout: { passiveAlign: { nearAlignMax_mil: 5 } } }
  });
  const r = expectStatus(b, 'WL-PART-005', 'pass');
  assert.match(r.evidence.join('\n'), /meta\.layout\.passiveAlign\.nearAlignMax_mil/);
});

// ---------------------------------------------------------------- WL-PART-006
test('WL-PART-006 通过：同一列 3 颗无源件等间距（80 / 80 mil）且本体间隙 30 mil ≥ 20 mil', () => {
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 500, 480), R('R3', 500, 560)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }]
  });
  expectStatus(b, 'WL-PART-006', 'pass');
});
test('WL-PART-006 不通过：同一列 3 颗无源件间距不均（80 / 100 mil，差 20 mil > 2 mil）', () => {
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 500, 480), R('R3', 500, 580)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }]
  });
  const r = expectStatus(b, 'WL-PART-006', 'fail');
  assert.match(r.evidence.join('\n'), /间距差 > 2 mil/);
});
test('WL-PART-006 不通过：同一列 3 颗无源件虽等间距但本体间隙 10 mil < 20 mil', () => {
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 500, 460), R('R3', 500, 520)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }]
  });
  const r = expectStatus(b, 'WL-PART-006', 'fail');
  assert.match(r.evidence.join('\n'), /最小本体间隙 10\.0 mil < 20 mil/);
});
test('WL-PART-006 覆盖阈值：放宽 pitchTol_mil 与 minBodyGap_mil 后通过', () => {
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 500, 460), R('R3', 500, 535)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }],
    meta: { layout: { passiveAlign: { pitchTol_mil: 20, minBodyGap_mil: 10 } } }
  });
  expectStatus(b, 'WL-PART-006', 'pass');
});

// ---------------------------------------------------------------- WL-PART-007
test('WL-PART-007 通过：组内紧凑（填充率 ≥ 25%）且无掉队器件', () => {
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 500, 480), R('R3', 620, 400), R('R4', 620, 480)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3', 'R4'] }]
  });
  expectStatus(b, 'WL-PART-007', 'pass');
});
test('WL-PART-007 不通过：填充率过低且存在掉队器件（> 150 mil）', () => {
  const b = makeBoard({
    parts: [R('R1', 300, 300), R('R2', 300, 380), R('R3', 900, 800)],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }]
  });
  const r = expectStatus(b, 'WL-PART-007', 'fail');
  assert.match(r.evidence.join('\n'), /掉队/);
  assert.match(r.evidence.join('\n'), /R3/);
});
test('WL-PART-007 覆盖阈值：调整 minFillRatio 与 stragglerDist_mil 后通过', () => {
  const b = makeBoard({
    parts: [R('R1', 300, 300), R('R2', 560, 520)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }],
    meta: { layout: { passiveAlign: { minFillRatio: 0.05, stragglerDist_mil: 300 } } }
  });
  expectStatus(b, 'WL-PART-007', 'pass');
});

// ---------------------------------------------------------------- WL-THM-002
const hot = U('U1', 1000, 700, { 4: 'GND', 8: 'VCC' }, 'TP4056');
const xtal = (x) => ({ id: 'X1', fp: 'XTAL', at: [x, 700, 0], pins: { 1: 'XIN', 3: 'XOUT', 2: 'GND', 4: 'GND' } });
test('WL-THM-002 通过：晶振离线性充电芯片 285 mil', () => {
  expectStatus(makeBoard({ parts: [hot, xtal(1500)] }), 'WL-THM-002', 'pass');
});
test('WL-THM-002 不通过：晶振离线性充电芯片 35 mil', () => {
  expectStatus(makeBoard({ parts: [hot, xtal(1250)] }), 'WL-THM-002', 'fail');
});
