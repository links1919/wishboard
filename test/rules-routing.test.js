// 布线类规则（WL-RTE-001～005、007～010、012～015）：每条至少一个通过、一个不通过的用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runLint } from '../src/lint/index.js';
import { RULES, makeBoard, holeFootprint, expectStatus, lintRule, track, via } from './helpers.js';
import { mm2mil } from '../src/geom/index.js';

const R = (id, x, y, pins = { 1: 'VCC', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const paths = (current_mA, extra = {}) => ({ layout: { powerPaths: [{ net: 'VCC', from: 'R1.2', to: 'R2.1', current_mA }], ...extra } });

// ---------------------------------------------------------------- WL-RTE-001
const ipcBoard = (width, layoutExtra = {}) => makeBoard({
  parts: [R('R1', 300, 700), R('R2', 1300, 700)],
  tracks: [track('VCC', [[330, 700], [1270, 700]], width)],
  meta: paths(2000, layoutExtra)
});
test('WL-RTE-001 通过：2 A 需要 30.76 mil，走线 40 mil', () => {
  expectStatus(ipcBoard(40), 'WL-RTE-001', 'pass');
});
test('WL-RTE-001 不通过：2 A 只用了 20 mil', () => {
  expectStatus(ipcBoard(20), 'WL-RTE-001', 'fail');
});
test('WL-RTE-001 声明了铺铜的网络按“铺铜承载”处理，并在证据中注明', () => {
  const r = expectStatus(ipcBoard(20, { pours: [{ net: 'VCC', layers: [1], outline: [250, 600, 1350, 800], neck_mil: 100 }] }), 'WL-RTE-001', 'pass');
  assert.match(r.evidence.join('\n'), /铺铜承载/);
});

// ---------------------------------------------------------------- WL-RTE-002
const trunk = (tracks) => makeBoard({ parts: [R('R1', 300, 700), R('R2', 1300, 700)], tracks, meta: paths(300) });
test('WL-RTE-002 通过：声明的主干全程 20 mil', () => {
  expectStatus(trunk([track('VCC', [[330, 700], [1270, 700]], 20)]), 'WL-RTE-002', 'pass');
});
test('WL-RTE-002 不通过：主干一半 20 mil、一半 12 mil', () => {
  expectStatus(trunk([track('VCC', [[330, 700], [800, 700]], 20), track('VCC', [[800, 700], [1270, 700]], 12)]), 'WL-RTE-002', 'fail');
});
test('WL-RTE-002 没有 powerPaths 时按整板电流推断：电源网络最宽只有 12 mil 判不通过', () => {
  const b = makeBoard({ parts: [R('R1', 300, 700), R('R2', 1300, 700)], tracks: [track('VCC', [[330, 700], [1270, 700]], 12)], meta: { current_mA: 300 } });
  const r = expectStatus(b, 'WL-RTE-002', 'fail');
  assert.match(r.evidence.join('\n'), /按整板电流推断/);
});
test('WL-RTE-001 没有 powerPaths 时，证据中标明“按整板电流推断”；声明了 powerPaths 时不标', () => {
  const inferred = makeBoard({ parts: [R('R1', 300, 700), R('R2', 1300, 700)], tracks: [track('VCC', [[330, 700], [1270, 700]], 12)], meta: { current_mA: 300 } });
  assert.match(lintRule(inferred, 'WL-RTE-001').evidence.join('\n'), /按整板电流推断/);
  assert.doesNotMatch(lintRule(ipcBoard(40), 'WL-RTE-001').evidence.join('\n'), /按整板电流推断/);
});

// ---------------------------------------------------------------- WL-RTE-003
test('WL-RTE-003 通过：走线在板中间', () => {
  expectStatus(makeBoard({ tracks: [track('VCC', [[500, 500], [1500, 500]], 16)] }), 'WL-RTE-003', 'pass');
});
test('WL-RTE-003 不通过：长线沿下板边走，铜边距板边 32 mil', () => {
  const r = expectStatus(makeBoard({ tracks: [track('VSYS', [[200, 40], [1500, 40]], 16)] }), 'WL-RTE-003', 'fail');
  assert.match(r.evidence.join('\n'), /32\.0 mil < 80 mil/);
});

// ---------------------------------------------------------------- WL-RTE-004
test('WL-RTE-004 通过：直线', () => {
  expectStatus(makeBoard({ tracks: [track('VCC', [[100, 100], [900, 100]])] }), 'WL-RTE-004', 'pass');
});
test('WL-RTE-004 不通过：绕行比值 2.25', () => {
  expectStatus(makeBoard({ tracks: [track('VCC', [[100, 100], [100, 600], [900, 600], [900, 100]])] }), 'WL-RTE-004', 'fail');
});

// ---------------------------------------------------------------- WL-RTE-005
test('WL-RTE-005 通过：底层只有地走线', () => {
  expectStatus(makeBoard({ tracks: [track('GND', [[100, 100], [900, 100]], 20, 2)] }), 'WL-RTE-005', 'pass');
});
test('WL-RTE-005 不通过（无铺铜声明按旧长度判定）：底层有 800 mil 长的信号线', () => {
  const r = expectStatus(makeBoard({ tracks: [track('VCC', [[100, 300], [900, 300]], 10, 2)] }), 'WL-RTE-005', 'fail');
  assert.match(r.evidence.join('\n'), /未在 meta\.layout\.pours 中声明底层地铺铜/);
  assert.match(r.evidence.join('\n'), /800\.0 mil/);
});
test('WL-RTE-005 通过：有底层地铺铜与 geometry，底层 600 mil 长线但底层地平面仍完整（≥ 99 % 且 0 死铜）', () => {
  const b = makeBoard({
    width: 1000, height: 600,
    tracks: [track('VCC', [[200, 300], [800, 300]], 10, 2)],
    vias: [via('GND', 100, 100)],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1000, 600] }] } }
  });
  const r = expectStatus(b, 'WL-RTE-005', 'pass');
  const txt = r.evidence.join('\n');
  assert.match(txt, /100\.00 %/);
  assert.match(txt, /死铜 0 块/);
  assert.match(txt, /600\.0 mil/);
});
test('WL-RTE-005 不通过：有底层地铺铜与 geometry，底层长线把地平面切成两半（< 99 % 或产生死铜）', () => {
  const b = makeBoard({
    width: 1000, height: 600,
    tracks: [track('VCC', [[0, 300], [1000, 300]], 12, 2)],
    vias: [via('GND', 100, 100)],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1000, 600] }] } }
  });
  const r = expectStatus(b, 'WL-RTE-005', 'fail');
  const txt = r.evidence.join('\n');
  assert.match(txt, /最大一块占比 \d+\.\d+ %/);
  assert.match(txt, /死铜 1 块/);
  assert.match(txt, /1000\.0 mil/);
});
test('WL-RTE-005 不通过（缺少 geometry 按旧长度判定）：有铺铜声明但无 geometry 时底层长线仍不通过', () => {
  const b = makeBoard({
    width: 1000, height: 600,
    tracks: [track('VCC', [[200, 300], [800, 300]], 10, 2)],
    vias: [via('GND', 100, 100)],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1000, 600] }] } }
  });
  const r = expectStatus({ design: b.design, geometry: null }, 'WL-RTE-005', 'fail');
  assert.match(r.evidence.join('\n'), /缺少 --geometry/);
});

