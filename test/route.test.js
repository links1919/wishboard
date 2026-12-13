// wish route 的单元测试（任务 03c 第 10 节 1～8）：栅格化、A*（最短路、45° 拐角、换层）、多端网络、拆线重布、
// 后处理、输出前复核、确定性、失败报告。测试板都是手工构造的小板子，坐标已知。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as G from '../src/geom/index.js';
import { makeBoard, track, lintRule } from './helpers.js';
import { Space } from '../src/route/space.js';
import { resolveParams } from '../src/route/params.js';
import { FREE, MULTI, HARD, HARD_GND, diagMargin } from '../src/route/grid.js';
import { routeDesign, islandsOf } from '../src/route/router.js';
import { mergeCollinear, straighten, orthogonalize, buildPieces, polylineOk } from '../src/route/post.js';
import { formatRoute } from '../src/route/report.js';
import { costFactor, cellPenalties, NONE } from '../src/route/astar.js';
import { formatExplain } from '../src/route/explain.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { inspectDiagonals } from '../src/lint/routing.js';
import { formatJson } from '../src/util/json.js';

const space = (b, params = {}) => new Space(b.design, b.geometry, resolveParams(params));
const autoTracks = (r) => r.autoTracks.filter((t) => t.kind !== 'fanout');
/** 输出设计里所有拐点的夹角（度）。 */
function corners(tracks) {
  const out = [];
  for (const t of tracks) for (let i = 1; i + 1 < t.points.length; i += 1) out.push(G.cornerAngle(t.points[i - 1], t.points[i], t.points[i + 1]));
  return out;
}
const sha = (d) => crypto.createHash('sha256').update(formatJson(d)).digest('hex');

// ---------------------------------------------------------------- 1. 栅格化
test('栅格化：焊盘按 间距 + 线宽/2（+ 斜向余量）膨胀；两个网络之间是 MULTI；板边、禁布区是 HARD；keepGround 禁布区只放行地网络', () => {
  const b = makeBoard({
    width: 400, height: 300, powers: { GND: 'down' },
    parts: [{ id: 'R1', fp: 'R0603', at: [200, 150, 0], pins: { 1: 'A', 2: 'B' } }],
    meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [300, 200, 340, 240], reason: '测试' }, { kind: 'hole', rect: [40, 40, 80, 80], keepGround: true, reason: '接地孔' }] } }
  });
  const S = space(b);
  const g = S.grid;
  assert.equal(g.step, 5);
  const tab = S.width(10).fixed; // 线宽 10：离焊盘铜边 < 10 + 5 + 斜向余量 的格子不能走
  const at = (x, y, L = 1) => tab[(L - 1) * g.N + g.cellAt([x, y])];
  const A = S.codeOf('A'); const B = S.codeOf('B');
  // 1 号焊盘（A）中心 (170, 150)，30 × 34：铜边 x 155～185
  assert.ok(diagMargin(15, 5) > 0 && diagMargin(15, 5) < 0.5);
  assert.equal(at(140, 150), A, '离 A 焊盘 15 mil：只有 A 能走');
  assert.equal(at(135, 150), FREE, '离 A 焊盘 20 mil：谁都能走');
  assert.equal(at(200, 150), MULTI, '两个焊盘中间（各 15 mil）：A、B 都不能走');
  assert.equal(at(230, 150), B);
  assert.equal(at(140, 150, 2), FREE, '贴片焊盘只在顶层');
  // 板边：铜边到板边 ≥ 12 mil，线中心 ≥ 17
  assert.equal(at(15, 150), HARD);
  assert.equal(at(20, 150), FREE);
  // 禁布区：线不能进，线中心离禁布区 ≥ 5（+ 余量）
  assert.equal(at(320, 220), HARD);
  assert.equal(at(320, 220, 2), HARD, '禁布区两层都禁');
  assert.equal(at(295, 220), HARD);
  assert.equal(at(290, 220), FREE);
  assert.equal(at(60, 60), HARD_GND);
  // 过孔表：外径 24 + 间距 10；不压焊盘，离同网络焊盘边 ≥ 6
  const v = (x, y) => S.via.fixed[g.cellAt([x, y])];
  assert.equal(v(170, 150), MULTI, '过孔不能打在焊盘上');
  assert.equal(v(135, 150), A, '离 A 焊盘 20 mil：只有 A 能打（≥ 6 mil 且 ≥ 间距 10 对别的网络）');
  assert.equal(v(130, 150), FREE);
  assert.equal(v(5, 150), HARD);
});

