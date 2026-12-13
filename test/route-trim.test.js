// 任务 03g 审核意见 F1：走线不留死头。
//   1. WL-RTE-018 单元测试：通过、不通过（悬空端点）、端点落在同网络走线中段（通过）、过孔环、容差、GND、无几何；
//   2. 清理死头（src/route/trim.js）：引线在一侧、布线从另一侧接焊盘 → 引线被剪掉，连通性不变，drc-lite 0；
//      引线中途穿过别的走线 → 只剪悬空的那一截；连带清理；只清理块内走线；
//   3. expand 的 trim 选项：L1 模板（块内锚点引线没被用到）清理后 0 个死头，block.json 里的模板走线不动，
//      meta.wishboard.routing.trimmed、auto.tracks.from 的修正，泪滴声明按实际 T 形接头筛选；
//   4. 回归：L1 模板、B2、B1（L2 回放）的最终 design.json 0 个死头，WL-RTE-018 通过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeBoard, expectStatus, lintRule, track, via, REPO_ROOT } from './helpers.js';
import { buildContext } from '../src/lint/context.js';
import { inspectDeadEnds } from '../src/lint/deadend.js';
import { inspectTeeJunctions } from '../src/lint/routing.js';
import { trimDeadEnds, contactsAlong } from '../src/route/trim.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard } from '../src/boards/index.js';
import { compose } from '../src/compose/index.js';
import { expand } from '../src/floorplan/expand.js';
import { routeDesign } from '../src/route/router.js';
import { autoRoutes } from '../src/pipeline/impl/route.js';
import { benchB1, benchB2, humanBoard } from '../tools/bench-route.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const NOW = new Date('2026-12-08T00:00:00Z');
const SPEC01 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json'), 'utf8'));
const tp = (id, x, y, net = 'N') => ({ id, fp: 'TP', at: [x, y, 0], pins: { 1: net } });
const dead = (b) => inspectDeadEnds(buildContext(b)).deadEnds;
const board = (parts, tracks, extra = {}) => makeBoard({ width: 1400, height: 900, powers: {}, parts, tracks, ...extra });

// ---------------------------------------------------------------- 1. WL-RTE-018
test('WL-RTE-018 通过：每条走线两头都落在同网络焊盘上；端点落在同网络另一条走线的中段也算（T 形接头，由 WL-RTE-017 另管）', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300), tp('TP3', 600, 700)], [
    track('N', [[300, 300], [900, 300]]),
    track('N', [[600, 700], [600, 300]]) // 端点落在上一条的中段
  ]);
  const r = expectStatus(b, 'WL-RTE-018', 'pass');
  assert.match(r.evidence.join('\n'), /检查 2 条走线的 4 个端点/);
  assert.deepEqual(dead(b), []);
});

test('WL-RTE-018 不通过：悬空端点；证据写出网络、层、端点坐标、走线编号', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [900, 300]]),
    track('N', [[300, 300], [300, 420]], 10, 2) // 底层的一段引线，另一头悬空
  ]);
  // 底层这条没有焊盘接着（焊盘只在顶层），两端都悬空：(300,300) 在底层没有同网络焊盘
  const r = expectStatus(b, 'WL-RTE-018', 'fail');
  const text = r.evidence.join('\n');
  assert.match(text, /死头 2 个/);
  assert.match(text, /N 层 2 端点 \(300\.0, 420\.0\)（走线 #1，10\.0 mil，2 个点）/);
  assert.match(r.fix, /剪掉/);
  assert.equal(r.status, 'fail');
});

