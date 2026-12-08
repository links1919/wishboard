// drc-lite：每类违规一个手工构造的用例；几何模块（障碍物列表、线段查询）可单独使用；对基线 design.json 运行一次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { runDrcLite, connectivity, DISCLAIMER } from '../src/drc-lite/check.js';
import { buildObstacles, querySegment } from '../src/drc-lite/geometry.js';

// 两个 0603 电阻大小的器件：焊盘 30 × 30 mil，中心距 60 mil
const GEO = { footprints: [
  { ref: 'R1', pads: [{ num: '1', at: [-30, 0], width: 30, height: 30, layer: 1 }, { num: '2', at: [30, 0], width: 30, height: 30, layer: 1 }] },
  { ref: 'R2', pads: [{ num: '1', at: [-30, 0], width: 30, height: 30, layer: 1 }, { num: '2', at: [30, 0], width: 30, height: 30, layer: 1 }] }
], parts: [] };
const mk = ({ place = { R1: [300, 300, 0], R2: [600, 300, 0] }, tracks = [], vias = [], keepouts = [] } = {}) => ({
  board: { width: 1000, height: 600 },
  parts: [{ id: 'R1', pins: { 1: 'A', 2: 'B' } }, { id: 'R2', pins: { 1: 'C', 2: 'D' } }],
  pcb: { rules: { clearance: 10, edgeClearance: 12, minDrill: 12, minRing: 4 }, place, tracks, vias },
  meta: { layout: { keepouts } }
});
const codes = (d) => runDrcLite(d, GEO).errors.map((e) => e.code);

test('没有违规的板：0 个错误；报告带“不替代官方 DRC”的说明', () => {
  const r = runDrcLite(mk({ tracks: [{ net: 'B', layer: 1, width: 10, points: [[330, 300], [400, 300]] }] }), GEO);
  assert.deepEqual(r.errors, []);
  assert.match(r.disclaimer, /不替代官方 DRC（D001～D014）和客户端 DRC，最终以官方结果为准/);
  assert.equal(DISCLAIMER, r.disclaimer);
});

test('DL-01 走线与走线：两条不同网络的平行线边距 5 mil', () => {
  const d = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[100, 450], [400, 450]] }, { net: 'Y', layer: 1, width: 10, points: [[100, 465], [400, 465]] }] });
  const r = runDrcLite(d, GEO);
  assert.deepEqual(r.errors.map((e) => e.code), ['DL-01']);
  assert.equal(r.errors[0].distance, 5);
  // 不同层不冲突
  d.pcb.tracks[1].layer = 2;
  assert.deepEqual(codes(d), []);
});

test('DL-02 走线与焊盘：别的网络的线擦着焊盘过去', () => {
  const r = runDrcLite(mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[200, 325], [400, 325]] }] }), GEO);
  assert.deepEqual(r.errors.map((e) => e.code), ['DL-02', 'DL-02'], 'R1 的两个焊盘各一条');
  assert.equal(r.errors[0].distance, 5);
});

test('DL-03 焊盘与焊盘：两个器件靠得太近（同一器件内部的焊盘不检查）', () => {
  assert.deepEqual(codes(mk({ place: { R1: [300, 300, 0], R2: [395, 300, 0] } })), ['DL-03']);
});

test('DL-04 过孔与其他铜：过孔贴着别的网络的走线', () => {
  assert.deepEqual(codes(mk({ tracks: [{ net: 'X', layer: 2, width: 10, points: [[100, 450], [400, 450]] }], vias: [{ net: 'Y', at: [250, 470], diameter: 24, drill: 12 }] })), ['DL-04']);
});

test('DL-05 铜到板边：走线离板边 5 mil', () => {
  assert.deepEqual(codes(mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[100, 10], [400, 10]] }] })), ['DL-05']);
});

test('DL-06 铜进入禁布区；声明 keepGround 时 GND 可以进入', () => {
  const ko = [{ id: 'ANT', rect: [700, 400, 900, 550], reason: '天线净空' }];
  assert.deepEqual(codes(mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[650, 450], [800, 450]] }], keepouts: ko })), ['DL-06']);
  const ko2 = [{ ...ko[0], keepGround: true }];
  assert.deepEqual(codes(mk({ tracks: [{ net: 'GND', layer: 1, width: 10, points: [[650, 450], [800, 450]] }], keepouts: ko2 })), []);
});

test('DL-07 过孔孔径或环宽不足', () => {
  assert.deepEqual(codes(mk({ vias: [{ net: 'X', at: [500, 500], diameter: 16, drill: 10 }] })), ['DL-07']);
});

test('几何模块：障碍物带网络和层；线段查询返回太近的障碍物（同网络不算），可选检查板边', () => {
  const d = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[100, 450], [400, 450]] }] });
  const { obstacles, board } = buildObstacles(d, GEO);
  const pad = obstacles.find((o) => o.id === 'pad R1.2');
  assert.equal(pad.net, 'B'); assert.deepEqual(pad.layers, [1]);
  const near = querySegment(obstacles, { layer: 1, net: 'Y', a: [100, 465], b: [400, 465], width: 10 }, 10);
  assert.deepEqual(near.map((n) => n.obstacle.id), ['track 0.0']);
  assert.equal(querySegment(obstacles, { layer: 1, net: 'X', a: [100, 465], b: [400, 465], width: 10 }, 10).length, 0, '同网络不算障碍');
  assert.equal(querySegment(obstacles, { layer: 2, net: 'Y', a: [100, 465], b: [400, 465], width: 10 }, 10).length, 0, '不同层不算障碍');
  const edge = querySegment(obstacles, { layer: 1, net: 'Y', a: [100, 590], b: [400, 590], width: 10 }, 10, { board, edgeClearance: 12 });
  assert.ok(edge.some((n) => n.obstacle.kind === 'edge'));
});

test('连通性：同网络的铜相接才算连通；声明的铺铜把范围内的同网络铜连起来', () => {
  const d = mk({ place: { R1: [300, 300, 0], R2: [600, 300, 0] } });
  d.parts[1].pins = { 1: 'B', 2: 'D' };
  assert.deepEqual(connectivity(d, GEO).unconnected, ['B']);
  d.pcb.tracks = [{ net: 'B', layer: 1, width: 10, points: [[330, 300], [570, 300]] }];
  assert.deepEqual(connectivity(d, GEO).unconnected, []);
  d.pcb.tracks = [];
  d.meta.layout.pours = [{ net: 'B', layers: [1], outline: [0, 0, 1000, 600] }];
  assert.deepEqual(connectivity(d, GEO).unconnected, []);
});

test('基线 design.json：0 个间距错误（官方 drc.js 也是 0 错误）；GND 未连通，因为地铜是在客户端里铺的，design.json 没有声明', () => {
  const dir = path.join(REPO_ROOT, 'runs', '2026-12-06_opus-5.5_555', 'design');
  const d = JSON.parse(fs.readFileSync(path.join(dir, 'design.json'), 'utf8'));
  const g = JSON.parse(fs.readFileSync(path.join(dir, 'geometry-v2.json'), 'utf8'));
  const r = runDrcLite(d, g);
  assert.deepEqual(r.errors, []);
  assert.equal(r.counts.pads, 99);
  assert.deepEqual(connectivity(d, g).unconnected, ['GND']);
});