// ---------------------------------------------------------------- WL-RTE-007
// R1.2（GND）在 (530, 500)，焊盘 Y 483–517；R2.2（GND）在 (530, 620)
test('WL-RTE-007 通过：GND 焊盘 60 mil 外有自己的过孔，过孔边缘距焊盘 31 mil', () => {
  expectStatus(makeBoard({ parts: [R('R1', 500, 500)], vias: [via('GND', 530, 560)] }), 'WL-RTE-007', 'pass');
});
test('WL-RTE-007 不通过：两个 GND 焊盘共用一个过孔', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 500, 500), R('R2', 500, 620)], vias: [via('GND', 530, 560)] }), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /共用/);
});
test('WL-RTE-007 不通过：同网络过孔边缘离焊盘边缘 5 mil，小于 sameNetViaToPad_mil 默认 6 mil', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 500, 500)], vias: [via('GND', 530, 534)] }), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /< 6 mil（sameNetViaToPad_mil，WishBoard 默认值，待按嘉立创工艺核实；风险是焊锡被吸进过孔，不是短路）/);
});
test('WL-RTE-007 通过：同网络过孔边缘离焊盘边缘正好 6 mil（不用官方电气间距 10 mil）', () => {
  expectStatus(makeBoard({ parts: [R('R1', 500, 500)], vias: [via('GND', 530, 535)] }), 'WL-RTE-007', 'pass');
});
test('WL-RTE-007 meta.layout.sameNetViaToPad_mil 可以改下限：设为 10 mil 时 6 mil 不通过', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 500, 500)], vias: [via('GND', 530, 535)], meta: { layout: { sameNetViaToPad_mil: 10 } } }), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /< 10 mil（sameNetViaToPad_mil，meta\.layout\.sameNetViaToPad_mil/);
});

