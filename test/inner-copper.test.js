import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoard, track, via, lintRule } from './helpers.js';
import { routesHash } from '../tools/routes-hash.js';
import { routeDesign, editRoutes } from '../src/route/index.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { inspect } from '../src/ui/pcb.js';
import { buildContext } from '../src/lint/context.js';
import { netGraph } from '../src/lint/netgraph.js';
import { pourRules } from '../src/route/ground.js';
import { stitchGroundVias } from '../src/route/stitch.js';
import { Space } from '../src/route/space.js';
import { resolveParams } from '../src/route/params.js';
import { compareRouting } from '../src/metrics/compare.js';
import { measureRouting } from '../src/metrics/routing.js';
import { findHotspots } from '../src/route/hotspots.js';
import { congestionMap } from '../src/metrics/congestion.js';
import { renderRouteSvg, layerStack } from '../src/route/preview.js';
import { moveParts } from '../src/ui/move.js';
import { difference } from '../src/ui/difference.js';
import { initReviewFromRouted } from '../src/route/review.js';
import { checkRoutePlan } from '../src/route/plan.js';

const outline = [0, 0, 800, 500];
function board(net = 'N', layers = [], through = false) {
  const b = makeBoard({ width: 800, height: 500, layers: 4, meta: { layout: { pours: layers.length ? [{ net, layers, outline }] : [] } },
    parts: [200, 600].map((x, i) => ({ id: 'T' + (i + 1), fp: 'TP', at: [x, 250, 0], pins: { 1: net } })) });
  if (through) for (const fp of b.geometry.footprints) Object.assign(fp.pads[0], { layer: 12, hole: 20 });
  b.design.board.inner = { 15: { net: layers.includes(15) ? net : null }, 16: { tracks: true } };
  return b;
}
const edit = ({ design, geometry }, op) => editRoutes(design, geometry, {
  version: 1, routesHash: routesHash(design), edits: [{ net: 'N', reason: '测试', ...op }]
}, { skipMetrics: true });
const cut = () => track('X', [[400, 17], [400, 483]], 10, 15);

test('四层同网多层铺铜没有孔不能跨层，网页也要显示飞线', () => {
  const { design, geometry } = board('GND', [1, 15, 2]);
  geometry.footprints[1].pads[0].layer = 2;
  assert.deepEqual(inspect(design, geometry).info.unconnected, ['GND']);
  design.pcb.vias.push(via('GND', 400, 250));
  assert.deepEqual(connectivity(design, geometry).unconnected, []);
});

for (const net of ['VCC', 'GND']) test(net + ' 内层切断后插件脚不能借整层铜相通', () => {
  const { design, geometry } = board(net, [15], true);
  design.pcb.tracks.push(cut());
  assert.deepEqual(runDrcLite(design, geometry).errors, []);
  assert.deepEqual(connectivity(design, geometry).unconnected, [net]);
  const r = routeDesign(design, geometry, { fanout: false });
  assert.equal(r.ok, false);
  assert.ok(r.report.failures.some(f => f.reason === 'plane_split'));
  assert.ok(r.design.meta.wishboard.routing.failed.includes(net));
  assert.equal(r.report.stats.nets_failed, 1);
});

test('内层切断后 lint 最短路不能穿过断口', () => {
  const b = board('VCC', [15], true);
  b.design.pcb.tracks.push(cut());
  const ctx = buildContext(b);
  assert.equal(netGraph(ctx, 'VCC').shortest(ctx.pads[0], [ctx.pads[1]]), null);
});

test('内层手工寻路和画线不能隔层连接顶面焊盘', () => {
  const b = board();
  assert.equal(edit(b, { op: 'route', layer: 16, from: 'T1.1', to: 'T2.1' }).ok, false);
  assert.equal(edit(b, { op: 'draw', layer: 16, points: ['T1.1', 'T2.1'] }).ok, false);
});