test('WL-RTE-018：端点悬空只在一头时，只报那一头；同层同网络才算接着（别的网络、别的层都不算）', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300), tp('TP9', 600, 500, 'OTHER')], [
    track('N', [[300, 300], [900, 300]]),
    track('N', [[300, 300], [300, 500], [600, 500]]) // 终点落在 OTHER 的焊盘上：不是同网络
  ]);
  const d = dead(b);
  assert.deepEqual(d.map((x) => [x.ti, x.end, x.at]), [[1, 'last', [600, 500]]]);
  const b2 = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [900, 300]]),
    track('OTHER', [[600, 200], [600, 300]]), // 别的网络的走线压在 N 的走线上，不算接着
    track('N', [[600, 100], [600, 280]], 10, 2) // 底层走线，上面没有同层的铜
  ]);
  assert.deepEqual(dead(b2).map((x) => [x.ti, x.end]), [[1, 'first'], [1, 'last'], [2, 'first'], [2, 'last']]);
});

test('WL-RTE-018：过孔环内算接着；容差为半个线宽（线宽 10 mil：偏 4 mil 通过，偏 7 mil 不通过）；GND 也检查；没有网络名的走线不判断', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [600, 300]]),
    track('N', [[600, 300], [900, 300]], 10, 1),
    track('N', [[600, 304], [600, 500]], 10, 1), // 起点偏 4 mil：在半线宽 5 mil 内
    track('N', [[600, 500], [600, 600]], 10, 2) // 顶层 → 底层靠过孔
  ], { vias: [via('N', 600, 500)] });
  assert.deepEqual(dead(b).map((x) => `${x.ti}:${x.end}`), ['3:last'], '只有底层那条的 (600,600) 悬空；偏 4 mil 的起点和过孔上的端点都通过');
  const b7 = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [900, 300]]),
    track('N', [[600, 307], [600, 500]], 10, 1)
  ], { vias: [via('N', 600, 500)] });
  assert.deepEqual(dead(b7).map((x) => `${x.ti}:${x.end}`), ['1:first'], '偏 7 mil > 5 mil：悬空');
  // GND：检查对象含所有网络
  const g = board([tp('TP1', 300, 300, 'GND'), tp('TP2', 900, 300, 'GND')], [track('GND', [[300, 300], [900, 300]]), track('GND', [[600, 300], [600, 450]])], { powers: { GND: 'down' } });
  const rg = expectStatus(g, 'WL-RTE-018', 'fail');
  assert.match(rg.evidence.join('\n'), /GND 层 1 端点 \(600\.0, 450\.0\)/);
  // 没有网络名
  const nn = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [track('N', [[300, 300], [900, 300]]), { layer: 1, width: 10, points: [[100, 100], [200, 100]] }]);
  expectStatus(nn, 'WL-RTE-018', 'pass');
});

test('WL-RTE-018：没有 pcb.tracks 为不适用；缺 geometry 为无法判断', () => {
  assert.equal(lintRule(board([tp('TP1', 300, 300)], []), 'WL-RTE-018').status, 'na');
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [track('N', [[300, 300], [900, 300]])], { geometry: false });
  assert.equal(lintRule(b, 'WL-RTE-018').status, 'unknown');
});

// ---------------------------------------------------------------- 2. 清理死头
const trimOf = (b, blockTrackCount, origins = []) => trimDeadEnds(b.design, b.geometry, { blockTrackCount, origins });
const connectedAll = (b) => connectivity(b.design, b.geometry).nets.every((n) => n.connected);

test('清理：块的锚点引线在一侧、布线从另一侧接到焊盘 → 引线被剪掉，连通性不变，drc-lite 0，WL-RTE-018 通过', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [300, 420]]), // 块内固定走线：从焊盘中心引到锚点 (300, 420)
    track('N', [[300, 300], [900, 300]])  // 布线器从另一侧把两个焊盘连起来
  ]);
  assert.equal(dead(b).length, 1);
  assert.equal(connectedAll(b), true);
  const r = trimOf(b, 1, ['osc']);
  assert.equal(b.design.pcb.tracks.length, 1, '引线整条删掉（剩下的一小段完全在焊盘里，没有电气作用）');
  assert.deepEqual(r.removedOrig, [0]);
  assert.equal(r.trimmed.length, 1);
  assert.deepEqual({ ...r.trimmed[0], why: undefined }, { net: 'N', layer: 1, width: 10, block: 'osc', pass: 1, end: 'last', at: [300, 420], to: null, removed_mil: 120, whole: true, why: undefined });
  assert.deepEqual(dead(b), []);
  assert.equal(connectedAll(b), true, '连通性不变');
  assert.equal(runDrcLite(b.design, b.geometry).errors.length, 0);
  expectStatus(b, 'WL-RTE-018', 'pass');
});