// 同一器件上相邻、同网络、同层直连的焊盘算一组：SOIC-8 的 2、3 脚（GND）在 (900, 725)、(900, 675)，引脚间距 50 mil
const U = { id: 'U1', fp: 'SOIC8', at: [1000, 700, 0], pins: { 1: 'VCC', 2: 'GND', 3: 'GND', 4: 'N4', 5: 'N5', 6: 'N6', 7: 'N7', 8: 'N8' } };
const pair = (extra = {}) => makeBoard({ parts: [U, ...(extra.parts || [])], tracks: extra.tracks || [], vias: [via('GND', 830, 700)] });
test('WL-RTE-007 通过：同一器件相邻的两个 GND 脚用同层走线直连，算一组，共用这一组自己的过孔', () => {
  const r = expectStatus(pair({ tracks: [track('GND', [[900, 725], [900, 675]])] }), 'WL-RTE-007', 'pass');
  assert.match(r.evidence.join('\n'), /U1\.2\+U1\.3（同一器件上相邻、同层直连，算一组）共用这一组自己的过孔/);
});
test('WL-RTE-007 通过：两个脚按“各自引出再汇合”连接（路径 170 mil ≤ 200 mil），也算一组', () => {
  expectStatus(pair({ tracks: [track('GND', [[900, 725], [840, 725], [840, 700]]), track('GND', [[900, 675], [840, 675], [840, 700]])] }), 'WL-RTE-007', 'pass');
});
test('WL-RTE-007 不通过：相邻的两个 GND 脚没有用铜直连，不能算一组', () => {
  const r = expectStatus(pair(), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /共用 \(830\.0, 700\.0\)/);
});
test('WL-RTE-007 不通过：两个脚绕远相连（路径 450 mil > 200 mil），不算直连', () => {
  expectStatus(pair({ tracks: [track('GND', [[900, 725], [700, 725], [700, 675], [900, 675]])] }), 'WL-RTE-007', 'fail');
});
test('WL-RTE-007 不通过：一组焊盘的过孔不能再和其他器件的焊盘共用', () => {
  const r = expectStatus(pair({ parts: [R('R1', 800, 780)], tracks: [track('GND', [[900, 725], [900, 675]])] }), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /U1\.2\+U1\.3（同一器件上相邻、同层直连，算一组）.*R1\.2|R1\.2.*U1\.2\+U1\.3/);
});
test('WL-RTE-007 不通过：过孔打在焊盘上', () => {
  const r = expectStatus(makeBoard({ parts: [R('R1', 500, 500)], vias: [via('GND', 530, 500)] }), 'WL-RTE-007', 'fail');
  assert.match(r.evidence.join('\n'), /打在焊盘上/);
});
test('WL-RTE-007 meta.layout.throughHole 声明的通孔 GND 焊盘可以代替过孔', () => {
  const parts = [R('R1', 500, 500), { id: 'J1', fp: 'CONN2', at: [600, 900, 0], pins: { 1: 'VCC', 2: 'GND' } }];
  // J1.2（GND）在 (640, 900)；R1.2 到它的距离 > 100 mil，所以给 R1 一个过孔，只看 J1.2 本身
  const vias = [via('GND', 530, 560)];
  expectStatus(makeBoard({ parts, vias }), 'WL-RTE-007', 'fail');
  expectStatus(makeBoard({ parts, vias, meta: { layout: { throughHole: ['J1'] } } }), 'WL-RTE-007', 'pass');
});