// ---------------------------------------------------------------- 2. A*
test('A*：没有障碍时是一条直线；绕墙时长度接近八方向最短路，拐角都 ≥ 135°（没有 90°）', () => {
  const straight = makeBoard({
    width: 600, height: 300, powers: {},
    parts: [{ id: 'T1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [500, 150, 0], pins: { 1: 'N' } }]
  });
  const r1 = routeDesign(straight.design, straight.geometry);
  assert.equal(r1.ok, true);
  const t1 = autoTracks(r1);
  assert.equal(t1.length, 1);
  assert.equal(t1[0].points.length, 2, '一段直线');
  assert.equal(t1[0].points[0][1], 150);
  assert.ok(G.polylineLength(t1[0].points) <= 400 - 30 + 1e-6, '从焊盘边到焊盘边（焊盘 50 mil 宽，端点在焊盘里）');
  // 墙：禁布区 x 290～310、y 0～220，只能从上面绕
  const wall = makeBoard({
    width: 600, height: 400, powers: {},
    parts: [{ id: 'T1', fp: 'TP', at: [100, 80, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [500, 80, 0], pins: { 1: 'N' } }],
    meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [290, 0, 310, 220], reason: '墙' }] } }
  });
  const r2 = routeDesign(wall.design, wall.geometry, { layers: { N: [1] } });
  assert.equal(r2.ok, true);
  const t2 = autoTracks(r2);
  // 默认正交化（diagMax = 50 mil）：横平竖直绕过墙，拐角短 45° 倒角，长度不超过曼哈顿绕墙路径
  const manhattan = 2 * ((200 - 25) + (230 - 80 - 25));
  const len = t2.reduce((a, t) => a + G.polylineLength(t.points), 0);
  assert.ok(len <= manhattan + 10, `正交化长度 ${len}，曼哈顿上界 ${manhattan}`);
  for (const a of corners(t2)) assert.ok(a >= 135 - 1e-6, `拐角 ${a}°`);
  assert.equal(r2.report.stats.corners_90, 0);
  assert.equal(r2.report.stats.drc_errors, 0);
  const d2 = inspectDiagonals(t2, [], { diagMax: 50, hasGeometry: false });
  assert.equal(d2.tooLong.length, 0, '绕墙走线的斜段都不超过 diagMax');
  // 放开 diagMax 时检验 A* 本身的长度接近八方向最短路下界
  const r2Oct = routeDesign(wall.design, wall.geometry, { layers: { N: [1] }, params: { diagMax: 1e6 } });
  const octile = (dx, dy) => Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  const lower = 2 * octile(200 - 25, 224 - 80 - 25);
  const lenOct = autoTracks(r2Oct).reduce((a, t) => a + G.polylineLength(t.points), 0);
  assert.ok(lenOct >= lower - 1 && lenOct <= lower * 1.12, `A* 长度 ${lenOct}，八方向下界 ${lower}`);
});

test('A*：顶层被别的网络的走线整段隔开时打过孔换到底层再换回来；过孔合法（两层间距、不压焊盘），没有多余过孔', () => {
  const b = makeBoard({
    width: 600, height: 300, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [500, 150, 0], pins: { 1: 'N' } },
      { id: 'T3', fp: 'TP', at: [300, 40, 0], pins: { 1: 'X' } }, { id: 'T4', fp: 'TP', at: [300, 260, 0], pins: { 1: 'X' } }
    ],
    tracks: [track('X', [[300, 40], [300, 260]], 10, 1)]
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  const vias = r.autoVias.filter((v) => v.kind !== 'fanout');
  assert.equal(vias.length, 2, '换到底层再换回顶层');
  for (const v of vias) assert.deepEqual(r.space.checkVia('N', v.at), []);
  assert.ok(autoTracks(r).some((t) => t.layer === 2));
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(r.design, b.geometry).unconnected, []);
});

// ---------------------------------------------------------------- 3. 多端网络
test('多端网络：4 个焊盘（4 个岛）连成一棵树，至少一处 T 形连接（焊盘外有 3 条以上走线臂相交的分叉点）', () => {
  const b = makeBoard({
    width: 800, height: 600, powers: {},
    parts: [[150, 300], [650, 300], [400, 550], [400, 60]].map(([x, y], i) => ({ id: `T${i + 1}`, fp: 'TP', at: [x, y, 0], pins: { 1: 'N' } }))
  });
  const S0 = space(b);
  assert.equal(islandsOf(S0.netCopper('N')).length, 4);
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true);
  assert.equal(r.report.nets[0].connections, 3, '4 个岛要连 3 次');
  assert.equal(islandsOf(r.space.netCopper('N')).length, 1);
  // T 形连接：焊盘外面有一个点，连着 3 条以上的走线臂（分叉点在线段中间或在拐点上都算）
  const tr = autoTracks(r);
  const pads = r.space.ctx.pads;
  const arms = new Map();
  const addArm = (p) => { const k = p.join(','); arms.set(k, (arms.get(k) || 0) + 1); };
  const segs = tr.flatMap((t) => t.points.slice(1).map((p, i) => [t.points[i], p]));
  for (const [a, c] of segs) { addArm(a); addArm(c); }
  for (const t of tr) for (const e of [t.points[0], t.points[t.points.length - 1]]) if (segs.some(([a, c]) => G.pointOnSegmentInterior(e, a, c, 0.5))) arms.set(e.join(','), (arms.get(e.join(',')) || 0) + 2);
  const tee = [...arms].filter(([k, n]) => n >= 3 && !pads.some((p) => G.pointInRect(k.split(',').map(Number), p.rect)));
  assert.ok(tee.length >= 1, `有 T 形连接：${JSON.stringify(tr.map((t) => t.points))}`);
  assert.deepEqual(connectivity(r.design, b.geometry).unconnected, []);
});

// ---------------------------------------------------------------- 4. 拆线重布
/** 电源 VCC 先布，直线正好挡在 SIG 的“口袋”出口前；两个网络都只能走顶层。 */
function pocketBoard(height = 450) {
  return makeBoard({
    width: 600, height, powers: { VCC: 'up' },
    parts: [
      { id: 'T1', fp: 'TP', at: [50, 180, 0], pins: { 1: 'VCC' } }, { id: 'T2', fp: 'TP', at: [550, 180, 0], pins: { 1: 'VCC' } },
      { id: 'T3', fp: 'TP', at: [300, 60, 0], pins: { 1: 'SIG' } }, { id: 'T4', fp: 'TP', at: [300, 260, 0], pins: { 1: 'SIG' } }
    ],
    meta: { layout: { keepouts: [
      { kind: 'mechanical', rect: [240, 200, 260, 320], reason: '口袋左墙' },
      { kind: 'mechanical', rect: [340, 200, 360, 320], reason: '口袋右墙' },
      { kind: 'mechanical', rect: [240, 300, 360, 320], reason: '口袋顶' }
    ] } }
  });
}

