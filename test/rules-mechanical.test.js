// 机械类（WL-MECH-001～007）和板框类（WL-OUT-002、003）规则：每条至少一个通过、一个不通过的用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, holeFootprint, expectStatus, track, via } from './helpers.js';
import { mm2mil } from '../src/geom/index.js';
import { buildContext } from '../src/lint/context.js';

const M3_DRILL = mm2mil(3.2); // ISO 273 精密级
const holes = (od = 280, nets = 'GND') => [[160, 160], [1840, 160], [160, 1340], [1840, 1340]]
  .map(([x, y], i) => ({ id: `H${i + 1}`, fp: holeFootprint(od, M3_DRILL), at: [x, y, 0], pins: nets ? { 1: nets } : {} }));
const conn = (at, extra = {}) => ({ id: 'J1', fp: 'CONN2', at, pins: { 1: 'VCC', 2: 'GND' }, ...extra });

// ---------------------------------------------------------------- WL-MECH-001
test('WL-MECH-001 通过：连接器贴下板边，插口（按外框伸出方向推断）朝 −Y', () => {
  const r = expectStatus(makeBoard({ parts: [conn([500, 150, 0])] }), 'WL-MECH-001', 'pass');
  assert.match(r.evidence.join('\n'), /推断/);
});
test('WL-MECH-001 不通过：连接器放在板中间', () => {
  expectStatus(makeBoard({ parts: [conn([1000, 700, 0])] }), 'WL-MECH-001', 'fail');
});
test('WL-MECH-001 不通过：声明的插口朝向（+Y）与所贴的下板边相反，声明优先于推断', () => {
  const b = makeBoard({ parts: [conn([500, 150, 0])], meta: { layout: { connectors: [{ ref: 'J1', role: 'user-facing', facing: '+Y' }] } } });
  expectStatus(b, 'WL-MECH-001', 'fail');
});
test('WL-MECH-001 无法判断：外框只包住焊盘、又没有声明朝向', () => {
  const padsOnly = { bbox: [-60, -40, 60, 40], pads: [{ num: '1', at: [-40, 0], width: 40, height: 80, layer: 1 }, { num: '2', at: [40, 0], width: 40, height: 80, layer: 1 }] };
  expectStatus(makeBoard({ parts: [{ id: 'J1', fp: padsOnly, at: [500, 40, 0], pins: { 1: 'VCC', 2: 'GND' } }] }), 'WL-MECH-001', 'unknown');
});

// ---------------------------------------------------------------- WL-MECH-002
test('WL-MECH-002 通过：四角各一个 M3 安装孔（孔径 Φ3.2 mm）', () => {
  expectStatus(makeBoard({ parts: holes() }), 'WL-MECH-002', 'pass');
});
test('WL-MECH-002 不通过：板子最长边 ≥ 30 mm、有连接器，却没有安装孔', () => {
  expectStatus(makeBoard({ parts: [conn([500, 150, 0])] }), 'WL-MECH-002', 'fail');
});
test('WL-MECH-002 不通过：孔径与 M3 的 Φ3.2 mm 不符', () => {
  const parts = holes().map((h) => ({ ...h, fp: holeFootprint(280, mm2mil(2.0)) }));
  expectStatus(makeBoard({ parts }), 'WL-MECH-002', 'fail');
});

