// 可制造性类规则（WL-DFM-001～005）：每条至少一个通过、一个不通过的用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, expectStatus } from './helpers.js';

const R = (id, x, y, rot = 0, pins = { 1: 'VCC', 2: 'GND' }) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const U = (id, x, y, rot) => ({ id, fp: 'SOIC8', at: [x, y, rot], pins: { 8: 'VCC', 4: 'GND' } });

test('WL-DFM-001 通过：两颗电阻外框间隙 180 mil', () => {
  expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 600, 300)] }), 'WL-DFM-001', 'pass');
});
test('WL-DFM-001 不通过：两颗电阻外框间隙 5 mil', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 425, 300)] }), 'WL-DFM-001', 'fail');
  assert.match(r.evidence.join('\n'), /R1–R2 5\.0 mil/);
});

test('WL-DFM-002 通过：无源件全部 0°', () => {
  expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 600, 300), R('C1', 900, 300)] }), 'WL-DFM-002', 'pass');
});
test('WL-DFM-002 不通过：横竖混放，并且用了 180°', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 300, 300), R('R2', 600, 300, 90), R('C1', 900, 300, 180)] }), 'WL-DFM-002', 'fail');
  assert.match(r.evidence.join('\n'), /180° 或 270° 的 1 颗：C1/);
});

test('WL-DFM-003 通过：两颗 IC 的 1 脚同向', () => {
  expectStatus(makeBoard({ parts: [U('U1', 500, 700, 0), U('U2', 1200, 700, 0)] }), 'WL-DFM-003', 'pass');
});
test('WL-DFM-003 不通过：一颗 IC 转了 180°，1 脚朝向相反', () => {
  expectStatus(makeBoard({ parts: [U('U1', 500, 700, 0), U('U2', 1200, 700, 180)] }), 'WL-DFM-003', 'fail');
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