test('拆线重布：按默认顺序（电源先布）SIG 布不通；拆掉 VCC、先布 SIG、再把 VCC 从口袋上方绕过去，两个都布通', () => {
  const b = pocketBoard();
  const layers = { VCC: [1], SIG: [1] };
  const noRip = routeDesign(b.design, b.geometry, { layers, params: { maxRipup: 0 }, diagnose: false });
  assert.deepEqual(noRip.report.order, ['VCC', 'SIG'], '电源网络先布');
  assert.deepEqual(noRip.meta.failed, ['SIG'], '不拆线重布时 SIG 布不通');
  const r = routeDesign(b.design, b.geometry, { layers, params: { maxNegotiate: 0 } });
  assert.equal(r.ok, true, JSON.stringify(r.report.failures, null, 1));
  assert.deepEqual(r.report.ripups.map((x) => [x.net, x.ripped, x.ok]), [['SIG', ['VCC'], true]]);
  const vcc = autoTracks(r).filter((t) => t.net === 'VCC');
  assert.ok(Math.max(...vcc.flatMap((t) => t.points.map((p) => p[1]))) > 320, 'VCC 改从口袋上方绕');
  assert.equal(r.report.stats.drc_errors, 0);
  // 启用默认 PathFinder 协商式布线时直接收敛布通，无需退回顺序拆线重布
  const rNeg = routeDesign(b.design, b.geometry, { layers });
  assert.equal(rNeg.ok, true);
  assert.equal(rNeg.report.stats.drc_errors, 0);
  assert.equal(rNeg.report.negotiation.converged, true);
});

// ---------------------------------------------------------------- 5. 后处理
test('后处理：合并共线点；台阶形折线拉直成一段 45° 斜线；换层又马上换回来的过孔去掉；进入小焊盘时收窄并记进 meta', () => {
  assert.deepEqual(mergeCollinear([[0, 0], [5, 0], [10, 0], [10, 0], [15, 5], [20, 10]]), [[0, 0], [10, 0], [20, 10]]);
  assert.equal(polylineOk([[0, 0], [10, 0], [10, 10]]), false, '90° 拐角不合格');
  assert.equal(polylineOk([[0, 0], [10, 0], [20, 10]]), true);
  const b = makeBoard({ width: 600, height: 400, powers: {}, parts: [{ id: 'T1', fp: 'TP', at: [100, 100, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [300, 300, 0], pins: { 1: 'N' } }] });
  const S = space(b);
  const P = { net: 'N', code: S.codeOf('N'), w: 10, layers: [1, 2], sensitive: false, own: null };
  const factor = costFactor(S, P);
  const stair = [[150, 150]];
  for (let i = 0; i < 10; i += 1) { const [x, y] = stair[stair.length - 1]; stair.push([x + 10, y], [x + 10, y + 10]); }
  const out = straighten(S, stair, { net: 'N', w: 10, L: 1, factor, startMask: 0xff, endMask: 0xff });
  assert.deepEqual(out, [[150, 150], [250, 250]]);
  // 去掉多余过孔：路径 顶层 → 底层 → 顶层，中间一段放回顶层不违规
  const g = S.grid;
  const c = (x, y) => g.cellAt([x, y]);
  const nodes = [{ L: 1, c: c(150, 200), d: NONE }, { L: 1, c: c(155, 200), d: 0 }, { L: 2, c: c(155, 200), d: NONE }, { L: 2, c: c(160, 200), d: 0 }, { L: 2, c: c(165, 200), d: 0 }, { L: 1, c: c(165, 200), d: NONE }, { L: 1, c: c(170, 200), d: 0 }];
  const res = { nodes, source: { mask: 0xff, stub: null }, target: { mask: 0xff, stub: null } };
  const pieces = buildPieces(S, { ...P, viaCost: 150 }, res);
  assert.equal(pieces.vias.length, 0);
  assert.equal(pieces.tracks.length, 1);
  assert.deepEqual(pieces.tracks[0].points, [[150, 200], [170, 200]]);
  // 收窄：30 mil 的电源线进入 24 mil 宽的 SOIC 焊盘
  const n = makeBoard({
    width: 800, height: 500, powers: {}, nets: { PWR: { width: 30 } },
    parts: [{ id: 'U1', fp: 'SOIC8', at: [250, 250, 0], pins: { 5: 'PWR' } }, { id: 'T1', fp: 'TP', at: [650, 250, 0], pins: { 1: 'PWR' } }]
  });
  const rn = routeDesign(n.design, n.geometry);
  assert.equal(rn.ok, true, JSON.stringify(rn.report.failures));
  assert.equal(rn.meta.necks.length, 1);
  const neck = rn.meta.necks[0];
  assert.equal(neck.pad, 'U1.5');
  assert.equal(neck.width, 8, '收窄到 pcb.rules.trackWidth');
  assert.ok(neck.length <= 50 + 1e-6);
  const wide = autoTracks(rn).filter((t) => t.width === 30);
  assert.ok(wide.length >= 1, '其余部分保持 30 mil');
  assert.equal(rn.report.stats.drc_errors, 0);
});

// ---------------------------------------------------------------- 6. 复核
test('复核：故意让网格“放水”（rasterSlack），A* 会从过窄的缝里走；输出前的 querySegment 复核把它退回，不输出违规走线', () => {
  // 两个别的网络的焊盘（W1、W2，50 × 50）之间只有 20 mil 缝（8 mil 线需要 8 + 2 × 10 = 28），缝的上下用禁布区封死
  const b = makeBoard({
    width: 600, height: 300, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [500, 150, 0], pins: { 1: 'N' } },
      { id: 'W1', fp: 'TP', at: [300, 125, 0], pins: { 1: 'P' } }, { id: 'W2', fp: 'TP', at: [300, 195, 0], pins: { 1: 'P2' } }
    ],
    meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [290, 0, 310, 110], reason: '下墙' }, { kind: 'mechanical', rect: [290, 210, 310, 300], reason: '上墙' }] } }
  });
  const honest = routeDesign(b.design, b.geometry, { layers: { N: [1] }, diagnose: false });
  assert.deepEqual(honest.meta.failed, ['N'], '正常网格：缝太窄，走不过去');
  const loose = routeDesign(b.design, b.geometry, { layers: { N: [1] }, params: { rasterSlack: 8 }, diagnose: false });
  assert.deepEqual(loose.meta.failed, ['N']);
  assert.ok(loose.report.verify.rejected.some((x) => x.net === 'N'), '是复核退回的');
  assert.equal(loose.report.nets.find((x) => x.net === 'N').reason, 'verify');
  assert.equal(loose.autoTracks.filter((t) => t.net === 'N').length, 0, '不输出违规走线');
  assert.equal(runDrcLite(loose.design, b.geometry).errors.length, 0);
});