// ---------------------------------------------------------------- WL-MECH-003
test('WL-MECH-003 通过：孔心离两边 160 mil ≥ 禁布半径 118.1 mil（M3 螺钉头/铜柱 3.0 mm），禁布圆内没有东西', () => {
  expectStatus(makeBoard({ parts: holes() }), 'WL-MECH-003', 'pass');
});
test('WL-MECH-003 不通过：电阻落进 H1 的禁布圆', () => {
  const parts = [...holes(), { id: 'R1', fp: 'R0603', at: [250, 160, 0], pins: { 1: 'VCC', 2: 'GND' } }];
  expectStatus(makeBoard({ parts }), 'WL-MECH-003', 'fail');
});
test('WL-MECH-003 接地孔（默认）允许 GND 走线进入禁布圆，但不允许其他网络', () => {
  const gnd = makeBoard({ parts: holes(), tracks: [track('GND', [[100, 250], [400, 250]], 10)] });
  expectStatus(gnd, 'WL-MECH-003', 'pass');
  const vcc = makeBoard({ parts: holes(), tracks: [track('VCC', [[100, 250], [400, 250]], 10)] });
  expectStatus(vcc, 'WL-MECH-003', 'fail');
});
test('WL-MECH-003 绝缘孔（type = isolated）禁布圆内连 GND 走线也不允许', () => {
  const b = makeBoard({ parts: holes(), tracks: [track('GND', [[100, 250], [400, 250]], 10)], meta: { layout: { mounting: { type: 'isolated' } } } });
  expectStatus(b, 'WL-MECH-003', 'fail');
});
test('WL-MECH-003 没有孔时，在四角放假想的禁布圆：角上有器件就不通过', () => {
  const b = makeBoard({ parts: [{ id: 'R1', fp: 'R0603', at: [100, 100, 0], pins: { 1: 'VCC', 2: 'GND' } }] });
  const r = expectStatus(b, 'WL-MECH-003', 'fail');
  assert.match(r.evidence.join('\n'), /左下.*被占用/);
});

// ---------------------------------------------------------------- WL-MECH-004
test('WL-MECH-004 通过：走线从远离固定脚的一侧引出', () => {
  const b = makeBoard({
    parts: [conn([1000, 700, 0])],
    tracks: [track('VCC', [[960, 700], [960, 400], [500, 400]]), track('GND', [[1040, 700], [1040, 400]])]
  });
  expectStatus(b, 'WL-MECH-004', 'pass');
});
test('WL-MECH-004 正向通过：接在本连接器上的网络经由焊盘包络内转折接入自身焊盘（且距固定脚 ≥ 40 mil）', () => {
  // CONN2 在 (1000, 700)：padEnv X [850, 1150], Y [660, 870]；1=VCC 在 (960, 700)，固定脚 3/4 在 (890, 820)/(1110, 820)（矩形 y1 = 770）
  // VCC 水平段在 y = 700（距固定脚铜边 70 - 5 = 65 mil ≥ 40 mil），在焊盘包络内先走一段再折入 J1.1，应通过
  const b = makeBoard({
    parts: [conn([1000, 700, 0])],
    tracks: [track('VCC', [[700, 710], [910, 710], [960, 700]], 10)]
  });
  const r = expectStatus(b, 'WL-MECH-004', 'pass');
  assert.match(r.evidence.join('\n'), /焊盘包络内没有不接本器件的网络穿过/);
});
test('WL-MECH-004 反向不通过：不接本连接器的无关网络穿过焊盘包络（即使离固定脚 ≥ 40 mil）', () => {
  const b = makeBoard({
    parts: [conn([1000, 700, 0])],
    tracks: [track('OTHER', [[700, 680], [1300, 680]], 10)]
  });
  const r = expectStatus(b, 'WL-MECH-004', 'fail');
  assert.match(r.evidence.join('\n'), /焊盘包络.*内有不接本器件的网络穿过.*OTHER/);
});
test('WL-MECH-004 反向不通过：即使是接在本连接器上的网络，进入固定脚 40 mil 禁区仍判不通过', () => {
  const b = makeBoard({ parts: [conn([1000, 700, 0])], tracks: [track('VCC', [[960, 700], [960, 760], [1300, 760]])] });
  const r = expectStatus(b, 'WL-MECH-004', 'fail');
  assert.match(r.evidence.join('\n'), /J1\.4 5\.0 mil/);
  assert.match(r.evidence.join('\n'), /J1 不接网络的焊盘（固定脚或未用触点）3、4/);
});