test('手工打孔检查最小环宽和孔径', () => {
  const b = board();
  for (const [diameter, drill] of [[18, 12], [24, 8]]) {
    assert.equal(edit(b, { op: 'draw', vias: [{ at: [400, 250], diameter, drill }] }).ok, false);
  }
});

test('内层不能借外层细脚豁免线宽', () => {
  const b = board();
  b.design.nets = { N: { width: 60 } };
  assert.equal(edit(b, { op: 'draw', layer: 16, width: 8, points: [[200, 250], [220, 250]] }).ok, false);
});

test('内层异网铜块挡住自动布线和贯穿孔', () => {
  const { design, geometry } = board();
  design.pcb.fills = [{ net: 'X', layer: 16, points: [[300, 100], [500, 100], [500, 400], [300, 400]] }];
  const s = new Space(design, geometry, resolveParams()), c = s.grid.cell(400 / s.grid.step, 250 / s.grid.step);
  assert.notEqual(s.via.live[c], 0);
  assert.notEqual(s.width(10).live[s.grid.off(16) + c], 0);
});

test('无地铺铜不补悬空孔，多地网只缝实际铺铜的网', () => {
  const { design, geometry } = board('GND');
  design.powers = { AGND: 'down', GND: 'down' };
  stitchGroundVias(design, geometry);
  assert.deepEqual(design.pcb.vias, []);
  design.meta.layout.pours = [{ net: 'GND', layers: [1, 2], outline }];
  stitchGroundVias(design, geometry);
  assert.ok(design.pcb.vias.length && design.pcb.vias.every(v => v.net === 'GND'));
});

test('已有贯穿孔压内层线不能报布线成功', () => {
  const { design, geometry } = board();
  design.pcb.tracks.push(track('X', [[400, 50], [400, 150]], 10, 16));
  design.pcb.vias.push(via('N', 400, 100));
  assert.equal(runDrcLite(design, geometry).byCode['DL-04'], 1);
  assert.equal(routeDesign(design, geometry).ok, false);
});

test('内层载流按 IPC 内层系数检查，外层保持原值', () => {
  const b = board('VCC', [], true);
  b.design.meta.current_mA = 1000;
  b.design.pcb.tracks = [track('VCC', [[200, 250], [600, 250]], 16, 16)];
  assert.equal(lintRule(b, 'WL-RTE-001').status, 'fail');
  b.design.pcb.tracks[0].layer = 1;
  assert.equal(lintRule(b, 'WL-RTE-001').status, 'pass');
});

test('只允许关闭的内层不能静默改走外层', () => {
  const { design, geometry } = board();
  assert.throws(() => routeDesign(design, geometry, { layers: { N: [15] } }), /N.*15/);
});

test('比较不能把内层整层铜丢失判为持平', () => {
  const { design, geometry } = board('VCC', [15], true);
  design.pcb.tracks.push(track('VCC', [[200, 250], [600, 250]]));
  const before = measureRouting(design, geometry);
  design.meta.layout.pours = [];
  assert.equal(compareRouting(before, measureRouting(design, geometry)).verdict, 'worse');
});

test('四层指标与热点按实际铺铜边界计算', () => {
  const b = board('GND', [15], true);
  b.design.meta.layout.pours[0].outline = [0, 0, 800, 350];
  b.design.pcb.tracks.push(track('X', [[400, 17], [400, 375]], 10, 15));
  assert.equal(lintRule(b, 'WL-RTE-005').status, 'fail');
  assert.ok(findHotspots(b.design, b.geometry).all.some(h => h.kind === 'plane_cut' && h.layer === 15));
});

test('贯穿孔和插件脚避开内层线，另一内层同坐标走线互不短接', () => {
  const b = board('N', [], true);
  b.design.pcb.tracks.push(track('X', [[200, 100], [200, 400]], 10, 15), track('Y', [[100, 150], [300, 150]], 10, 16));
  assert.deepEqual(runDrcLite(b.design, b.geometry).byCode, { 'DL-02': 1 });
  assert.equal(edit(b, { op: 'draw', vias: [{ at: [200, 150] }] }).ok, false);
});