// ---------------------------------------------------------------- 7. 确定性
test('确定性：同一输入跑两次，输出的 design.json 逐字节相同（耗时只写在报告里）', () => {
  const b = pocketBoard();
  const a = routeDesign(b.design, b.geometry, { layers: { VCC: [1], SIG: [1] } });
  const c = routeDesign(b.design, b.geometry, { layers: { VCC: [1], SIG: [1] } });
  assert.equal(sha(a.design), sha(c.design));
  assert.equal(a.meta.inputHash, c.meta.inputHash);
  assert.equal(JSON.stringify(a.design).includes('elapsed'), false);
  assert.equal(typeof a.report.elapsed_ms, 'number');
});

// ---------------------------------------------------------------- 8. 失败报告
test('失败报告：缝太窄时写明卡点、通道需要多宽实际多宽，给 2～4 个具体到字段和数值的选项，并真的试过', () => {
  const b = makeBoard({
    width: 600, height: 300, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [500, 150, 0], pins: { 1: 'N' } },
      { id: 'W1', fp: 'TP', at: [300, 125, 0], pins: { 1: 'P' } }, { id: 'W2', fp: 'TP', at: [300, 195, 0], pins: { 1: 'P2' } }
    ],
    meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [290, 0, 310, 110], reason: '下墙' }, { kind: 'mechanical', rect: [290, 210, 310, 300], reason: '上墙' }] } }
  });
  const r = routeDesign(b.design, b.geometry, { layers: { N: [1] } });
  assert.equal(r.ok, false);
  const f = r.report.failures[0];
  assert.equal(f.net, 'N');
  assert.equal(f.islands.length, 2);
  assert.ok(f.blockages.length >= 1);
  const blk = f.blockages[0];
  assert.equal(blk.need_mil, 28);
  assert.ok(blk.have_mil < 28, `实际 ${blk.have_mil}`);
  assert.match(blk.text, /通道需要 28 mil/);
  assert.ok(f.options.length >= 2 && f.options.length <= 4, JSON.stringify(f.options));
  assert.equal(f.options[f.options.length - 1].kind, 'ask-user');
  const concrete = f.options.filter((o) => o.edit);
  assert.ok(concrete.length >= 1);
  for (const o of concrete) {
    assert.ok(o.edit.file && o.edit.path && o.edit.value !== undefined, JSON.stringify(o));
    assert.ok(o.text.includes(String(o.edit.value).replace(/,/g, ', ')) || o.text.includes(JSON.stringify(o.edit.value).replace(/,/g, ', ')), o.text);
    assert.match(o.text, /已试过：这样改能布通/);
  }
  assert.ok(concrete.some((o) => o.kind === 'layer' && o.edit.path === 'layers.N'), '允许走底层');
  assert.ok(concrete.some((o) => o.kind === 'move' && /^pcb\.place\.W[12]\.1$/.test(o.edit.path)), '移动挡路的器件');
  assert.ok(f.tried.length >= concrete.length);
});

