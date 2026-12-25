// drc-lite：每类违规一个手工构造的用例；几何模块（障碍物列表、线段查询）可单独使用；对基线 design.json 运行一次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { runDrcLite, connectivity, DISCLAIMER } from '../src/drc-lite/check.js';
import { buildObstacles, querySegment, shapeDistance, ObstacleIndex, cachedBBox, shapeBBox } from '../src/drc-lite/geometry.js';
import { pointShapeDist } from '../src/route/grid.js';
import { edgeDistance } from '../src/drc-lite/geometry.js';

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

test('DL-08 同网络过孔：重叠或孔壁相距不到 0.3 mm 要报，工程规则可以改下限', () => {
  const two = (d, net = 'X') => mk({ vias: [{ net: 'X', at: [500, 500], diameter: 24, drill: 12 }, { net, at: [500 + d, 500], diameter: 24, drill: 12 }] });
  assert.deepEqual([0, 5, 23].map((d) => codes(two(d)).join()), ['DL-08', 'DL-08', 'DL-08']);
  assert.deepEqual(codes(two(24)), []);
  assert.deepEqual(codes(two(5, 'Y')), ['DL-04'], '不同网络已按铜间距报');
  const d = two(20);
  d.pcb.rules.holeClearance = 8;
  assert.deepEqual(codes(d), []);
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

// 长圆（OVAL）焊盘：两个半圆加一个矩形。在外接矩形的角上、但在长圆外面的东西不算冲突
const OVAL_GEO = { footprints: [
  { ref: 'R1', pads: [{ num: '1', at: [0, 0], width: 100, height: 50, layer: 1, shape: 'OVAL' }, { num: '2', at: [200, 0], width: 30, height: 30, layer: 1 }] },
  { ref: 'R2', pads: [{ num: '1', at: [-30, 0], width: 30, height: 30, layer: 1 }, { num: '2', at: [30, 0], width: 30, height: 30, layer: 1 }] }
], parts: [] };

test('长圆焊盘：外接矩形的角上、长圆外面的走线不算冲突；真碰到长圆的才算（drc-lite）', () => {
  // R1.1 长圆 100 × 50 在 (300,300)：两个半圆圆心 (275,300)、(325,300)，半径 25；外接矩形角在 (350,325)
  // 竖线 x = 358（线宽 10）从 y = 333 往上：到外接矩形角的间距 ≈ 6.3 < 10（按矩形算会报），到长圆 ≈ 16.7 ≥ 10
  const d = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[358, 333], [358, 420]] }] });
  assert.deepEqual(runDrcLite(d, OVAL_GEO).errors, []);
  // 同样的线挪到长圆边上 6 mil：真违规，间距 6
  const near = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[300, 336], [358, 420]] }] }); // 竖直方向：长圆顶边 y = 325，线宽 10 → 边距 6
  const r = runDrcLite(near, OVAL_GEO);
  assert.deepEqual(r.errors.map((e) => e.code), ['DL-02']);
  assert.ok(Math.abs(r.errors[0].distance - 6) < 0.01, `距离 ${r.errors[0].distance}`);
});

test('长圆焊盘：形状距离、外接矩形、到板边的距离、格子布线的点距都按精确的长圆算；没有 shape 的焊盘仍按矩形', () => {
  const { obstacles } = buildObstacles(mk({ place: { R1: [300, 300, 0], R2: [600, 300, 0] } }), OVAL_GEO);
  const oval = obstacles.find((o) => o.id === 'pad R1.1');
  assert.equal(oval.shape.type, 'oval');
  assert.deepEqual(oval.shape.a, [325, 300]);
  assert.deepEqual(oval.shape.b, [275, 300]);
  assert.equal(oval.shape.r, 25);
  assert.deepEqual(shapeBBox(oval.shape), { x1: 250, y1: 275, x2: 350, y2: 325 });
  const pt = { type: 'circle', c: [358, 333], r: 5 };
  assert.ok(Math.abs(shapeDistance(pt, oval.shape) - (Math.hypot(33, 33) - 25 - 5)) < 1e-6);
  assert.ok(Math.abs(pointShapeDist([358, 333], oval.shape) - (Math.hypot(33, 33) - 25)) < 1e-6);
  assert.equal(pointShapeDist([300, 300], oval.shape), -25, '长圆里面是负数（到铜边的距离）');
  // 旋转 90° 的器件：长圆竖过来
  const rot = buildObstacles(mk({ place: { R1: [300, 300, 90], R2: [600, 300, 0] } }), OVAL_GEO).obstacles.find((o) => o.id === 'pad R1.1');
  assert.deepEqual(shapeBBox(rot.shape), { x1: 275, y1: 250, x2: 325, y2: 350 });
  // 到板边：长圆左端 x = 250、底边 y = 275，板 1000 × 600，最近的是左边 250
  assert.equal(edgeDistance(oval.shape, 1000, 600, 0), 250);
  // 没有 shape 字段的焊盘仍是外接矩形（官方 --geometry 的格式）
  assert.equal(obstacles.find((o) => o.id === 'pad R2.1').shape.type, 'poly');
});

// 固定种子的伪随机，保证用例每次相同
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