test('只开放第二个内层时容量是三层', () => {
  const m = congestionMap(buildContext(board()));
  assert.equal(m.capacityTotal, 3 * m.capacityPerLayer);
});

test('未开放内层上的硬避让也必须挡住贯穿孔', () => {
  const { design, geometry } = board();
  const plan = { hardAvoidForNet: (n, l) => l === 15 ? [{ rect: { x1: 390, y1: 240, x2: 410, y2: 260 } }] : [], softAvoidForNet: () => [] };
  const s = new Space(design, geometry, resolveParams(), { plan });
  assert.equal(s.planMasksFor('N', 10).hardAvoidVia?.[s.grid.cell(80, 50)], 1);
});

test('不同地网的过孔不能替代内层地扇出', () => {
  const b = board('GND', [15]);
  b.design.powers.AGND = 'down';
  b.design.pcb.vias = [via('AGND', 260, 250), via('AGND', 660, 250)];
  assert.equal(lintRule(b, 'WL-RTE-007').status, 'fail');
});

test('底层器件沿用摆放阶段的布尔标记也能旋转', () => {
  const { design, geometry } = board();
  design.meta.wishboard = { bottomParts: { T1: true } };
  geometry.footprints[0].pads[0].layer = 2;
  const next = moveParts(inspect(design, geometry), { type: 'rotate', refs: ['T1'] });
  assert.equal(next.design.pcb.place.T1[2], 90);
  assert.equal(next.design.meta.wishboard.bottomParts.T1.angle, 270);
});

test('复查 diff 能看见原地翻面', t => {
  const { design, geometry } = board();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-side-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const other = structuredClone(design);
  other.meta.wishboard = { bottomParts: { T1: true } };
  initReviewFromRouted({ reviewDir: dir, designObj: design, geometryObj: geometry, alternatives: [{ design: other, index: 1, id: 'flip' }] });
  assert.deepEqual(difference(dir, 'v0', 'alt1', true).moved, ['T1']);
});

test('复查预览画出真实板框和内层固定铜', () => {
  const b = board();
  b.design.meta.wishboard = { import: { outlinePolygon: [[0,0],[800,0],[800,300],[700,300],[700,500],[0,500]] } };
  b.design.pcb.fills = [{ net: 'X', layer: 16, points: [[300, 100], [500, 100], [500, 400], [300, 400]] }];
  const { svg } = renderRouteSvg({ ...b, interactive: true, scale: 1, margin: 56 });
  assert.match(svg, /<polygon [^>]*fill="#eef5ea"/);
  assert.match(svg, /data-kind="fill"[^>]*data-layer="16"/);
});

test('四层板按实际铜区分岛，同网两块相接的铜也能导通', () => {
  const b = board('VCC', [15], true);
  const pours = b.design.meta.layout.pours;
  pours[0].outline = [0, 0, 400, 500];
  pours.push({ net: 'VCC', layers: [15], outline: [400, 0, 800, 500] });
  assert.deepEqual(connectivity(b.design, b.geometry).unconnected, []);
  pours[1].outline[0] = 450;
  assert.deepEqual(connectivity(b.design, b.geometry).unconnected, ['VCC']);
});

test('内层硬限制不能在未开放时降为偏好', () => {
  const { design, geometry } = board('N', [], true);
  const plan = { version: 1, nets: [{ net: 'N', layer: 15, strict: true, reason: '测试' }] };
  assert.equal(checkRoutePlan(plan, design, geometry).ok, false);
});