// ---------------------------------------------------------------- 9. 正交化与布线风格（任务 03d）
test('正交化：长 45° 斜线换成 L 形或 Z 形（横平竖直 + ≤ diagMax 的 45° 倒角），通过真实几何复核、无 90° 拐角、WL-RTE-014 通过', () => {
  // 单元测试：orthogonalize 直接把 282.8 mil 的长 45° 斜线换成横平竖直为主的折线
  const b = makeBoard({
    width: 600, height: 600, powers: {},
    parts: [{ id: 'T1', fp: 'TP', at: [100, 100, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [400, 400, 0], pins: { 1: 'N' } }]
  });
  const S = space(b);
  const P = { net: 'N', code: S.codeOf('N'), w: 10, layers: [1, 2], sensitive: false, own: null };
  const factor = costFactor(S, P);
  const o = orthogonalize(S, [[120, 120], [380, 380]], { net: 'N', w: 10, L: 1, factor, diagMax: 50 });
  assert.deepEqual(o.exceptions, []);
  assert.equal(polylineOk(o.points), true, `应无 90° 拐角：${JSON.stringify(o.points)}`);
  // 必须有横/竖直段且所有斜段 ≤ 50 mil，并逐段通过 S.check（querySegment）
  let orthoCount = 0;
  for (let i = 0; i < o.points.length - 1; i += 1) {
    const a = o.points[i]; const c = o.points[i + 1];
    assert.deepEqual(S.check('N', 1, a, c, 10), [], `段 ${a}→${c} 应通过复核`);
    const ang = G.segmentAxisAngle(a, c);
    if (ang < 0.5 || ang > 89.5) orthoCount += 1;
    else {
      assert.ok(Math.abs(ang - 45) <= 0.5, `斜角应为 45°，实际 ${ang}°`);
      assert.ok(G.dist(a, c) <= 50 + 1e-6, `倒角长度 ${G.dist(a, c)} > 50`);
    }
  }
  assert.ok(orthoCount >= 2, `L/Z 形至少有 2 段横平竖直，实际 ${orthoCount}：${JSON.stringify(o.points)}`);

  // 端到端 routeDesign：对角分布的两焊盘自动布出横平竖直 + 短倒角，不加过孔，通过 WL-RTE-014 与 drc-lite
  const r = routeDesign(b.design, b.geometry, { layers: { N: [1] } });
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  assert.equal(r.autoVias.length, 0);
  assert.deepEqual(r.report.diagExceptions, []);
  assert.equal(r.report.stats.corners_90, 0);
  assert.equal(r.report.stats.drc_errors, 0);
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  const lr = lintRule({ design: r.design, geometry: b.geometry }, 'WL-RTE-014');
  assert.equal(lr.status, 'pass', lr.evidence.join('\n'));

  // 确定性（触发正交化的板子两次输出逐字节相同）
  const r2 = routeDesign(b.design, b.geometry, { layers: { N: [1] } });
  assert.equal(sha(r.design), sha(r2.design));
});

test('正交化例外：45° 斜向窄通道两侧紧贴禁布区时，保留原斜线、记入 diagExceptions 并写明原因，仍通过复核且 drc-lite 0 错误', () => {
  // 在 (80,80) 到 (320,320) 之间构造仅允许沿 y=x 通过的 45° 窄通道（距两侧禁布区 11.3 mil，宽 10 mil 的线可通过但所有 L/Z/短斜/阶梯候选都撞禁布区）
  const keepouts = [];
  for (let t = 130; t <= 270; t += 10) {
    keepouts.push({ kind: 'mechanical', rect: [0, t + 8, t - 8, 400], reason: '左上斜壁' });
    keepouts.push({ kind: 'mechanical', rect: [t + 8, 0, 400, t - 8], reason: '右下斜壁' });
  }
  const b = makeBoard({
    width: 400, height: 400, powers: {},
    parts: [{ id: 'T1', fp: 'TP', at: [80, 80, 0], pins: { 1: 'N' } }, { id: 'T2', fp: 'TP', at: [320, 320, 0], pins: { 1: 'N' } }],
    meta: { layout: { keepouts } }
  });
  const r = routeDesign(b.design, b.geometry, { layers: { N: [1] } });
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  assert.equal(r.report.stats.drc_errors, 0);
  assert.equal(r.report.stats.corners_90, 0);
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(r.design, b.geometry).unconnected, []);
  assert.ok(r.report.diagExceptions.length >= 1, '应记录无法正交化的例外');
  const ex = r.report.diagExceptions[0];
  assert.equal(ex.net, 'N');
  assert.equal(ex.layer, 1);
  assert.ok(ex.length > 50, `保留的斜线应超过 diagMax：${ex.length}`);
  assert.match(ex.reason, /通道太窄/);
  assert.match(formatRoute(r.report), /斜线正交化例外/);
});

// ---------------------------------------------------------------- 10. --explain 与 --sketch（任务 03f）
test('--explain：输出逐段明细与各项罚分且总和等于总代价；--sketch 同时覆盖合法与不合法（间距、板边、禁布区）', () => {
  const b = makeBoard({
    width: 800, height: 600, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [100, 300, 0], pins: { 1: 'N' } },
      { id: 'T2', fp: 'TP', at: [700, 300, 0], pins: { 1: 'N' } },
      { id: 'BLK', fp: 'TP', at: [400, 300, 0], pins: { 1: 'OTHER' } }
    ],
    meta: { layout: { keepouts: [{ id: 'KO1', kind: 'mechanical', rect: [360, 420, 440, 500], reason: '测试禁布区' }] } }
  });

  // 1. 不带 --sketch：各项罚分汇总等于 total，格式化输出含逐段和汇总
  const r0 = routeDesign(b.design, b.geometry, { explain: 'N' });
  assert.equal(r0.ok, true);
  const e0 = r0.report.explain;
  assert.equal(e0.net, 'N');
  assert.ok(e0.actual.segments.length >= 1);
  const c = e0.actual.costs;
  const sum = c.base + c.via + c.viaBody + c.bottom + c.edgeNear + c.edgeParallel
    + c.connectorFix + c.connectorBody + c.otherBlock + c.ownBlock + c.turn + c.diagonal + c.neck;
  assert.ok(Math.abs(sum - c.total) <= 0.6, `各项之和 ${sum} 应等于总代价 ${c.total}`);
  const txt0 = formatExplain(e0);
  assert.match(txt0, /路线代价解释：网络 N/);
  assert.match(txt0, /基础线长：/);
  assert.match(txt0, /总代价：/);

  // 2. 带合法 --sketch（绕过中间障碍 BLK 与上方禁布区 KO1，走下方合法路线）
  const rOk = routeDesign(b.design, b.geometry, { explain: 'N', sketch: '100,300;250,150;550,150;700,300' });
  const eOk = rOk.report.explain;
  assert.equal(eOk.sketch.legal, true, JSON.stringify(eOk.sketch.violations));
  assert.deepEqual(eOk.sketch.violations, []);
  assert.ok(eOk.comparison);
  assert.ok(Math.abs((eOk.sketch.costs.total - eOk.actual.costs.total) - eOk.comparison.costs_diff.total) <= 0.2);
  assert.match(formatExplain(eOk), /合法（通过全部间距、板边和禁布区复核）/);
  assert.match(formatExplain(eOk), /并排对比/);

  // 3. 带不合法 --sketch：在顶层（@1）直接穿过他网焊盘 BLK → 报间距违规与具体段号
  const rClr = routeDesign(b.design, b.geometry, { explain: 'N', sketch: '100,300@1;400,300@1;700,300@1' });
  assert.equal(rClr.report.explain.sketch.legal, false);
  assert.ok(rClr.report.explain.sketch.violations.some((v) => v.kind === 'clearance' && v.leg >= 1), JSON.stringify(rClr.report.explain.sketch.violations));

  // 4. 带不合法 --sketch：贴板边 y = 2 → 报板边违规
  const rEdge = routeDesign(b.design, b.geometry, { explain: 'N', sketch: '100,300;400,2;700,300' });
  assert.equal(rEdge.report.explain.sketch.legal, false);
  assert.ok(rEdge.report.explain.sketch.violations.some((v) => v.kind === 'edge'), JSON.stringify(rEdge.report.explain.sketch.violations));

  // 5. 带不合法 --sketch：穿过禁布区 KO1 → 报禁布区违规
  const rKo = routeDesign(b.design, b.geometry, { explain: 'N', sketch: '100,300;400,460;700,300' });
  assert.equal(rKo.report.explain.sketch.legal, false);
  assert.ok(rKo.report.explain.sketch.violations.some((v) => v.kind === 'keepout'), JSON.stringify(rKo.report.explain.sketch.violations));
});