// ---------------------------------------------------------------- WL-RTE-008
const viaBoard = (vias) => makeBoard({ parts: [R('R1', 300, 700), R('R2', 1300, 700)], vias, meta: paths(600) });
test('WL-RTE-008 通过：600 mA 的换层点有 2 个过孔', () => {
  expectStatus(viaBoard([via('VCC', 800, 700), via('VCC', 840, 700)]), 'WL-RTE-008', 'pass');
});
test('WL-RTE-008 不通过：600 mA 的换层点只有 1 个过孔', () => {
  expectStatus(viaBoard([via('VCC', 800, 700)]), 'WL-RTE-008', 'fail');
});

// ---------------------------------------------------------------- WL-RTE-009
const padEntry = (w) => makeBoard({ parts: [R('R1', 500, 500)], tracks: [track('VCC', [[470, 500], [200, 500]], w)] });
test('WL-RTE-009 通过：20 mil 走线进入 30 mil 宽的焊盘', () => {
  expectStatus(padEntry(20), 'WL-RTE-009', 'pass');
});
test('WL-RTE-009 不通过：40 mil 走线进入 30 mil 宽的焊盘', () => {
  expectStatus(padEntry(40), 'WL-RTE-009', 'fail');
});

// ---------------------------------------------------------------- WL-RTE-010
test('WL-RTE-010 通过：拐角用两段 135° 的 45° 倒角', () => {
  expectStatus(makeBoard({ tracks: [track('VCC', [[100, 100], [300, 100], [350, 150], [350, 400]])] }), 'WL-RTE-010', 'pass');
});
test('WL-RTE-010 不通过：90° 直角拐角', () => {
  const r = expectStatus(makeBoard({ tracks: [track('VCC', [[100, 100], [300, 100], [300, 400]])] }), 'WL-RTE-010', 'fail');
  assert.match(r.evidence.join('\n'), /90° 直角拐点 1 个/);
});
test('WL-RTE-010 不通过：锐角单独列出', () => {
  const r = expectStatus(makeBoard({ tracks: [track('VCC', [[100, 100], [300, 100], [150, 200]])] }), 'WL-RTE-010', 'fail');
  assert.match(r.evidence.join('\n'), /锐角拐点 1 个/);
});
test('WL-RTE-010 豁免：拐点落在同网络焊盘的铜内', () => {
  // R1.1（VCC）焊盘 X 455–485、Y 483–517；拐点 (470, 510) 在焊盘内
  const b = makeBoard({ parts: [R('R1', 500, 500)], tracks: [track('VCC', [[470, 500], [470, 510], [200, 510]])] });
  const r = expectStatus(b, 'WL-RTE-010', 'pass');
  assert.match(r.evidence.join('\n'), /豁免.*1 个/);
});
test('WL-RTE-010 T 形分叉（三条线段相接）不算拐点', () => {
  const b = makeBoard({ tracks: [track('VCC', [[100, 100], [300, 100]]), track('VCC', [[300, 100], [500, 100]]), track('VCC', [[300, 100], [300, 300]])] });
  expectStatus(b, 'WL-RTE-010', 'pass');
});

// ---------------------------------------------------------------- WL-RTE-012
const centres = [[100, 100], [300, 100], [500, 100], [100, 300], [300, 300], [500, 300]];
test('WL-RTE-012 通过：600 × 400 mil 的空板，6 个空白格各有一个 GND 过孔', () => {
  expectStatus(makeBoard({ width: 600, height: 400, powers: { GND: 'down' }, vias: centres.map(([x, y]) => via('GND', x, y)) }), 'WL-RTE-012', 'pass');
});
test('WL-RTE-012 不通过：空白格里没有 GND 过孔', () => {
  const r = expectStatus(makeBoard({ width: 600, height: 400, powers: { GND: 'down' }, vias: centres.slice(0, 4).map(([x, y]) => via('GND', x, y)) }), 'WL-RTE-012', 'fail');
  assert.match(r.evidence.join('\n'), /2 个空白格里没有 GND 过孔/);
});
test('WL-RTE-012 天线净空区内的格子不要求打过孔', () => {
  const ko = { id: 'ant', kind: 'antenna', rect: [0, 200, 600, 400], layers: 'all' };
  const b = makeBoard({ width: 600, height: 400, powers: { GND: 'down' }, vias: centres.slice(0, 3).map(([x, y]) => via('GND', x, y)), meta: { layout: { keepouts: [ko] } } });
  expectStatus(b, 'WL-RTE-012', 'pass');
});