test('走线经过点不能放在板框缺口', () => {
  const { design, geometry } = board();
  design.meta.wishboard = { import: { outlinePolygon: [[0,0],[800,0],[800,500],[500,500],[500,350],[300,350],[300,500],[0,500]] } };
  const plan = { version: 1, nets: [{ net: 'N', layer: 16, waypoints: [[400, 450]], reason: '测试' }] };
  assert.ok(checkRoutePlan(plan, design, geometry).errors.some(e => e.code === 'POINT_OUT_OF_BOARD'));
});

test('四层走线的布通率包含不铺铜的模拟地', () => {
  const { design, geometry } = board('AGND');
  design.powers.AGND = 'down';
  assert.equal(measureRouting(design, geometry).connectivity.ratio, '0/1');
});

test('没有地焊盘也要查内层供电的芯片脚', () => {
  const b = board('VCC', [15]);
  b.design.parts[0].id = b.geometry.footprints[0].ref = 'U1';
  b.design.pcb.place.U1 = b.design.pcb.place.T1;
  assert.equal(lintRule(b, 'WL-RTE-007').status, 'fail');
});

test('补孔满足板规最小孔径和环宽', () => {
  const { design, geometry } = board('GND', [1, 15, 2]);
  design.pcb.rules = { minDrill: 14, minRing: 7 };
  stitchGroundVias(design, geometry);
  assert.ok(design.pcb.vias.length);
  assert.equal(runDrcLite(design, geometry).byCode['DL-07'], undefined);
});

test('内层同网走线和贯穿孔不能隔着整层禁铺区借道', () => {
  const { design, geometry } = board('VCC', [15]);
  design.meta.layout.keepouts = [{ rect: [380, 0, 420, 500], layers: [15], prohibit: ['POUR'] }];
  for (const x of [200,600]) {
    design.pcb.tracks.push(track('VCC', [[x, 250], [x, 330]]));
    design.pcb.vias.push(via('VCC', x, 330));
  }
  assert.deepEqual(connectivity(design, geometry).unconnected, ['VCC']);
});

test('内层自动扇出按较严格的孔径和环宽选孔', () => {
  const { design, geometry } = board('VCC', [15]);
  design.pcb.rules = { minDrill: 14, minRing: 7 };
  const r = routeDesign(design, geometry, { diagnose: false });
  assert.ok(r.ok && r.design.pcb.vias.length > 0);
  assert.ok(r.design.pcb.vias.every(v => v.drill >= 14 && v.diameter >= v.drill + 14));
});

test('四层板不能用无效层走线', () => {
  const { design, geometry } = board('N', [], true);
  design.pcb.tracks.push(track('N', [[200, 250], [600, 250]], 10, 17));
  assert.ok(runDrcLite(design, geometry).errors.some(e => /层/.test(e.text)));
});

test('四层板布线层只有一层地铜时不打悬空缝合孔', () => {
  const { design, geometry } = board('GND', [15], true);
  stitchGroundVias(design, geometry);
  assert.equal(design.pcb.vias.length, 0);
});

test('部分内层铜边界外的孔不能当成接电源的孔', () => {
  const { design, geometry } = board('VCC', [15]);
  design.meta.layout.pours[0].outline = [0, 0, 500, 500];
  design.pcb.vias.push(via('VCC', 700, 250));
  const m = measureRouting(design, geometry);
  assert.deepEqual([m.vias.plane, m.vias.nonGnd], [0, 1]);
});

test('内层电源只到半板时把外面的贴片脚引到铜区', () => {
  const { design, geometry } = board('VCC', [15]);
  design.meta.layout.pours[0].outline = [0, 0, 500, 500];
  const r = routeDesign(design, geometry);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.ok(r.design.pcb.vias.every(v => v.at[0] <= 500));
});

test('板规最小线宽高于网络声明时手工画线不能过关', () => {
  const b = board();
  b.design.nets = { N: { width: 5 } };
  b.design.pcb.rules = { trackWidth: 8, minTrack: 6 };
  assert.equal(edit(b, { op: 'draw', layer: 16, width: 5, points: [[200, 100], [600, 100]] }).ok, false);
});