// ---------------------------------------------------------------- 11. 布完再优化（优化轮，任务 03f）
test('优化轮：多端网络贪心连法需要 2 个换层过孔，换起点拓扑后降为 0 过孔且总代价下降；确定性逐字节相同', () => {
  // Island 0 (A1+A2 两焊盘已直连，固定排在最前)：(150, 200)-(150, 140)
  // Island 1 (B1)：(150, 440)；Island 2 (C1)：(1080, 440)
  // 顶层横线 X 挡在 y = 320, x = 45..730（右端 755 以外通畅）：
  //   - 贪心从 Island 0 出发：跨过 X 连 B1 需 2 个过孔（代价 ~970 < 绕右端直连 C1 的 ~1170），再顶层连 B1→C1（880），总代价 ~1850、2 过孔；
  //   - 优化轮试从 C1 出发：先顶层连 C1→B1（880），再从 (775,440) T 形绕过 X 右端顶层直下连 A1（~865 < 970），总代价 ~1745、0 过孔。
  const b = makeBoard({
    width: 1200, height: 600, powers: {},
    parts: [
      { id: 'A1', fp: 'TP', at: [150, 200, 0], pins: { 1: 'N' } },
      { id: 'A2', fp: 'TP', at: [150, 140, 0], pins: { 1: 'N' } },
      { id: 'B1', fp: 'TP', at: [150, 440, 0], pins: { 1: 'N' } },
      { id: 'C1', fp: 'TP', at: [1080, 440, 0], pins: { 1: 'N' } },
      // 测试点不能叫 X1、X2：lint 按位号把 X 开头的当晶振，布线器会在它们周围设禁走线区（WL-SIG-006），改变这个用例要测的拓扑
      { id: 'W1', fp: 'TP', at: [45, 320, 0], pins: { 1: 'X' } },
      { id: 'W2', fp: 'TP', at: [730, 320, 0], pins: { 1: 'X' } }
    ],
    tracks: [
      track('N', [[150, 200], [150, 140]], 8, 1),
      track('X', [[45, 320], [730, 320]], 10, 1)
    ]
  });

  const legacyParams = { maxNegotiate: 0, cost: { via: 300, bottom: 3, gndLayerEntry: 0, diagonal: 1.35 } };
  const noOpt = routeDesign(b.design, b.geometry, { optimize: false, params: legacyParams });
  assert.equal(noOpt.ok, true);
  assert.equal(noOpt.report.stats.route_vias, 2, '不做优化轮时贪心连法需要 2 个换层过孔');

  const r1 = routeDesign(b.design, b.geometry, { optimize: true, params: legacyParams });
  const r2 = routeDesign(b.design, b.geometry, { optimize: true, params: legacyParams });
  assert.equal(r1.ok, true);
  assert.equal(r1.report.stats.route_vias, 0, '优化轮应将过孔数从 2 降到 0');
  assert.equal(r1.report.optimization.viasSaved, 2);
  assert.ok(r1.report.optimization.totalImprovements >= 1);
  assert.ok(r1.report.optimization.costSaved > 0);
  const imp = r1.report.optimization.rounds[0].improvements.find((x) => x.net === 'N');
  assert.ok(imp && imp.viasBefore === 2 && imp.viasAfter === 0 && imp.costAfter < imp.costBefore, JSON.stringify(r1.report.optimization));
  assert.equal(runDrcLite(r1.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(r1.design, b.geometry).unconnected, []);
  assert.equal(sha(r1.design), sha(r2.design), '含优化轮时同样输入两次输出逐字节相同');
});

test('优化轮：没有让整板总代价下降的候选时，原样恢复原来的走线（0 改进提前停止）', () => {
  // 最简单的直连双端网：初布已是最优直线，优化轮 0 改进并保留完全相同的走线
  const b = makeBoard({
    width: 600, height: 300, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'N' } },
      { id: 'T2', fp: 'TP', at: [500, 150, 0], pins: { 1: 'N' } }
    ]
  });
  const noOpt = routeDesign(b.design, b.geometry, { optimize: false });
  const withOpt = routeDesign(b.design, b.geometry, { optimize: true });
  assert.equal(withOpt.report.optimization.totalImprovements, 0);
  assert.equal(withOpt.report.optimization.rounds.length, 1, '第一轮无改进立即停止');
  assert.deepEqual(withOpt.design.pcb.tracks, noOpt.design.pcb.tracks, '无改进时原样保留走线');
  assert.deepEqual(withOpt.design.pcb.vias, noOpt.design.pcb.vias);
});