// ---------------------------------------------------------------- WL-RTE-013
const pourBoard = (current, pours) => makeBoard({ parts: [R('R1', 300, 700)], meta: { current_mA: current, ...(pours ? { layout: { pours } } : {}) } });
test('WL-RTE-013 通过：1.5 A 的 VCC 在顶层铺铜，最窄处 40 mil ≥ IPC-2221 20.69 mil', () => {
  const r = expectStatus(pourBoard(1500, [{ net: 'VCC', layers: [1], outline: [100, 100, 900, 600], neck_mil: 40 }]), 'WL-RTE-013', 'pass');
  assert.equal(r.severity, 'should');
});
test('WL-RTE-013 不通过：1.5 A 的电源网络没有声明铺铜', () => {
  expectStatus(pourBoard(1500), 'WL-RTE-013', 'fail');
});
test('WL-RTE-013 不通过：两层板把电源铺铜放进底层，会切断底层的地', () => {
  expectStatus(pourBoard(1500, [{ net: 'VCC', layers: [2], outline: [100, 100, 900, 600], neck_mil: 40 }]), 'WL-RTE-013', 'fail');
});
test('WL-RTE-013 电流 < 1 A 时降为 advisory；没有铺铜时不适用', () => {
  const r = lintRule(pourBoard(500), 'WL-RTE-013');
  assert.equal(r.status, 'na');
  assert.equal(r.severity, 'advisory');
  assert.equal(r.severityDeclared, 'should');
});

// ---------------------------------------------------------------- WL-RTE-014
test('WL-RTE-014 通过：横平竖直与拐角 ≤ 50 mil 的 45° 短倒角', () => {
  // 45° 倒角 (300,100)→(335,135) 长度 35√2 = 49.5 mil ≤ 50 mil
  const b = makeBoard({ tracks: [track('VCC', [[100, 100], [300, 100], [335, 135], [335, 400]])] });
  const r = expectStatus(b, 'WL-RTE-014', 'pass');
  assert.match(r.evidence.join('\n'), /45° 斜线 1 段.*最长 49\.5 mil/);
  assert.equal(r.fix, null);
  expectStatus(b, 'WL-RTE-010', 'pass');
});

test('WL-RTE-014 触发：45° 斜线 > 50 mil（含共线拆段合并）不通过，证据含网络、层、起止坐标与长度', () => {
  // 共线拆成两段 (100,100)→(140,140)→(200,200)，合并后 141.4 mil > 50 mil
  const b = makeBoard({ tracks: [track('VCC', [[100, 100], [140, 140], [200, 200]], 12, 1)] });
  const r = expectStatus(b, 'WL-RTE-014', 'fail');
  const text = r.evidence.join('\n');
  assert.match(text, /VCC 层 1 \(100\.0, 100\.0\)→\(200\.0, 200\.0\) 长度 141\.4 mil/);
  assert.equal(r.fix, '改成横平竖直，只在拐角处保留 ≤ 50 mil 的 45° 倒角');
});

test('WL-RTE-014 触发：非 45° 任意角度斜线即使短于 50 mil 也一律不通过，且不与 WL-RTE-010 重复计分', () => {
  // 水平段接 26.6° 任意角度短斜线（拐角 153.4° > 91°，WL-RTE-010 通过，WL-RTE-014 不通过）
  const b = makeBoard({ tracks: [track('SIG', [[100, 100], [200, 100], [230, 115]], 10, 1)] });
  const r14 = expectStatus(b, 'WL-RTE-014', 'fail');
  assert.match(r14.evidence.join('\n'), /非 45° 任意角度斜线 1 段/);
  assert.match(r14.evidence.join('\n'), /SIG 层 1 \(200\.0, 100\.0\)→\(230\.0, 115\.0\) 长度 33\.5 mil/);
  expectStatus(b, 'WL-RTE-010', 'pass');
});