// ---------------------------------------------------------------- WL-MECH-005
test('WL-MECH-005 通过：连接器在板边，插拔走廊落在板外', () => {
  expectStatus(makeBoard({ parts: [conn([500, 150, 0])] }), 'WL-MECH-005', 'pass');
});
test('WL-MECH-005 不通过：插口前方 5 mm 内有电阻', () => {
  const b = makeBoard({ parts: [conn([1000, 700, 0]), { id: 'R1', fp: 'R0603', at: [1000, 450, 0], pins: { 1: 'VCC', 2: 'GND' } }] });
  expectStatus(b, 'WL-MECH-005', 'fail');
});

// ---------------------------------------------------------------- WL-MECH-006
const sw = (at) => ({ id: 'SW1', fp: 'SW3', at, pins: { 1: 'VBAT', 2: 'VSYS' } });
test('WL-MECH-006 通过：拨动开关贴下板边，拨杆朝 −Y', () => {
  expectStatus(makeBoard({ parts: [sw([1000, 120, 0])] }), 'WL-MECH-006', 'pass');
});
test('WL-MECH-006 不通过：开关放在板中间', () => {
  expectStatus(makeBoard({ parts: [sw([1000, 700, 0])] }), 'WL-MECH-006', 'fail');
});

// ---------------------------------------------------------------- WL-MECH-007
const ring = (cx, cy, n, r = 110) => Array.from({ length: n }, (_, i) => via('GND', cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)));
test('WL-MECH-007 通过：接地孔焊盘接 GND、外径 280 mil ≥ 垫圈 7 mm，焊盘环上 8 个 GND 过孔', () => {
  expectStatus(makeBoard({ parts: [holes()[0]], vias: ring(160, 160, 8) }), 'WL-MECH-007', 'pass');
});
test('WL-MECH-007 不通过：过孔环只有 4 个', () => {
  expectStatus(makeBoard({ parts: [holes()[0]], vias: ring(160, 160, 4) }), 'WL-MECH-007', 'fail');
});
test('WL-MECH-007 不通过：焊盘没有接 GND，外径也小于垫圈', () => {
  const h = { ...holes(200, null)[0] };
  expectStatus(makeBoard({ parts: [h], vias: ring(160, 160, 8, 90) }), 'WL-MECH-007', 'fail');
});
test('WL-MECH-007 不适用：声明为绝缘孔', () => {
  expectStatus(makeBoard({ parts: [holes()[0]], meta: { layout: { mounting: { type: 'isolated' } } } }), 'WL-MECH-007', 'na');
});

// ---------------------------------------------------------------- WL-OUT-002、003
test('WL-OUT-002 通过：48 mm × 28 mm', () => {
  expectStatus(makeBoard({ width: mm2mil(48), height: mm2mil(28) }), 'WL-OUT-002', 'pass');
});
test('WL-OUT-002 不通过：1900 × 1100 mil = 48.26 × 27.94 mm', () => {
  expectStatus(makeBoard({ width: 1900, height: 1100 }), 'WL-OUT-002', 'fail');
});
test('WL-OUT-003 通过：器件离板边 ≥ 40 mil，板边连接器豁免', () => {
  const b = makeBoard({ parts: [conn([500, 150, 0]), { id: 'R1', fp: 'R0603', at: [1000, 500, 0], pins: { 1: 'VCC', 2: 'GND' } }] });
  expectStatus(b, 'WL-OUT-003', 'pass');
});
test('WL-OUT-003 不通过：电阻外框离下板边 25 mil', () => {
  expectStatus(makeBoard({ parts: [{ id: 'R1', fp: 'R0603', at: [500, 50, 0], pins: { 1: 'VCC', 2: 'GND' } }] }), 'WL-OUT-003', 'fail');
});