function randomObstacles(n, seed) {
  const r = rng(seed);
  const nets = ['A', 'B', 'C', 'GND', null];
  const list = [];
  for (let i = 0; i < n; i += 1) {
    const x = r() * 1500 - 100; const y = r() * 900 - 100; // 一部分落在板外
    const net = nets[Math.floor(r() * nets.length)];
    const layers = r() < 0.5 ? [1] : (r() < 0.5 ? [2] : [1, 2]);
    const k = r();
    if (k < 0.4) list.push({ id: `pad${i}`, kind: 'pad', net, layers, shape: { type: 'poly', points: [[x, y], [x + 30 + r() * 40, y], [x + 30 + r() * 40, y + 20 + r() * 30], [x, y + 20 + r() * 30]] } });
    else if (k < 0.7) list.push({ id: `trk${i}`, kind: 'track', net, layers: [layers[0]], shape: { type: 'seg', a: [x, y], b: [x + (r() - 0.5) * 400, y + (r() - 0.5) * 400], w: 8 + r() * 12 } });
    else if (k < 0.9) list.push({ id: `via${i}`, kind: 'via', net, layers: [1, 2], shape: { type: 'circle', c: [x, y], r: 12 + r() * 6 } });
    else if (k < 0.97) list.push({ id: `ko${i}`, kind: 'keepout', net: null, layers: [1, 2], prohibit: ['COPPER'], shape: { type: 'poly', points: [[x, y], [x + 120, y], [x + 120, y + 80], [x, y + 80]] } });
    else list.push({ id: `big${i}`, kind: 'keepout', net: null, layers: [1, 2], prohibit: ['TRACK'], shape: { type: 'poly', points: [[0, 0], [1400, 0], [1400, 800], [0, 800]] } }); // 盖住很多格子的大禁布区
  }
  return list;
}

test('ObstacleIndex：和线性扫描的结果完全一样（包括违规项的先后顺序）；then 接在后面等于拼接', () => {
  const list = randomObstacles(600, 7);
  const extra = randomObstacles(25, 99).map((o) => ({ ...o, id: `x${o.id}` }));
  const idx = new ObstacleIndex(list);
  const idxA = new ObstacleIndex(list.slice(0, 400));
  const idxB = new ObstacleIndex(list.slice(400));
  const r = rng(3);
  let hits = 0;
  for (let i = 0; i < 400; i += 1) {
    const a = [r() * 1400, r() * 800];
    const b = i % 3 === 0 ? a : [a[0] + (r() - 0.5) * (i % 5 === 0 ? 1500 : 120), a[1] + (r() - 0.5) * 120];
    const q = { layer: 1 + (i % 2), net: ['A', 'B', 'GND', null][i % 4], a, b, width: 8 + (i % 7) * 4 };
    const opt = { board: { W: 1400, H: 800, r: 0 }, edgeClearance: 12, isGround: (n) => n === 'GND' };
    const want = querySegment(list, q, 10, opt);
    const got = querySegment(idx, q, 10, opt);
    assert.equal(got.length, want.length);
    got.forEach((g, k) => { // 板边违规项每次新建，按 id 比；其余是同一个障碍物对象
      if (g.obstacle.kind === 'edge') assert.equal(g.obstacle.id, want[k].obstacle.id); else assert.equal(g.obstacle, want[k].obstacle);
      assert.equal(g.distance, want[k].distance);
    });
    hits += want.length;
    const wantX = querySegment([...list, ...extra], q, 10, opt);
    const gotX = querySegment(idxA, q, 10, { ...opt, then: [idxB, extra] });
    assert.deepEqual(gotX.map((g) => [g.obstacle.id, g.distance]), wantX.map((g) => [g.obstacle.id, g.distance]));
  }
  assert.ok(hits > 200, `用例里要有足够多的违规项才有意义（${hits}）`);
});

test('cachedBBox：同一个形状对象只算一次，结果等于 shapeBBox', () => {
  const s = { type: 'seg', a: [0, 0], b: [100, 50], w: 10 };
  const b1 = cachedBBox(s);
  assert.deepEqual(b1, shapeBBox(s));
  assert.equal(cachedBBox(s), b1);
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

// 圆形焊盘（ELLIPSE 且宽高相等）按精确的圆算间距；以前用外切 16 边形，在顶点方向比圆大 2 %，会把刚好够的间隙当成不够
const ROUND_GEO = { footprints: [
  { ref: 'R1', pads: [{ num: '1', at: [0, 0], width: 66.929, height: 66.929, layer: 12, hole: 43.308, shape: 'ELLIPSE' }, { num: '2', at: [200, 0], width: 30, height: 30, layer: 1 }] },
  { ref: 'R2', pads: [{ num: '1', at: [-30, 0], width: 30, height: 30, layer: 1 }, { num: '2', at: [30, 0], width: 30, height: 30, layer: 1 }] }
], parts: [] };

test('圆形焊盘：按精确的圆算间距（水平方向的间隙 10.2 mil ≥ 10 mil 不报，6.5 mil 照报）', () => {
  // R1.1 圆 Φ66.929 在 (300, 300)：半径 33.4645；竖线（线宽 10）x = 300 + 33.4645 + 5 + gap
  const ok = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[348.6645, 290], [348.6645, 310]] }] });
  assert.deepEqual(runDrcLite(ok, ROUND_GEO).errors, [], '外切 16 边形会在 0° 顶点方向多出 0.66 mil，报 9.54 < 10');
  const bad = mk({ tracks: [{ net: 'X', layer: 1, width: 10, points: [[344.9645, 290], [344.9645, 310]] }] });
  const r = runDrcLite(bad, ROUND_GEO);
  assert.deepEqual(r.errors.map((e) => e.code), ['DL-02']);
  assert.ok(Math.abs(r.errors[0].distance - 6.5) < 0.01, `距离 ${r.errors[0].distance}`);
  const { obstacles } = buildObstacles(bad, ROUND_GEO);
  const pad = obstacles.find((o) => o.id === 'pad R1.1');
  assert.equal(pad.shape.type, 'circle');
  assert.equal(pad.shape.points.length, 16, '给“点在焊盘内”用的外切多边形仍然保留');
});