test('WL-RTE-014 豁免：从同网络焊盘引出的第一段且整段离焊盘边缘 ≤ 30 mil 豁免；超出 30 mil、中间段或任意角度不豁免', () => {
  // R1.1（VCC）在 (470, 500)，焊盘矩形 X 455–485、Y 483–517
  // 设 diagMax = 20 mil，使 28.3 mil 的 45° 引出段超过 diagMax，用来检验豁免生效
  const leadOk = makeBoard({
    parts: [R('R1', 500, 500)],
    tracks: [track('VCC', [[470, 500], [450, 480], [300, 480]], 10, 1)],
    meta: { layout: { diagMax: 20 } }
  });
  const rOk = expectStatus(leadOk, 'WL-RTE-014', 'pass');
  assert.match(rOk.evidence.join('\n'), /豁免：从焊盘引出的第一段且整段离同网络焊盘边缘 ≤ 30 mil——1 段（VCC 层 1.*R1\.1）/);

  // 超出 30 mil：另一端 (420, 450) 距焊盘边缘 hypot(35, 33) = 48.1 mil > 30 mil，不豁免
  const leadFar = makeBoard({
    parts: [R('R1', 500, 500)],
    tracks: [track('VCC', [[470, 500], [420, 450], [300, 450]], 10, 1)],
    meta: { layout: { diagMax: 20 } }
  });
  expectStatus(leadFar, 'WL-RTE-014', 'fail');

  // 中间段（前后都离开焊盘，不是引出第一段）：不豁免
  const midSeg = makeBoard({
    parts: [R('R1', 500, 500)],
    tracks: [track('VCC', [[600, 500], [470, 500], [450, 480], [300, 480]], 10, 1)],
    meta: { layout: { diagMax: 20 } }
  });
  expectStatus(midSeg, 'WL-RTE-014', 'fail');

  // 非 45° 任意角度即使紧贴焊盘引出也不豁免
  const non45Lead = makeBoard({
    parts: [R('R1', 500, 500)],
    tracks: [track('VCC', [[470, 500], [450, 490], [300, 490]], 10, 1)]
  });
  expectStatus(non45Lead, 'WL-RTE-014', 'fail');
});

test('WL-RTE-014 diagMax 覆盖：meta.layout.diagMax 和 diagMax_mil 可以覆盖默认 50 mil', () => {
  // 70.7 mil 的 45° 斜线：默认 50 mil 不通过，diagMax = 80（以及 diagMax_mil = 80）通过
  const seg70 = [track('VCC', [[100, 100], [200, 100], [250, 150], [250, 300]], 10, 1)];
  expectStatus(makeBoard({ tracks: seg70 }), 'WL-RTE-014', 'fail');
  const r80 = expectStatus(makeBoard({ tracks: seg70, meta: { layout: { diagMax: 80 } } }), 'WL-RTE-014', 'pass');
  assert.match(r80.evidence.join('\n'), /diagMax = 80 mil（meta\.layout\.diagMax）/);
  const r80m = expectStatus(makeBoard({ tracks: seg70, meta: { layout: { diagMax_mil: 80 } } }), 'WL-RTE-014', 'pass');
  assert.match(r80m.evidence.join('\n'), /diagMax = 80 mil（meta\.layout\.diagMax_mil）/);

  // 35.4 mil 的 45° 斜线：默认 50 mil 通过，diagMax = 30 不通过且 fix 同步反映 30 mil
  const seg35 = [track('VCC', [[100, 100], [200, 100], [225, 125], [225, 300]], 10, 1)];
  expectStatus(makeBoard({ tracks: seg35 }), 'WL-RTE-014', 'pass');
  const r30 = expectStatus(makeBoard({ tracks: seg35, meta: { layout: { diagMax: 30 } } }), 'WL-RTE-014', 'fail');
  assert.equal(r30.fix, '改成横平竖直，只在拐角处保留 ≤ 30 mil 的 45° 倒角');
});