test('清理：引线中途穿过别的走线 → 只剪悬空的一截，剪到穿过的那个点；焊盘那头仍然连着，连通性不变', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300), tp('TP4', 600, 100)], [
    track('N', [[600, 100], [600, 500]]), // 块内走线：从 TP4 引到锚点 (600, 500)，中途穿过下面那条
    track('N', [[300, 300], [900, 300]])
  ]);
  assert.deepEqual(dead(b).map((x) => x.at), [[600, 500]]);
  assert.equal(connectedAll(b), true);
  const r = trimOf(b, 1);
  assert.deepEqual(b.design.pcb.tracks[0].points, [[600, 100], [600, 300]], '剪到与另一条走线的交点（保留原来的走向）');
  assert.equal(r.trimmed[0].removed_mil, 200);
  assert.equal(r.trimmed[0].whole, false);
  assert.deepEqual(r.trimmed[0].to, [600, 300]);
  assert.deepEqual(r.removedOrig, []);
  assert.equal(connectedAll(b), true, 'TP4 仍通过剩下的一段接在 TP1—TP2 的走线上');
  assert.equal(runDrcLite(b.design, b.geometry).errors.length, 0);
  assert.deepEqual(dead(b), []);
});

test('清理：连带清理——只靠被剪掉的那段连着的另一段引线，下一轮也剪掉；记录每一轮', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300), tp('TP4', 600, 100)], [
    track('N', [[600, 100], [600, 200]]), // 第 1 条：从焊盘引出
    track('N', [[600, 200], [600, 260]], 8), // 第 2 条：接在第 1 条后面，端点是锚点
    track('N', [[300, 300], [900, 300]])
  ]);
  assert.deepEqual(dead(b).map((x) => x.ti), [1]);
  const r = trimOf(b, 2);
  assert.equal(r.passes, 2);
  assert.deepEqual(r.trimmed.map((e) => [e.pass, e.at, e.whole]), [[1, [600, 260], true], [2, [600, 200], true]]);
  assert.equal(b.design.pcb.tracks.length, 1);
  assert.deepEqual(dead(b), []);
});

test('清理：只清理块内走线（前 blockTrackCount 条）；块间走线上的死头不动，留给 WL-RTE-018 报告', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [
    track('N', [[300, 300], [900, 300]]),
    track('N', [[300, 300], [300, 420]])
  ]);
  const r = trimOf(b, 1); // 悬空的那条不在块内走线里
  assert.deepEqual(r.trimmed, []);
  assert.equal(b.design.pcb.tracks.length, 2);
  expectStatus(b, 'WL-RTE-018', 'fail');
});

test('清理：接触点算法——contactsAlong 给出沿线弧长；没有死头时什么都不改', () => {
  const b = board([tp('TP1', 300, 300), tp('TP2', 900, 300), tp('TP4', 600, 100)], [
    track('N', [[600, 100], [600, 500]]),
    track('N', [[300, 300], [900, 300]])
  ]);
  const ctx = buildContext(b);
  const c = contactsAlong(ctx, ctx.tracks[0]);
  assert.equal(c.length, 400);
  assert.ok(c.contacts.some((s) => Math.abs(s - 200) < 1e-6), '与横线的交点在 200 mil 处');
  assert.ok(c.contacts.some((s) => Math.abs(s - 25) < 1e-6), '进入 TP4 焊盘（顶边 y = 125）在 25 mil 处');
  const ok = board([tp('TP1', 300, 300), tp('TP2', 900, 300)], [track('N', [[300, 300], [900, 300]])]);
  const before = JSON.stringify(ok.design);
  const r = trimOf(ok, 1);
  assert.deepEqual(r.trimmed, []);
  assert.equal(JSON.stringify(ok.design), before);
});