function lever(y, tipMil = 195.945) {
  const overhang = { part: '拨杆', tipMil, bodyMil: 86.614, minMm: 1, maxInsetMm: 0.2 };
  const connectors = [{ ref: 'SW1', role: 'user-facing', facing: '-Y', overhang }];
  return makeBoard({ parts: [sw([500, y, 0])], meta: { layout: { connectors } } });
}
test('WL-MECH-008：拨杆缩在板内', () => expectStatus(lever(200), 'WL-MECH-008', 'fail'));
test('WL-MECH-008：恰好伸出 1 mm', () => expectStatus(lever(90, 90 + mm2mil(1)), 'WL-MECH-008', 'pass'));
test('WL-MECH-008：本体出板或内缩超过 0.2 mm', () => {
  for (const y of [85, 95]) expectStatus(lever(y), 'WL-MECH-008', 'fail');
});
test('WL-OUT-003：拨杆可以出板，铜不能贴边', () => {
  expectStatus(lever(35), 'WL-OUT-003', 'fail');
});

// ---------------------------------------------------------------- 分级（作者确认 2026-12-12：must = 功能缺陷）
test('WL-MECH-002 分级：Φ3.0 mm（作者实物验证）和 Φ3.4 mm 都在 M3 的可接受范围内', () => {
  for (const d of [3.0, 3.2, 3.4]) {
    const parts = holes().map((h) => ({ ...h, fp: holeFootprint(280, mm2mil(d)) }));
    expectStatus(makeBoard({ parts }), 'WL-MECH-002', 'pass');
  }
});
test('WL-MECH-002 分级：孔径超出范围只是 should；完全没有安装孔才是 must', () => {
  const parts = holes().map((h) => ({ ...h, fp: holeFootprint(280, mm2mil(2.0)) }));
  const small = expectStatus(makeBoard({ parts }), 'WL-MECH-002', 'fail');
  assert.equal(small.severity, 'should');
  assert.equal(small.severityDeclared, 'must');
  const none = expectStatus(makeBoard({ parts: [conn([500, 150, 0])] }), 'WL-MECH-002', 'fail');
  assert.equal(none.severity, 'must');
});
test('WL-MECH-002 分级：孔数不足（只有 1 个、没有声明数量）是 should', () => {
  const r = expectStatus(makeBoard({ parts: [holes()[0]] }), 'WL-MECH-002', 'fail');
  assert.equal(r.severity, 'should');
});
test('WL-MECH-003 分级：禁布圆内有其他网络的走线是 must', () => {
  const r = expectStatus(makeBoard({ parts: holes(), tracks: [track('VCC', [[100, 250], [400, 250]], 10)] }), 'WL-MECH-003', 'fail');
  assert.equal(r.severity, 'must');
});
test('WL-MECH-003 分级：禁布圆内有其他网络的焊盘是 must（GND 焊盘不是）', () => {
  const tp = (net) => ({ id: 'TP1', fp: 'TP', at: [230, 160, 0], pins: { 1: net } });
  const bad = expectStatus(makeBoard({ parts: [...holes(), tp('VCC')] }), 'WL-MECH-003', 'fail');
  assert.equal(bad.severity, 'must');
  assert.match(bad.evidence.join('\n'), /焊盘 TP1\.1（VCC）/);
  // GND 焊盘允许进入；测试点的外框在圆内，只算 should
  const gnd = expectStatus(makeBoard({ parts: [...holes(), tp('GND')] }), 'WL-MECH-003', 'fail');
  assert.equal(gnd.severity, 'should');
  assert.doesNotMatch(gnd.evidence.join('\n'), /非 GND 铜：/);
});
test('WL-MECH-003 分级：螺钉头伸出板外（孔心到板边 < 禁布半径）只是 should', () => {
  const parts = holes().map((h, i) => (i === 0 ? { ...h, at: [80, 160, 0] } : h));
  const r = expectStatus(makeBoard({ parts }), 'WL-MECH-003', 'fail');
  assert.equal(r.severity, 'should');
  assert.match(r.evidence.join('\n'), /螺钉头伸出板外/);
});
test('WL-MECH-003 分级：绝缘孔里的 GND 铜是 should，不是 must', () => {
  const b = makeBoard({ parts: holes(), tracks: [track('GND', [[100, 250], [400, 250]], 10)], meta: { layout: { mounting: { type: 'isolated' } } } });
  const r = expectStatus(b, 'WL-MECH-003', 'fail');
  assert.equal(r.severity, 'should');
});
test('WL-MECH-003 垫圈：默认不带垫圈（E14），声明 washer: true 才按垫圈外径 7 mm 算禁布半径', () => {
  const tracks = [track('VCC', [[100, 300], [400, 300]], 10)]; // 距 H1 孔心 140 mil：在 149.6 mil 内、在 118.1 mil 外
  const noWasher = expectStatus(makeBoard({ parts: holes(), tracks }), 'WL-MECH-003', 'pass');
  assert.match(noWasher.evidence.join('\n'), /不带垫圈（默认；作者经验 E14/);
  const washer = makeBoard({ parts: holes(), tracks, meta: { layout: { mounting: { washer: true } } } });
  const r = expectStatus(washer, 'WL-MECH-003', 'fail');
  assert.match(r.evidence.join('\n'), /带平垫圈/);
});
test('WL-MECH-003 来源：导入器按孔径推断的螺钉规格在证据里标出', () => {
  const b = makeBoard({ parts: holes(), meta: { layout: { mounting: { screw: 'M3', screwSource: '按孔径推断' } } } });
  assert.match(expectStatus(b, 'WL-MECH-003', 'pass').evidence.join('\n'), /按孔径推断/);
});