// ---------------------------------------------------------------- WL-RTE-015
test('WL-RTE-015 触发：同一网络两个过孔之间底层跳线 ≤ 300 mil 判不通过，证据含网络、过孔坐标和长度', () => {
  const b = makeBoard({
    parts: [R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }), R('R2', 900, 500, { 1: 'SIG', 2: 'GND' })],
    tracks: [
      track('SIG', [[170, 500], [400, 500]], 10, 1),
      track('SIG', [[400, 500], [520, 500]], 10, 2),
      track('SIG', [[520, 500], [870, 500]], 10, 1)
    ],
    vias: [via('SIG', 400, 500), via('SIG', 520, 500)]
  });
  const r = expectStatus(b, 'WL-RTE-015', 'fail');
  assert.equal(r.priority, 'P3');
  assert.equal(r.severity, 'should');
  const txt = r.evidence.join('\n');
  assert.match(txt, /SIG：过孔 \(400\.0, 500\.0\) ↔ \(520\.0, 500\.0\)，层 2 跳线长度 120\.0 mil/);
  assert.match(txt, /jumpMax = 300 mil（WishBoard 默认值，待校准）/);
  assert.equal(r.fix, '检查能否在同一层绕过去');
  const [on] = runLint({ ...b, rulesDoc: RULES, only: [r.id], assist: true }).results;
  assert.deepEqual(on, { ...r, fix: r.fix + '；可用 wish route --explain 对比' });
});

test('WL-RTE-015 通过：无换层过孔、或底层跨层段 > 300 mil、或大电流换层点并联过孔不误判', () => {
  // 同层无过孔
  const single = makeBoard({
    parts: [R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }), R('R2', 900, 500, { 1: 'SIG', 2: 'GND' })],
    tracks: [track('SIG', [[170, 500], [870, 500]], 10, 1)]
  });
  expectStatus(single, 'WL-RTE-015', 'pass');

  // 底层跨层走线 380 mil > 300 mil
  const longRun = makeBoard({
    parts: [R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }), R('R2', 1100, 500, { 1: 'SIG', 2: 'GND' })],
    tracks: [
      track('SIG', [[170, 500], [350, 500]], 10, 1),
      track('SIG', [[350, 500], [730, 500]], 10, 2),
      track('SIG', [[730, 500], [1070, 500]], 10, 1)
    ],
    vias: [via('SIG', 350, 500), via('SIG', 730, 500)]
  });
  expectStatus(longRun, 'WL-RTE-015', 'pass');

  // 大电流换层点每端 2 个并联过孔（相距 35 mil，主层直连）+ 底层 380 mil：并联过孔归为一簇，不误判为 35 mil 短跳线
  const parallel = makeBoard({
    parts: [R('R1', 200, 500, { 1: 'PWR', 2: 'GND' }), R('R2', 1100, 500, { 1: 'PWR', 2: 'GND' })],
    tracks: [
      track('PWR', [[170, 500], [350, 500], [350, 535]], 20, 1),
      track('PWR', [[350, 535], [350, 500], [730, 500], [730, 535]], 20, 2),
      track('PWR', [[730, 535], [730, 500], [1070, 500]], 20, 1)
    ],
    vias: [via('PWR', 350, 500), via('PWR', 350, 535), via('PWR', 730, 500), via('PWR', 730, 535)]
  });
  expectStatus(parallel, 'WL-RTE-015', 'pass');
});

