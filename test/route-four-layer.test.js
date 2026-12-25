import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, track, via, expectStatus, lintRule } from './helpers.js';
import { defaultPours } from '../src/geom/layers.js';
import { routesHash } from '../tools/routes-hash.js';
import { routeDesign, editRoutes } from '../src/route/index.js';
import { checkRoutePlan } from '../src/route/plan.js';
import { stitchGroundVias } from '../src/route/stitch.js';
import { looseGround } from '../src/route/plane.js';
import { buildContext } from '../src/lint/context.js';
import { measureRouting } from '../src/metrics/routing.js';

/** 四层板：内层1 铺地，内层2 铺 inner16.net；tracks 说明内层2 能不能走信号线。 */
function fourLayers(board, { net = 'VCC', tracks = false } = {}) {
  const d = board.design;
  d.board.layers = 4;
  d.board.inner = { 15: { net: 'GND', tracks: false }, 16: { net, tracks } };
  d.meta.layout = { ...d.meta.layout, pours: defaultPours(d, 'GND') };
  return board;
}
const r0603 = (id, at, a, b) => ({ id, fp: 'R0603', at, pins: { 1: a, 2: b } });
const tp = (id, x, y, net) => ({ id, fp: 'TP', at: [x, y, 0], pins: { 1: net } });
const route = (b, opts) => routeDesign(b.design, b.geometry, opts);
/** 一道从下到上、禁止走线的墙，只留指定的层能过。 */
const wall = (layers) => ({ layout: { keepouts: [{ kind: 'mechanical', rect: [380, 0, 420, 600], layers, prohibit: ['TRACK'], reason: '测试墙' }] } });
const twoPoints = (meta = {}) => makeBoard({ width: 800, height: 600, powers: { GND: 'down' }, meta, parts: [tp('T1', 200, 300, 'N'), tp('T2', 600, 300, 'N')] });

test('内层电源：贴片脚就近打孔接整层铜，去耦电容和电源脚先直连再共用一个孔', () => {
  const b = fourLayers(makeBoard({ width: 1600, height: 800, parts: [
    { id: 'U1', ic: 'MCU', fp: 'SOIC8', at: [500, 400, 0], pins: { 1: 'VCC', 4: 'GND', 5: 'S1', 8: 'S2' } },
    r0603('C1', [330, 475, 180], 'VCC', 'GND'),
    r0603('R1', [1200, 300, 0], 'S1', 'VCC'), r0603('R2', [1200, 500, 0], 'S2', 'VCC')] }));
  const r = route(b, { stitch: true });
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.deepEqual([r.report.stats.drc_errors, r.report.stats.unconnected.length], [0, 0]);
  const m = r.report.metrics;
  assert.equal(m.vias.nonGnd, 0, '接内层的孔不算信号换层');
  assert.equal(m.vias.plane, 3, 'C1 和 U1 共用一个，R1、R2 各一个');
  assert.ok(r.design.pcb.tracks.every((t) => t.layer <= 2));
});

test('打不下孔的电源脚退回拉线，不断网', () => {
  // T1 下面整片是别的网络的粗线，通孔打不下去
  const tracks = Array.from({ length: 11 }, (_, i) => track('X', [[20, 300 + i * 20], [450, 300 + i * 20]], 20, 2));
  const b = fourLayers(makeBoard({ width: 1000, height: 800, tracks, parts: [tp('T1', 250, 400, 'VCC'), tp('T2', 800, 400, 'VCC')] }));
  const r = route(b);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(r.report.stats.unconnected.length, 0);
});

test('接地焊盘旁边打不下孔、又被信号线围死时，让信号线绕开，把地引到能打孔的地方', () => {
  // T3 三面是手工线，下面不许有铜，唯一的出口被 T1-T2 的直线挡着。
  const b = fourLayers(makeBoard({ width: 1000, height: 600, powers: { GND: 'down' },
    parts: [tp('T1', 530, 450, 'N'), tp('T2', 530, 150, 'N'), tp('T3', 400, 300, 'GND'), tp('T4', 800, 300, 'GND')],
    tracks: [track('W', [[520, 360], [340, 360], [340, 240], [520, 240]])],
    meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [330, 230, 530, 370], layers: [2], prohibit: ['COPPER', 'TRACK', 'VIA'], reason: '测试' }] } } }));
  const loose = (d) => looseGround(d, b.geometry, buildContext({ design: d, geometry: b.geometry }), 'GND').length;
  const before = route(b, { stitch: true, fanout: false }), r = route(b, { stitch: true });
  assert.equal(loose(before.design), 1);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.deepEqual([loose(r.design), r.report.stats.drc_errors, r.report.stats.unconnected.length], [0, 0, 0]);
});