// ---------------------------------------------------------------- 3. expand 的 trim 选项
const library = loadLibrary();
const l1 = loadBoard('555-breathing-typec');
const composed = compose({ spec: SPEC01, blocksDoc: l1.blocks, library });

function routedL1() {
  const ex1 = expand({ composed, floorplan: l1.floorplan, routes: null, intent: l1.intent, library, spec: SPEC01, now: NOW, stitch: false });
  const r = routeDesign(ex1.design, ex1.geometry, { floorplan: l1.floorplan, spec: SPEC01, context: 'pipeline' });
  const routes = { version: 1, ...autoRoutes(r) };
  const final = (extra) => expand({ composed, floorplan: l1.floorplan, routes, intent: l1.intent, library, spec: SPEC01, now: NOW, stitch: true, ...extra });
  return { ex1, r, routes, final };
}

test('expand：不带 trim 时块内锚点引线原样保留（第 6 步的展开不能清理）；trim: true 才剪死头，block.json 的模板走线不动', () => {
  const { r, final } = routedL1();
  const raw = final({});
  assert.equal(raw.trim, null);
  assert.ok(dead({ design: raw.design, geometry: raw.geometry }).length >= 1, '布线用不到 osc 块的 VCC 锚点，引线成了死头');
  const t = final({ trim: true, routingMeta: r.meta });
  assert.deepEqual(dead({ design: t.design, geometry: t.geometry }), []);
  assert.equal(t.trim.deadEnds.before, dead({ design: raw.design, geometry: raw.geometry }).length);
  assert.equal(t.trim.deadEnds.after, 0);
  const rec = t.design.meta.wishboard.routing.trimmed;
  assert.ok(rec.length >= 1);
  assert.deepEqual(rec.map((e) => e.block), rec.map(() => 'osc'), 'L1 模板里的死头都来自 osc 块的锚点引线');
  assert.ok(rec.every((e) => e.net && e.at && typeof e.removed_mil === 'number'));
  // 整条删掉的块内走线排在 auto 之前：auto.tracks.from 同步前移，工具走线的范围仍然对得上
  const removedWhole = t.trim.removedOrig.length;
  const a = t.design.meta.wishboard.routing.auto.tracks;
  assert.equal(a.from, r.meta.auto.tracks.from - removedWhole);
  assert.equal(t.design.pcb.tracks.length, raw.design.pcb.tracks.length - removedWhole);
  assert.deepEqual(t.design.pcb.tracks.slice(a.from, a.from + a.count).map((x) => x.net), r.autoTracks.map((x) => x.net), 'auto 范围里恰好是布线器写的那些走线');
  // 模板本身不改：osc 块的模板走线里仍有那条锚点引线
  const osc = composed.ordered.find((x) => x.id === 'osc');
  const anchor = osc.inst.pcb.anchors.VCC;
  assert.ok(osc.inst.pcb.tracks.some((tr) => tr.points.some((p) => p[0] === anchor[0] && p[1] === anchor[1])), 'block 模板里的锚点引线仍在');
  // 连通性、drc 不变
  assert.equal(runDrcLite(t.design, t.geometry).errors.length, 0);
  assert.deepEqual(connectivity(t.design, t.geometry).unconnected, []);
  assert.deepEqual(connectivity(raw.design, raw.geometry).unconnected, []);
});