test('WL-RTE-015 豁免：GND 扇出/缝合过孔、导热过孔、穿越禁布区与安装孔禁布圆', () => {
  // 1. GND 扇出与缝合过孔（即使底层连着 80 mil 也不算信号短跳线）
  const gndBoard = makeBoard({
    parts: [R('R1', 300, 500), R('R2', 500, 500)],
    tracks: [track('GND', [[330, 500], [330, 560]], 12, 1), track('GND', [[330, 560], [410, 560]], 12, 2)],
    vias: [via('GND', 330, 560), via('GND', 410, 560), via('GND', 800, 800)]
  });
  const rGnd = expectStatus(gndBoard, 'WL-RTE-015', 'pass');
  assert.match(rGnd.evidence.join('\n'), /GND 扇出\/缝合过孔 3 个/);

  // 2. 外露焊盘内导热过孔（非 GND 网络的散热焊盘导热过孔同样豁免）
  const thermal = makeBoard({
    parts: [{ id: 'U1', fp: 'SOIC8_EP', at: [500, 500, 0], pins: { 1: 'VCC', 9: 'VIN_EP' } }],
    tracks: [track('VIN_EP', [[480, 500], [520, 500]], 12, 1), track('VIN_EP', [[480, 500], [520, 500]], 12, 2)],
    vias: [via('VIN_EP', 480, 500), via('VIN_EP', 520, 500)]
  });
  const rThm = expectStatus(thermal, 'WL-RTE-015', 'pass');
  assert.match(rThm.evidence.join('\n'), /导热过孔 2 个/);

  // 3. 穿越顶层禁布区的必要换层
  const koCross = makeBoard({
    parts: [R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }), R('R2', 900, 500, { 1: 'SIG', 2: 'GND' })],
    tracks: [
      track('SIG', [[170, 500], [400, 500]], 10, 1),
      track('SIG', [[400, 500], [540, 500]], 10, 2),
      track('SIG', [[540, 500], [870, 500]], 10, 1)
    ],
    vias: [via('SIG', 400, 500), via('SIG', 540, 500)],
    meta: { layout: { keepouts: [{ id: 'K_TOP', kind: 'mechanical', rect: [440, 420, 500, 580], layers: [1], prohibit: ['TRACK'], reason: '顶层屏蔽罩墙' }] } }
  });
  const rKo = expectStatus(koCross, 'WL-RTE-015', 'pass');
  assert.match(rKo.evidence.join('\n'), /穿越禁布区 K_TOP/);

  // 4. 穿越安装孔禁布圆的必要换层
  const holeCross = makeBoard({
    parts: [
      R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }),
      R('R2', 900, 500, { 1: 'SIG', 2: 'GND' }),
      { id: 'H1', fp: holeFootprint(240, mm2mil(2.7)), at: [500, 500, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      track('SIG', [[170, 500], [380, 500]], 10, 1),
      track('SIG', [[380, 500], [620, 500]], 10, 2),
      track('SIG', [[620, 500], [870, 500]], 10, 1)
    ],
    vias: [via('SIG', 380, 500), via('SIG', 620, 500)]
  });
  const rHole = expectStatus(holeCross, 'WL-RTE-015', 'pass');
  assert.match(rHole.evidence.join('\n'), /穿越安装孔 H1 禁布圆/);
});

test('WL-RTE-015 jumpMax 覆盖：meta.layout.jumpMax 和 jumpMax_mil 可覆盖默认 300 mil', () => {
  const mkJump = (len, layout = {}) => makeBoard({
    parts: [R('R1', 200, 500, { 1: 'SIG', 2: 'GND' }), R('R2', 1100, 500, { 1: 'SIG', 2: 'GND' })],
    tracks: [
      track('SIG', [[170, 500], [350, 500]], 10, 1),
      track('SIG', [[350, 500], [350 + len, 500]], 10, 2),
      track('SIG', [[350 + len, 500], [1070, 500]], 10, 1)
    ],
    vias: [via('SIG', 350, 500), via('SIG', 350 + len, 500)],
    meta: { layout }
  });
  // 200 mil：默认 300 mil 触发；jumpMax = 150 通过
  expectStatus(mkJump(200), 'WL-RTE-015', 'fail');
  const r150 = expectStatus(mkJump(200, { jumpMax: 150 }), 'WL-RTE-015', 'pass');
  assert.match(r150.evidence.join('\n'), /jumpMax = 150 mil（meta\.layout\.jumpMax）/);
  // 350 mil：默认 300 mil 通过；jumpMax_mil = 400 触发
  expectStatus(mkJump(350), 'WL-RTE-015', 'pass');
  const r400 = expectStatus(mkJump(350, { jumpMax_mil: 400 }), 'WL-RTE-015', 'fail');
  assert.match(r400.evidence.join('\n'), /jumpMax = 400 mil（meta\.layout\.jumpMax_mil）/);
});