/** 两道手工线夹着左边的接地脚，只在 x=520 开口，N 的直线正好挡在口上；noVia 是底层不许有铜的地方。 */
function pocket(parts, half, noVia = [], walls = []) {
  const ban = (rect, layers, prohibit) => ({ kind: 'mechanical', rect, layers, prohibit, reason: '测试' });
  const b = fourLayers(makeBoard({ width: 1000, height: 600, powers: { GND: 'down' },
    parts: [tp('T1', 530, 450, 'N'), tp('T2', 530, 150, 'N'), tp('T9', 800, 300, 'GND'), ...parts],
    tracks: [[[20, 300 + half], [520, 300 + half]], [[20, 300 - half], [520, 300 - half]], ...walls].map((p) => track('W', p)),
    meta: { layout: { keepouts: [ban([20, 300 - half, 520, 300 + half], [1], ['POUR']), ...[[0, 230, 535, 370], ...noVia].map((r) => ban(r, [2], ['COPPER', 'VIA']))] } } }));
  const r = route(b, { stitch: true, layers: { N: [1], M: [1] } });
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(looseGround(r.design, b.geometry, buildContext({ design: r.design, geometry: b.geometry }), 'GND').length, 0, r.report.notes.join());
  assert.deepEqual([r.report.stats.drc_errors, r.report.stats.unconnected.length], [0, 0]);
  return r;
}

test('几个接地脚只有同一处能打孔时共用一个孔，不重叠着打', () => {
  const r = pocket([tp('T3', 400, 350, 'GND'), tp('T4', 300, 250, 'GND')], 90, [[565, 200, 760, 400], [535, 200, 565, 285], [535, 315, 565, 400]]);
  assert.equal(r.design.pcb.vias.filter((v) => v.net === 'GND' && Math.hypot(v.at[0] - 550, v.at[1] - 300) < 24).length, 1);
});

test('给接地脚让路的线自己也要别的线让路时，接着让', () => {
  pocket([tp('T3', 400, 300, 'GND'), tp('T5', 590, 480, 'M'), tp('T6', 590, 120, 'M')], 45, [], [[[640, 20], [640, 580]]]);
});

test('布线绕开别的网络的填充块，留够间距', () => {
  const b = twoPoints();
  b.design.pcb.fills = [{ net: 'P', layer: 1, points: [[380, 250], [420, 250], [420, 305], [380, 305]] }];
  const r = route(b, { nets: ['N'], params: { maxNegotiate: 0 } });
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(r.report.stats.drc_errors, 0);
});

test('只有开放了走线的内层才用来布线', () => {
  const meta = wall([1, 2]);
  assert.equal(route(fourLayers(twoPoints(meta), { net: null })).ok, false);
  const r = route(fourLayers(twoPoints(meta), { net: null, tracks: true }));
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.ok(r.design.pcb.tracks.some((t) => t.layer === 16));
  assert.ok(measureRouting(r.design, twoPoints(meta).geometry).length.innerNonGnd_mil > 0);
});

test('手工改线能画内层、在内层布线；双层板收到内层号要报可选的层', () => {
  const edits = (d, op) => ({ version: 1, routesHash: routesHash(d), edits: [{ reason: '测试', net: 'N', ...op }] });
  const draw = { op: 'draw', layer: 15, width: 10, points: [[300, 300], [500, 300]], vias: [{ at: [300, 300] }, { at: [500, 300] }] };
  const four = fourLayers(twoPoints());
  const r = editRoutes(four.design, four.geometry, edits(four.design, draw));
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(r.design.pcb.tracks[0].layer, 15);
  const auto = editRoutes(four.design, four.geometry, edits(four.design, { op: 'route', from: 'T1.1', to: 'T2.1', layers: [1, 16], maxVias: 2 }));
  assert.ok(auto.ok, JSON.stringify(auto.report.failures));
  const two = twoPoints();
  assert.throws(() => editRoutes(two.design, two.geometry, edits(two.design, draw)), /1（顶层）、2（底层）/);
  assert.throws(() => editRoutes(two.design, two.geometry, edits(two.design, { op: 'route', from: 'T1.1', to: 'T2.1', layers: [1, 16] })), /1（顶层）、2（底层）/);
});