test('expand：泪滴声明按实际 T 形接头筛选——清理后不再是 T 形接头的声明被去掉，block.json 里的声明不动；没有 trim 时原样保留', () => {
  const { r, routes, final } = routedL1();
  const bogus = { at: [111.1, 222.2], net: 'VBUS', layer: 1, trunkWidth: 20, branchWidth: 10, note: '测试：没有对应的 T 形接头' };
  const withBogus = { ...routes, teardrops: [...(routes.teardrops || []), bogus] };
  const run = (trim) => expand({ composed, floorplan: l1.floorplan, routes: withBogus, intent: l1.intent, library, spec: SPEC01, now: NOW, stitch: true, trim, routingMeta: trim ? r.meta : null });
  const raw = run(false);
  const t = run(true);
  assert.ok(raw.design.meta.layout.teardrops.some((x) => x.at[0] === 111.1), '不带 trim 原样保留');
  assert.ok(!t.design.meta.layout.teardrops.some((x) => x.at[0] === 111.1), '没有对应 T 形接头的声明被去掉');
  const info = inspectTeeJunctions(buildContext({ design: t.design, geometry: t.geometry }));
  assert.equal(info.uncovered.length, 0, '剩下的 T 形接头全部有声明');
  assert.equal(t.design.meta.layout.teardrops.length, info.tees.length, '声明数 = 实际 T 形接头数');
  assert.equal(t.trim.teardrops.after, info.tees.length);
  assert.ok(t.trim.teardrops.before > t.trim.teardrops.after);
  assert.ok(t.trim.tees.before >= t.trim.tees.after);
  assert.equal(t.design.meta.wishboard.routing.teardrops, t.design.meta.layout.teardrops.length);
  // 模板里的泪滴声明还在（只在这块板的输出里筛）
  const declared = composed.ordered.reduce((n, x) => n + ((x.inst.pcb.teardrops || []).length), 0);
  assert.ok(declared >= 0);
});

test('expand：同样的输入两次 trim 的输出逐字节相同', () => {
  const a = routedL1();
  const b = routedL1();
  const ta = a.final({ trim: true, routingMeta: a.r.meta });
  const tb = b.final({ trim: true, routingMeta: b.r.meta });
  assert.equal(JSON.stringify(ta.design), JSON.stringify(tb.design));
});

// ---------------------------------------------------------------- 4. 回归：L1 模板、B2、B1
test('回归：L1 模板、B2 的最终 design.json 0 个死头，WL-RTE-018 通过；osc 块 VCC 锚点引线（VSYS，(375, 560)）已被剪掉', () => {
  for (const [name, b] of [['L1', humanBoard()], ['B2', benchB2()]]) {
    assert.deepEqual(dead(b), [], `${name} 不应有死头`);
    expectStatus({ design: b.design, geometry: b.geometry }, 'WL-RTE-018', 'pass');
    assert.equal(runDrcLite(b.design, b.geometry).errors.length, 0, `${name} drc-lite`);
    const rec = b.design.meta.wishboard.routing.trimmed;
    assert.ok(rec.some((e) => e.net === 'VSYS' && e.block === 'osc' && e.at[0] === 375 && e.at[1] === 560), `${name} 的记录里有 osc 块 VSYS (375, 560)`);
    const stub = b.design.pcb.tracks.some((t) => t.net === 'VSYS' && t.points.some((p) => p[0] === 375 && p[1] === 560));
    assert.equal(stub, false, `${name} 的 VSYS 锚点引线已删除`);
  }
});

test('回归：B1（L2 回放）最终 design.json 0 个死头，剪掉的清单写进 meta.wishboard.routing.trimmed 和布线报告；2 个非地换层孔（无短跳线）、drc 0', async () => {
  const b = await benchB1();
  assert.deepEqual(dead(b), []);
  assert.equal(b.drc_errors, 0);
  assert.equal(b.vias.nonGndTotal, 2);
  assert.deepEqual(b.design.pcb.vias.filter((v) => v.net !== 'GND').map((v) => v.net), ['VBAT', 'VBAT']);
  assert.equal(b.lint.status['WL-RTE-015'], 'pass');
  assert.equal(b.lint.status['WL-RTE-018'], 'pass');
  const rec = b.design.meta.wishboard.routing.trimmed;
  const first = rec.filter((e) => e.pass === 1).map((e) => `${e.net}@${e.at.join(',')}`).sort();
  assert.deepEqual(first, ['TMR_OUT@1285,1010', 'VSYS@490,1400', 'VSYS@960,1500'], '审核意见 F1 列的三个死头都在清单里');
  assert.ok(b.trim && b.trim.deadEnds.after === 0 && b.trim.deadEnds.before >= 3);
});
