// 几何单元测试：旋转换算、点到线段距离、线段夹角、外框计算，以及用基线数据交叉验证旋转约定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as G from '../src/geom/index.js';
import { buildContext } from '../src/lint/context.js';
import { TEST_DIR } from './helpers.js';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} ≠ ${b}（容差 ${tol}）`);
const nearPt = (p, q, tol = 1e-9) => { near(p[0], q[0], tol); near(p[1], q[1], tol); };

test('rotate：逆时针，90° → (−y, x)，180° → (−x, −y)，270° → (y, −x)', () => {
  assert.deepEqual(G.rotate(10, 2, 0), [10, 2]);
  assert.deepEqual(G.rotate(10, 2, 90), [-2, 10]);
  assert.deepEqual(G.rotate(10, 2, 180), [-10, -2]);
  assert.deepEqual(G.rotate(10, 2, 270), [2, -10]);
  assert.deepEqual(G.rotate(10, 2, -90), [2, -10]);
  assert.deepEqual(G.rotate(10, 2, 450), [-2, 10]);
  nearPt(G.rotate(10, 0, 45), [Math.SQRT1_2 * 10, Math.SQRT1_2 * 10]);
});

test('placePoint：先旋转再平移', () => {
  assert.deepEqual(G.placePoint([100, 200, 90], [30, 0]), [100, 230]);
  assert.deepEqual(G.placePoint([100, 200, 180], [30, 5]), [70, 195]);
});

test('placeRect：外框四角旋转后取外接矩形', () => {
  const local = { x1: -60, y1: -25, x2: 60, y2: 25 };
  assert.deepEqual(G.placeRect([0, 0, 0], local), { x1: -60, y1: -25, x2: 60, y2: 25 });
  assert.deepEqual(G.placeRect([500, 400, 90], local), { x1: 475, y1: 340, x2: 525, y2: 460 });
  // 非对称外框：270° 时 (x, y) → (y, −x)
  assert.deepEqual(G.placeRect([0, 0, 270], { x1: -10, y1: -20, x2: 30, y2: 5 }), { x1: -20, y1: -30, x2: 5, y2: 10 });
  const r45 = G.placeRect([0, 0, 45], { x1: -10, y1: -10, x2: 10, y2: 10 });
  near(r45.x2, 10 * Math.SQRT2, 1e-9);
});

test('padRect：旋转后焊盘外接矩形 = (w|cos| + h|sin|, w|sin| + h|cos|)', () => {
  assert.deepEqual(G.padRect(0, 0, 30, 40, 0), { x1: -15, y1: -20, x2: 15, y2: 20 });
  assert.deepEqual(G.padRect(0, 0, 30, 40, 90), { x1: -20, y1: -15, x2: 20, y2: 15 });
  const r = G.padRect(0, 0, 30, 40, 45);
  near(G.rectWidth(r), 70 * Math.SQRT1_2, 1e-9);
});

test('pointSegDist：投影落在线段内取垂距，落在外面取端点距离', () => {
  near(G.pointSegDist([5, 3], [0, 0], [10, 0]), 3);
  near(G.pointSegDist([-3, 4], [0, 0], [10, 0]), 5);
  near(G.pointSegDist([13, 4], [0, 0], [10, 0]), 5);
  near(G.pointSegDist([2, 2], [0, 0], [0, 0]), Math.hypot(2, 2));
});

test('cornerAngle：拐点处两段的夹角（180° 为直线）', () => {
  near(G.cornerAngle([0, 0], [10, 0], [20, 0]), 180);
  near(G.cornerAngle([0, 0], [10, 0], [10, 10]), 90);
  near(G.cornerAngle([0, 0], [10, 0], [20, 10]), 135);
  near(G.cornerAngle([0, 0], [10, 0], [0, 5]), Math.atan2(5, 10) * 180 / Math.PI, 1e-9);
});

test('segmentAxisAngle 与 segmentsAngle', () => {
  near(G.segmentAxisAngle([0, 0], [10, 0]), 0);
  near(G.segmentAxisAngle([0, 0], [0, -10]), 90);
  near(G.segmentAxisAngle([0, 0], [10, 10]), 45);
  near(G.segmentsAngle([0, 0], [10, 0], [5, 5], [-5, 5]), 0);
  near(G.segmentsAngle([0, 0], [10, 0], [0, 0], [0, 10]), 90);
});

test('矩形工具：间距、相交、线段在矩形内的长度、圆与矩形', () => {
  const a = G.rect(0, 0, 10, 10);
  const b = G.rect(13, 14, 20, 20);
  near(G.rectGap(a, b), 5);
  assert.equal(G.intersectRect(a, G.rect(10, 0, 20, 10)), null, '只接触一条边不算重叠');
  near(G.segmentLengthInRect([-5, 5], [15, 5], a), 10);
  near(G.segmentLengthInRect([-5, 20], [15, 20], a), 0);
  assert.equal(G.circleHitsRect([15, 5], 4.9, a), false);
  assert.equal(G.circleHitsRect([15, 5], 5.1, a), true);
  assert.equal(G.copperSegHitsRect([15, -5], [15, 15], 12, a), true, '线宽 12 的铜边伸进矩形 1 mil');
  assert.equal(G.copperSegHitsRect([15, -5], [15, 15], 10, a), false, '线宽 10 的铜边刚好接触，不算');
  assert.equal(G.copperSegHitsRect([15, -5], [15, 15], 8, a), false);
});

test('rotateDir、axisDir', () => {
  assert.equal(G.rotateDir('-Y', 270), '-X');
  assert.equal(G.rotateDir('-Y', 90), '+X');
  assert.equal(G.rotateDir('+X', 180), '-X');
  assert.equal(G.axisDir([-3, 1]), '-X');
  assert.equal(G.axisDir([1, 5]), '+Y');
});

test('用基线交叉验证旋转约定：C1 的 VBUS 焊盘与 J2 外框（人工评审中的已知值）', () => {
  const dir = path.join(TEST_DIR, 'fixtures', '555-baseline');
  const design = JSON.parse(fs.readFileSync(path.join(dir, 'design.json'), 'utf8'));
  const geometry = JSON.parse(fs.readFileSync(path.join(dir, 'geometry-v2.json'), 'utf8'));
  const ctx = buildContext({ design, geometry });
  const c1 = ctx.parts.get('C1');
  const vbus = c1.pads.find((p) => p.net === 'VBUS');
  nearPt(vbus.at, [560, 679.4], 0.05);
  const j2 = ctx.parts.get('J2').bbox;
  near(j2.x1, 1268.6, 0.05);
  near(j2.x2, 1591.4, 0.05);
  near(j2.y1, 715.2, 0.05);
  near(j2.y2, 1087.2, 0.05);
});