test('内层禁布区在网页上只标对应的层', () => {
  const b = board();
  b.design.meta.layout.keepouts = [{ rect: [380, 0, 420, 500], layers: [15], prohibit: ['VIA'] }];
  const { svg } = renderRouteSvg({ ...b, interactive: true });
  assert.ok(svg.split('\n').some(s => s.includes('#f6e05e') && s.includes('data-layer="15"')));
});

test('同一过孔连接内层与底面，走线在过孔边缘结束也能沿线找到路径', () => {
  const b = board('N', [], true);
  b.design.pcb.tracks = [track('N', [[200, 250], [390, 250]], 10, 16), track('N', [[400, 250], [600, 250]], 10, 2)];
  b.design.pcb.vias = [via('N', 400, 250)];
  assert.deepEqual(connectivity(b.design, b.geometry).unconnected, []);
  const ctx = buildContext(b);
  assert.ok(netGraph(ctx, 'N').shortest(ctx.pads[0], [ctx.pads[1]]));
});

test('内层禁铺区的既有同网孔还需要引线接铜', () => {
  const { design, geometry } = board('VCC', [15]);
  design.meta.layout.keepouts = [{ rect: [100, 100, 300, 400], layers: [15], prohibit: ['POUR'] }];
  design.pcb.vias = [via('VCC', 200, 320)];
  design.pcb.tracks = [track('VCC', [[200, 250], [200, 320]])];
  const r = routeDesign(design, geometry);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.equal(r.report.metrics.vias.nonGnd, 1);
});

test('跨层 rip 不能用不存在的层剪掉通孔', () => {
  const { design, geometry } = board();
  delete design.board.inner;
  design.board.layers = 2;
  design.pcb.vias = [via('N', 400, 250)];
  const edits = { version: 1, routesHash: routesHash(design), edits: [{ op: 'rip', net: 'N', reason: '测试', region: [350, 200, 450, 300], layer: 15 }] };
  assert.throws(() => editRoutes(design, geometry, edits, { author: true }), /layer/);
});

test('首段重合也要检查内层线宽', () => {
  const { design, geometry } = board();
  design.pcb.rules = { minTrack: 6 };
  design.pcb.tracks.push(track('N', [[100, 100], [100, 100], [500, 100], [500, 200]], 4, 16));
  assert.equal(runDrcLite(design, geometry).byCode['DL-09'], 1);
});

test('允许地铜的禁铺区仍切断内层电源', () => {
  const b = board('VCC', [15], true);
  b.design.meta.layout.keepouts = [{ rect: [380, 0, 420, 500], layers: [15], prohibit: ['POUR'], keepGround: true }];
  assert.deepEqual(connectivity(b.design, b.geometry).unconnected, ['VCC']);
  assert.equal(measureRouting(b.design, b.geometry).planes.find(p => p.layer === 15).islands, 2);
  b.design.meta.layout.keepouts[0].rect[3] = 250;
  b.design.pcb.tracks.push(track('X', [[400, 230], [400, 483]], 10, 15));
  assert.ok(findHotspots(b.design, b.geometry).all.some(h => h.kind === 'plane_cut' && h.layer === 15));
});

test('自动布线按较高的板规最小线宽出线', () => {
  const { design, geometry } = board('N', [], true);
  design.pcb.rules = { minTrack: 12, trackWidth: 10 };
  const r = routeDesign(design, geometry, { layers: { N: [16] } });
  assert.ok(r.ok);
  assert.ok(r.design.pcb.tracks.every(t => t.width >= 12));
});

test('地脚扇出也要遵守板规最小线宽', () => {
  const { design, geometry } = board('GND', [15]);
  design.pcb.rules = { minTrack: 12, trackWidth: 10 };
  const r = routeDesign(design, geometry);
  assert.ok(r.design.pcb.tracks.length && r.design.pcb.tracks.every(t => t.width >= 12));
});