test('规划里的内层：双层板报错，没开放走线的内层只提醒', () => {
  const plan = { version: 1, nets: [{ net: 'N', layer: 16, reason: '测试' }] };
  const two = twoPoints(), four = fourLayers(twoPoints(), { net: null }), open = fourLayers(twoPoints(), { net: null, tracks: true });
  assert.equal(checkRoutePlan(plan, two.design, two.geometry).errors[0].code, 'BAD_LAYER');
  assert.equal(checkRoutePlan(plan, four.design, four.geometry).warnings[0].code, 'LAYER_NOT_ROUTABLE');
  const ok = checkRoutePlan(plan, open.design, open.geometry);
  assert.deepEqual([ok.ok, ok.warnings.length], [true, 0]);
});

test('缝合地孔穿过内层时避开内层走线', () => {
  const b = fourLayers(makeBoard({ width: 600, height: 600, parts: [r0603('R1', [300, 300, 0], 'A', 'GND')], tracks: [track('A', [[100, 450], [500, 450]], 60, 16)] }));
  stitchGroundVias(b.design, b.geometry);
  assert.ok(b.design.pcb.vias.length > 0);
  assert.ok(b.design.pcb.vias.every((v) => Math.abs(v.at[1] - 450) >= 30 + 12 + 10 || v.at[0] < 60 || v.at[0] > 540));
});

test('WL-RTE-005：四层板看内层整层铜有没有被切断', () => {
  const make = (tracks) => {
    const b = fourLayers(makeBoard({ width: 1000, height: 600, parts: [r0603('R1', [200, 300, 0], 'A', 'GND'), r0603('R2', [800, 300, 0], 'A', 'VCC')], tracks }));
    b.design.pcb.vias = [via('GND', 260, 380), via('VCC', 860, 380)];
    return b;
  };
  expectStatus(make([]), 'WL-RTE-005', 'pass');
  const r = expectStatus(make([track('A', [[500, 5], [500, 595]], 10, 15)]), 'WL-RTE-005', 'fail');
  assert.match(r.evidence.join(''), /内层1（GND）/);
});

test('板子默认线宽比细脚宽时，出脚那段收窄到焊盘宽度以内', () => {
  const pads = [-20, 0, 20].map((y, i) => ({ num: String(i + 1), at: [0, y], width: 40, height: 9.8, layer: 1 }));
  const fine = (id, x, pins) => ({ id, fp: { bbox: [-25, -30, 25, 30], pads }, at: [x, 300, 0], pins });
  const b = makeBoard({ width: 800, height: 600, powers: { GND: 'down' }, rules: { clearance: 6, trackWidth: 10 },
    parts: [fine('J1', 200, { 1: 'A', 2: 'B', 3: 'C' }), fine('J2', 600, { 1: 'A', 2: 'B', 3: 'C' })] });
  const r = route(b);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(r.report.stats.drc_errors, 0);
});

test('晶振下方：有内层整层地时只管器件那一面，双层板两面都管', () => {
  const make = (layer) => makeBoard({ width: 800, height: 600, tracks: [track('S', [[400, 100], [400, 500]], 10, layer)],
    meta: { layout: { keepouts: [{ kind: 'crystal', ref: 'X1', rect: [300, 215, 500, 385], layers: [1, 2], prohibit: ['COPPER'], reason: '测试' }] } },
    parts: [{ id: 'X1', ic: 'XTAL', fp: 'XTAL', at: [400, 300, 0], pins: { 1: 'XI', 2: 'GND', 3: 'XO', 4: 'GND' } }] });
  const tracksBad = (b) => /外扩框有其他网络走线/.test(lintRule(b, 'WL-SIG-006').evidence.join(''));
  assert.deepEqual([tracksBad(make(2)), tracksBad(fourLayers(make(2))), tracksBad(fourLayers(make(1)))], [true, false, true]);
});