test('优化轮（耦合让路）：先布电源网挡住后布信号网导致 2 个换层过孔，拆掉两者交换顺序后均 0 过孔且整板代价显著下降', () => {
  const b = makeBoard({
    width: 900, height: 700, powers: { P: 'up' },
    parts: [
      { id: 'P1', fp: 'TP', at: [450, 80, 0], pins: { 1: 'P' } },
      { id: 'P2', fp: 'TP', at: [450, 620, 0], pins: { 1: 'P' } },
      { id: 'S1', fp: 'TP', at: [340, 350, 0], pins: { 1: 'S' } },
      { id: 'S2', fp: 'TP', at: [560, 350, 0], pins: { 1: 'S' } }
    ]
  });
  const legacyParams = { maxNegotiate: 0, cost: { via: 300, bottom: 3, gndLayerEntry: 0, diagonal: 1.35 } };
  const noOpt = routeDesign(b.design, b.geometry, { optimize: false, params: legacyParams });
  assert.equal(noOpt.ok, true);
  assert.equal(noOpt.report.stats.route_vias, 2, '未优化时先布的 P 直通、后布的 S 被迫打 2 个过孔钻过 P');

  const withOpt = routeDesign(b.design, b.geometry, { optimize: true, params: legacyParams });
  assert.equal(withOpt.ok, true);
  assert.equal(withOpt.report.stats.route_vias, 0, '耦合让路优化后 P 与 S 均为 0 过孔');
  assert.equal(withOpt.report.optimization.viasSaved, 2);
  const swap = withOpt.report.optimization.rounds.flatMap((r) => r.improvements).find((x) => x.topology === 'swap:P');
  assert.ok(swap && swap.net === 'S' && swap.viasBefore === 2 && swap.viasAfter === 0, JSON.stringify(withOpt.report.optimization));
  assert.equal(runDrcLite(withOpt.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(withOpt.design, b.geometry).unconnected, []);
});

// ---------------------------------------------------------------- 12. 连接器本体罚分口径（任务 03f）
test('连接器本体罚分（cost.connectorBody）：只罚不接这个连接器的网络，接入该连接器焊盘的网络不计本体罚分', () => {
  // CONN2 摆在 (400, 300)：padEnv X [250, 550], Y [260, 470]（1=VCC 在 (360,300)，2=GND 在 (440,300)，3/4 固定脚在 y=420）
  // 测试点 (400, 310) 落在 CONN2 本体包络内且远离固定脚（距 3/4 > 80 mil）
  const b = makeBoard({
    width: 800, height: 600, powers: { GND: 'down' },
    parts: [
      { id: 'J1', fp: 'CONN2', at: [400, 300, 0], pins: { 1: 'VCC', 2: 'GND' } },
      { id: 'T1', fp: 'TP', at: [150, 310, 0], pins: { 1: 'VCC' } },
      { id: 'S1', fp: 'TP', at: [150, 330, 0], pins: { 1: 'OTHER' } },
      { id: 'S2', fp: 'TP', at: [650, 330, 0], pins: { 1: 'OTHER' } }
    ]
  });
  const S = space(b);
  const c = S.grid.cellAt([400, 310]);
  assert.ok(S.bodyZone[c] > 0, '测试格应落在 J1 本体包络内');

  const penOwn = cellPenalties(S, { net: 'VCC', w: 10, sensitive: false, own: S.ownBlocks('VCC'), ownConn: S.ownConnectors('VCC') });
  const penOther = cellPenalties(S, { net: 'OTHER', w: 10, sensitive: false, own: S.ownBlocks('OTHER'), ownConn: S.ownConnectors('OTHER') });
  assert.equal(penOwn(c, 1, 0).connectorBody, 0, '接在 J1 上的网络 VCC 不受 J1 本体罚分');
  assert.equal(penOther(c, 1, 0).connectorBody, S.p.cost.connectorBody, '不接 J1 的网络 OTHER 受 connectorBody 罚分');

  // 端到端 --explain：不接 J1 的网络 OTHER 走过 J1 本体下方会绕开，草图硬穿 J1 本体时计入明显连接器本体罚分
  const rOther = routeDesign(b.design, b.geometry, { explain: 'OTHER', sketch: '150,330;400,310;650,330' });
  assert.ok(rOther.report.explain.sketch.costs.connectorBody > 0, '不接 J1 的网络穿过 J1 本体应计入连接器本体罚分');
  const rVcc = routeDesign(b.design, b.geometry, { explain: 'VCC' });
  assert.equal(rVcc.report.explain.actual.costs.connectorBody, 0, '接进 J1 的网络 VCC 本体罚分为 0');
});

// ---------------------------------------------------------------- 晶振、非屏蔽电感下方禁走线（WL-SIG-006 的硬约束）
// 板 800 × 400，晶振 X1 在 (400, 200)：外框 x 325–475、y 140–260，外扩 20 mil 的禁走线区 x 305–495、y 120–280。
// SIG 要从左边 (100, 200) 到右边 (700, 200)，直走会从晶振下方穿过；XIN、XOUT 是晶振自己的网络，必须连进去。
const xtalBoard = (xId = 'X1', extraParts = []) => makeBoard({
  width: 800, height: 400, powers: {},
  parts: [
    { id: xId, fp: 'XTAL', at: [400, 200, 0], pins: { 1: 'XIN', 2: 'XOUT' } },
    { id: 'R1', fp: 'R0603', at: [100, 200, 0], pins: { 1: 'SIG', 2: 'NA' } },
    { id: 'R2', fp: 'R0603', at: [700, 200, 0], pins: { 1: 'SIG', 2: 'NB' } },
    { id: 'R3', fp: 'R0603', at: [250, 330, 0], pins: { 1: 'XIN', 2: 'NC1' } },
    { id: 'R4', fp: 'R0603', at: [550, 330, 0], pins: { 1: 'XOUT', 2: 'NC2' } },
    ...extraParts
  ]
});
const ZONE = G.rect(305, 120, 495, 280);
/** 禁走线区里别的网络的走线和过孔（自己焊盘上的网络除外）。 */
const foreignInZone = (design, zone, own) => {
  const out = [];
  for (const t of design.pcb.tracks || []) {
    if (own.has(t.net)) continue;
    for (let i = 1; i < t.points.length; i += 1) if (G.copperSegHitsRect(t.points[i - 1], t.points[i], t.width, zone)) out.push(`${t.net} 走线 ${t.points[i - 1]}→${t.points[i]} 层 ${t.layer}`);
  }
  for (const v of design.pcb.vias || []) if (!own.has(v.net) && G.pointRectDist(v.at, zone) < v.diameter / 2) out.push(`${v.net} 过孔 ${v.at}`);
  return out;
};

test('晶振下方禁走线：别的网络绕开晶振外框外扩 20 mil 的区域（两层），自己的网络照常连进去；对照：同样的板不是晶振时 SIG 会从下面穿过', () => {
  const b = xtalBoard('X1');
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  assert.deepEqual(foreignInZone(r.design, ZONE, new Set(['XIN', 'XOUT'])), []);
  // 自己的网络连通：XIN、XOUT 的焊盘都有走线
  const conn = connectivity(r.design, b.geometry);
  assert.deepEqual(conn.unconnected, []);
  assert.ok(r.design.pcb.tracks.some((t) => t.net === 'XIN') && r.design.pcb.tracks.some((t) => t.net === 'XOUT'));
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  // 真实几何的复核也认这个区：区里的一条别的网络的走线要报违规，自己网络的不报
  const S = r.space;
  assert.equal(S.zones.length, 1);
  assert.ok(S.check('SIG', 1, [320, 200], [480, 200], 10).some((v) => v.obstacle.kind === 'zone'));
  assert.ok(S.check('SIG', 2, [320, 200], [480, 200], 10).some((v) => v.obstacle.kind === 'zone'), '两层都禁');
  assert.deepEqual(S.check('XIN', 2, [330, 130], [330, 140], 10).filter((v) => v.obstacle.kind === 'zone'), []);
  assert.ok(S.checkVia('SIG', [400, 270]).some((v) => v.obstacle.kind === 'zone'));
  // 对照：Q1 不是晶振（位号不是 X、Y），没有禁区，SIG 会从晶振下面穿过去
  const c = xtalBoard('Q1');
  const rc = routeDesign(c.design, c.geometry);
  assert.equal(rc.ok, true, JSON.stringify(rc.report.failures));
  assert.ok(foreignInZone(rc.design, ZONE, new Set(['XIN', 'XOUT'])).length > 0, '对照板上 SIG 应该从区域里穿过，否则这个测试什么也没证明');
});

test('晶振下方禁走线：非屏蔽电感同样适用，屏蔽电感（meta.layout.classes.shielded）不设禁区', () => {
  const ind = (shielded) => {
    const b = makeBoard({
      width: 800, height: 400, powers: {},
      parts: [
        { id: 'L1', fp: 'IND', at: [400, 200, 0], pins: { 1: 'SW', 2: 'VOUT' } },
        { id: 'R1', fp: 'R0603', at: [100, 200, 0], pins: { 1: 'SIG', 2: 'NA' } },
        { id: 'R2', fp: 'R0603', at: [700, 200, 0], pins: { 1: 'SIG', 2: 'NB' } },
        { id: 'R3', fp: 'R0603', at: [250, 330, 0], pins: { 1: 'SW', 2: 'NC1' } },
        { id: 'R4', fp: 'R0603', at: [550, 330, 0], pins: { 1: 'VOUT', 2: 'NC2' } }
      ],
      meta: { layout: { classes: shielded ? { shielded: ['L1'] } : {} } }
    });
    return { b, r: routeDesign(b.design, b.geometry) };
  };
  // L1 外框 x 280–520、y 110–290，外扩 20 mil：x 260–540、y 90–310
  const zone = G.rect(260, 90, 540, 310);
  const open = ind(false);
  assert.equal(open.r.ok, true, JSON.stringify(open.r.report.failures));
  assert.equal(open.r.space.zones.length, 1);
  assert.deepEqual(foreignInZone(open.r.design, zone, new Set(['SW', 'VOUT'])), []);
  const shield = ind(true);
  assert.equal(shield.r.space.zones.length, 0);
});

test('晶振下方禁走线：区域被占满、别的网络确实无路可走时，布线失败并在原因里写明是这个禁区，不会偷偷穿过去', () => {
  // 板高 200、晶振在 y = 100：禁区 y 20–180，上下各剩 20 mil，放不下板边间距 + 线宽的一半，SIG 没有路
  const b = makeBoard({
    width: 800, height: 200, powers: {},
    parts: [
      { id: 'X1', fp: 'XTAL', at: [400, 100, 0], pins: { 1: 'XIN', 2: 'XOUT' } },
      { id: 'R1', fp: 'R0603', at: [100, 100, 0], pins: { 1: 'SIG', 2: 'NA' } },
      { id: 'R2', fp: 'R0603', at: [700, 100, 0], pins: { 1: 'SIG', 2: 'NB' } }
    ]
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, false);
  assert.deepEqual(foreignInZone(r.design, G.rect(305, 20, 495, 180), new Set(['XIN', 'XOUT'])), []);
  const text = JSON.stringify(r.report.failures);
  assert.match(text, /SIG/);
  assert.match(text, /X1 下方的禁走线区/, '失败原因里要写明是晶振下方的禁区');
});