// ---------------------------------------------------------------- header 类（排针、板对板插针）
const HDR_FP = { bbox: [-60, -210, 60, 210], pads: [-150, -50, 50, 150].map((y, i) => ({ num: String(i + 1), at: [0, y], width: 80, height: 80, layer: 12, hole: 40 })) };
const hdr = (ic, at = [50, 700, 0]) => ({ id: 'H1', fp: HDR_FP, ic, at, pins: { 1: 'VCC', 2: 'GND', 3: 'SDA', 4: 'SCL' } });
test('header：HDR 型号 + 2.54 mm 通孔间距的器件归为 header，豁免 WL-OUT-003 的板边距离，但不算连接器', () => {
  const b = makeBoard({ parts: [hdr('HDR-M_2.54_1x4P_1'), { id: 'R1', fp: 'R0603', at: [1000, 500, 0], pins: { 1: 'VCC', 2: 'GND' } }] });
  const ctx = buildContext(b);
  assert.equal(ctx.parts.get('H1').kind, 'header');
  expectStatus(b, 'WL-OUT-003', 'pass');
  // 不进入对外连接器的规则（WL-MECH-001、004 对 header 不适用）
  expectStatus(b, 'WL-MECH-001', 'na');
  expectStatus(b, 'WL-MECH-004', 'na');
});
test('header：型号不像排针，或间距不是 2.54 mm，不推断为 header（WL-OUT-003 仍然检查）', () => {
  const plain = makeBoard({ parts: [hdr('TEST_H1')] });
  assert.equal(buildContext(plain).parts.get('H1').kind, 'other');
  expectStatus(plain, 'WL-OUT-003', 'fail');
  const wide = { ...HDR_FP, pads: HDR_FP.pads.map((p) => ({ ...p, at: [0, p.at[1] * 2] })) };
  const b = makeBoard({ parts: [{ ...hdr('HDR-M_5.08_1x4P_1'), fp: wide }] });
  assert.equal(buildContext(b).parts.get('H1').kind, 'other');
});
test('header：没有 geometry 时不推断', () => {
  const b = makeBoard({ parts: [hdr('HDR-M_2.54_1x4P_1')], geometry: false });
  assert.equal(buildContext(b).parts.get('H1').kind, 'other');
});

test('开关操作侧上限 30 mil，不改变连接器的 20 mil 上限', () => {
  for (const gap of [29, 30, 31]) {
    expectStatus(makeBoard({ parts: [sw([1000, 120 + gap, 0])] }), 'WL-MECH-006', gap <= 30 ? 'pass' : 'fail');
  }
  expectStatus(makeBoard({ parts: [conn([500, 171, 0])] }), 'WL-MECH-001', 'fail');
});