test('网页按实际声明画半板内层铜，清掉铺铜后不再显示', () => {
  const b = board('VCC', [15]);
  b.design.meta.layout.pours[0].outline = [0, 0, 400, 500];
  const draw = () => renderRouteSvg({ ...b, interactive: true, scale: 1, margin: 56 }).svg;
  assert.ok(/class="plane" data-layer="15"[^>]*width="400"/.test(draw()));
  b.design.meta.layout.pours = [];
  assert.ok(!draw().includes('class="plane"'));
  assert.equal(layerStack(b.design).find(l => l.id === 15).net, null);
});

test('双层正反面与缝合开关的布线字节保持 6d5105f 基线', () => {
  const hashes = [];
  for (const side of [1, 2]) for (const stitch of [false, true]) {
    const { design, geometry } = makeBoard({ width: 800, height: 500,
      meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline }] } },
      parts: [200, 600].map((x, i) => ({ id: 'R' + (i + 1), fp: 'R0603', at: [x, 250, 180 * i], pins: { 1: 'N', 2: 'GND' } })) });
    for (const p of geometry.footprints[1].pads) p.layer = side;
    hashes.push(routesHash(routeDesign(design, geometry, { stitch }).design));
  }
  assert.deepEqual(hashes, ['074d230d2428096c', '6c87ca3704185846', '74ea6a8f6332423e', '340f28d235dee87f']);
});

test('四层模拟地按普通线布通后无需再打地孔', () => {
  const b = board('AGND');
  b.design.powers.AGND = 'down';
  const r = routeDesign(b.design, b.geometry);
  assert.ok(r.ok);
  assert.notEqual(lintRule({ ...b, design: r.design }, 'WL-RTE-007').status, 'fail');
});

test('地铜只到半板时不能把铜区外的地孔当作已扇出', () => {
  const b = board('GND', [15]);
  b.design.meta.layout.pours[0].outline = [0, 0, 500, 500];
  const r = routeDesign(b.design, b.geometry);
  assert.ok(r.ok, JSON.stringify(r.report.failures));
  assert.ok(r.design.pcb.vias.every(v => v.at[0] <= 500));
});

test('位于内层电源铜范围外的孔不能给芯片供电', () => {
  const b = board('VCC', [15]);
  b.design.parts[0].id = b.geometry.footprints[0].ref = 'U1';
  b.design.pcb.place.U1 = b.design.pcb.place.T1;
  b.design.meta.layout.pours[0].outline = [300, 0, 800, 500];
  b.design.pcb.vias.push(via('VCC', 200, 330));
  assert.equal(lintRule(b, 'WL-RTE-007').status, 'fail');
});

test('电源铜范围外通过内层短跳线换层不能豁免', () => {
  const { design, geometry } = board('VCC', [15]);
  design.meta.layout.pours[0].outline = [0, 0, 500, 500];
  design.pcb.vias = [via('VCC', 550, 100), via('VCC', 620, 100)];
  design.pcb.tracks = [track('VCC', [[550, 100], [620, 100]], 10, 16)];
  assert.equal(measureRouting(design, geometry).shortJumpers.count, 1);
});

test('终审补地线不能借道未开放的内层', () => {
  const { design, geometry } = board('GND', [15], true);
  design.board.inner[16].tracks = false;
  design.pcb.vias = [via('GND', 350, 250), via('GND', 450, 250)];
  design.meta.layout.keepouts = [
    { rect: [380, 0, 420, 500], layers: [15], prohibit: ['POUR'] },
    { rect: [380, 0, 420, 500], layers: [1, 2], prohibit: ['TRACK'] }
  ];
  stitchGroundVias(design, geometry, { pourRules: pourRules() });
  assert.deepEqual(design.pcb.tracks, []);
  design.board.inner[16].tracks = true;
  stitchGroundVias(design, geometry, { pourRules: pourRules() });
  assert.deepEqual(design.pcb.tracks.map(t => t.layer), [16]);
});
