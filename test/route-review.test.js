// 任务 04e 综合测试（纯合成板，不依赖任何用户工程）：
//   1. 2.1 compare 顶层接地铜占比与死铜口径（最大占比/岛数仅参考）
//   2. 2.2/2.3 hotspots plane_cut 新口径 + 可简化弯逐条 edit 校验（合法可照抄、撞禁区不给建议）
//   3. 2.4 工具地过孔让位与补回、扇出过孔补不回时整组回滚、作者/模型过孔不让位 + 2.5 两处小修
//   4. 3 多方案布线：并行度不影响结果、需要判断不替换、备选最多 2 个、确定性逐字节一致
//   5. 4 复查回路：自动采用、不自动采用、pick 更差首行提示、拒绝未布通/DRC>0、轮数上限、非法 edits 不计轮数、输出行数上限
//   6. 5 流水线：L2 复查采用后 check 逐字节不变、改 floorplan 后模型线按合法性保留/去掉、L3 不写 routes.json 且须 review done、块内模板走线不可改
import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoard, holeFootprint, track, via } from './helpers.js';
import { compareRouting, formatCompare } from '../src/metrics/compare.js';
import { validateWith } from '../src/schema/index.js';
import { findHotspots, formatHotspots } from '../src/route/hotspots.js';
import { editRoutes, formatEditReport } from '../src/route/edit.js';
import { routeDesign } from '../src/route/router.js';
import { formatRoute } from '../src/route/report.js';
import { writeProvenance, routesHash } from '../src/route/provenance.js';
import { routeVariants, routeVariantsSync, selectBestVariant } from '../src/route/variants.js';
import {
  reviewStart, reviewShow, reviewTry, reviewPick, reviewDone,
  formatReviewShow, formatReviewTry, formatReviewPick, formatReviewDone
} from '../src/route/review.js';
import { replayCase } from '../src/cases/replay.js';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState, saveState, verifiedHashes } from '../src/pipeline/state.js';
import { run as routeStep } from '../src/pipeline/impl/route.js';

const cleanup = [];
after(() => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = (prefix = 'wish-04e-') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(d);
  return d;
};
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const TH_PAD = holeFootprint(60, 32);

// ---------------------------------------------------------------- 1. 第 2.1 节与审核意见第 1 节：compare 顶层地平面口径
test('04e-2.1：顶层只看接地铜占比（±1 百分点），顶层死铜数/死铜面积/最大占比/岛数均标参考不参与判定；底层口径不变', () => {
  const mk = (p1, p2) => ({
    connectivity: { routed: 10, total: 10, ratio: '10/10', unconnected: [], unconnectedCount: 0 },
    drc: { errors: 0, warnings: 0, byCode: {} },
    vias: { total: 4, nonGnd: 2, gnd: 2, thermal: 0 },
    shortJumpers: { count: 0, jumpMax: 200 },
    planes: [
      { layer: 1, islands: 10, maxShare: 0.95, liveShare: 0.994, deadCount: 2, deadArea_mil2: 600, pourableArea_mil2: 100000, ...p1 },
      { layer: 2, islands: 1, maxShare: 1.0, liveShare: 1.0, deadCount: 0, deadArea_mil2: 0, pourableArea_mil2: 100000, ...p2 }
    ],
    sensitiveZones: { count: 0, trackCount: 0, viaCount: 0 },
    length: { nonGnd_mil: 1000, total_mil: 1000, bottomNonGnd_mil: 100 },
    detours: { count: 0, maxRatio: 1 },
    bends: { total: 20, smallSteps: 0, zigzags: 0, simplifiable: 0 },
    diagonals: { count: 0, max_mil: 0, overDiagMax: 0, non45: 0, diagMax: 50 },
    deadEnds: { count: 0 },
    tees: { total: 0, covered: 0, uncovered: 0 }
  });

  const a = mk({}, {});
  // 顶层 maxShare 95% -> 40%、岛数 10 -> 26、死铜数 2 -> 9、死铜面积 600 -> 1200，只要 liveShare 变化 ≤ 1 个百分点 → 持平，且四项均标参考
  const bSame = mk({ maxShare: 0.40, islands: 26, liveShare: 0.988, deadCount: 9, deadArea_mil2: 1200 }, {});
  const cmpSame = compareRouting(a, bSame);
  assert.equal(cmpSame.verdict, 'same');
  const txt = formatCompare(cmpSame);
  assert.match(txt, /\[参考\] 顶层地平面死铜数.*参考，不参与判定/);
  assert.match(txt, /\[参考\] 顶层地平面死铜面积\(mil²\).*参考，不参与判定/);
  assert.match(txt, /\[参考\] 顶层地平面最大占比.*参考，不参与判定/);
  assert.match(txt, /\[参考\] 顶层地平面岛数.*参考，不参与判定/);

  // 顶层接地铜占比下降超过 1 个百分点 → 第 2 级判更差
  const bLowLive = mk({ liveShare: 0.95, deadCount: 5, deadArea_mil2: 5000 }, {});
  const cmpLowLive = compareRouting(a, bLowLive);
  assert.equal(cmpLowLive.verdict, 'worse');
  assert.equal(cmpLowLive.decidedByTier, 2);

  // 底层死铜数增加超出容差 → 第 2 级仍判更差（底层口径不变）
  const bBotDead = mk({}, { deadCount: 3, deadArea_mil2: 3000, maxShare: 0.97, islands: 4 });
  const cmpBotDead = compareRouting(a, bBotDead);
  assert.equal(cmpBotDead.verdict, 'worse');
  assert.equal(cmpBotDead.decidedByTier, 2);
});

// ---------------------------------------------------------------- 2. 第 2.2、2.3 节：plane_cut 与可简化弯校验
test('04e-2.2/2.3：顶层无死铜且底层完整时不报 plane_cut；可简化弯合法给可照抄 edits，穿过晶振禁区不给建议', () => {
  // 构造两块区域：
  //   - S1 顶层 4 弯可简化，且简化路径畅通无阻 → 应给出 verified=true + suggestedEdits，照抄执行合法连通不变差
  //   - S2 顶层 3 弯绕过晶振 Y1，简化直连会穿过 Y1 下方禁区 → 应 verified=false、无 suggestedPoints/suggestedEdits 且写明撞到晶振
  //   - 顶层左右两块地铜各有一个地过孔（无死铜，虽然被线分开成多岛）；底层无信号线（完整） → plane_cut 必须为 0！
  const b = makeBoard({
    width: 1100, height: 700,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [700, 230, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [220, 500, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [580, 500, 0], pins: { 1: 'S2' } },
      // 晶振 Y1 位于 (400, 500) 顶层，其下方双层外扩 20 mil 为异网禁走线区（WL-SIG-006）
      { id: 'Y1', ic: 'XTAL-12MHz', kind: 'crystal', fp: 'R0603', at: [400, 500, 0], pins: { 1: 'XT1', 2: 'XT2' } },
      { id: 'G1', fp: TH_PAD, at: [950, 120, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      // S1 可安全简化的弯（与 04d2-0.6 同形，简化后合法、连通、不变差）
      track('S1', [[100, 150], [220, 150], [240, 170], [240, 210], [260, 230], [700, 230]], 10, 1),
      // S2 在底层绕过顶层晶振 Y1 下方禁区（底层无 Y1 焊盘铜，WL-RTE-016 会建议直线穿过 Y1 下方，但 edit 的 WL-SIG-006 检查会挡住）
      track('S2', [[220, 500], [310, 500], [340, 530], [340, 570], [370, 600], [430, 600], [460, 570], [460, 530], [490, 500], [580, 500]], 10, 2)
    ],
    vias: [
      via('S2', 220, 500),
      via('S2', 580, 500),
      via('GND', 150, 380),
      via('GND', 400, 80),
      via('GND', 400, 660),
      via('GND', 800, 400)
    ],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2] }] } }
  });
  writeProvenance(b.design, ['tool', 'tool'], ['tool', 'tool', 'tool', 'tool', 'tool', 'tool']);

  const hs = findHotspots(b.design, b.geometry);
  assert.equal(hs.byKind.plane_cut || 0, 0, `顶层无死铜且底层完整时不应报 plane_cut，实际：${JSON.stringify(hs.byKind)}`);

  const h0 = routesHash(b.design);
  let verifiedCount = 0;
  let rejectedCount = 0;
  for (const h of hs.all) {
    for (const p of h.problems) {
      if (p.kind !== 'simplifiable_bend') continue;
      if (p.verified === true) {
        verifiedCount += 1;
        assert.ok(Array.isArray(p.suggestedEdits) && p.suggestedEdits.length >= 2);
        const er = editRoutes(b.design, b.geometry, { version: 1, routesHash: h0, edits: p.suggestedEdits });
        assert.equal(er.ok, true, `清单给出的建议必须可直接执行：${JSON.stringify(er.report.failures)}`);
        assert.equal(er.metricsAfter.drc.errors, 0);
        assert.equal(er.metricsAfter.connectivity.unconnected.length, 0);
        assert.notEqual(er.report.compare.verdict, 'worse');
      } else if (p.verified === false) {
        rejectedCount += 1;
        assert.equal(p.suggestedPoints, undefined, '走不通的弯不能给 suggestedPoints');
        assert.equal(p.suggestedEdits, undefined, '走不通的弯不能给 suggestedEdits');
        assert.match(p.detail, /未给建议走法：简化后会/);
      }
    }
  }
  assert.ok(verifiedCount >= 1, 'S1 应给出已校验的可照抄 edits');
  assert.ok(rejectedCount >= 1, 'S2 绕晶振的弯若检出可简化应被 edit 拦截且不给建议');
  const txt = formatHotspots(hs);
  assert.match(txt, /可照抄 edits/);
});

// ---------------------------------------------------------------- 3. 第 2.4、2.5 节：地过孔让位与两处小修
test('04e-2.4：工具地过孔自动让位并补回；扇出过孔补不回时整组回滚；作者/模型地过孔不让位', () => {
  // (a) 工具缝合地过孔挡住 draw → 自动让开并补回
  const b1 = makeBoard({
    width: 800, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [120, 300, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [680, 300, 0], pins: { 1: 'SIG' } },
      { id: 'G1', fp: TH_PAD, at: [100, 100, 0], pins: { 1: 'GND' } }
    ],
    tracks: [track('SIG', [[120, 300], [120, 420], [680, 420], [680, 300]], 10, 1)],
    vias: [via('GND', 400, 300)], // 正挡在 (120,300)→(680,300) 直线路径上
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  writeProvenance(b1.design, ['tool'], ['tool']);
  b1.design.meta.wishboard.routing.auto = { stitchVias: ['40000,30000'] };

  const rYield = editRoutes(b1.design, b1.geometry, {
    version: 1,
    routesHash: routesHash(b1.design),
    edits: [
      { op: 'rip', targets: ['t1'], reason: '改直 SIG' },
      { op: 'draw', net: 'SIG', layer: 1, width: 10, points: [[120, 300], [680, 300]], reason: 'SIG 顶层直连，挡路工具地过孔应让位' }
    ]
  });
  assert.equal(rYield.ok, true, JSON.stringify(rYield.report.failures));
  assert.equal(rYield.report.groundVias.yielded, 1);
  assert.deepEqual(rYield.report.groundVias.yieldedIds, ['v1']);
  assert.ok(rYield.report.groundVias.restored >= 1, '让开后应补回地过孔');
  assert.equal(rYield.metricsAfter.drc.errors, 0);
  assert.match(formatEditReport(rYield.report), /地过孔让位与补回：让开 1 个（v1），补回/);

  // (b) 作者或模型打的地过孔不让位
  for (const src of ['author', 'model']) {
    const bx = JSON.parse(JSON.stringify(b1.design));
    writeProvenance(bx, ['tool'], [src]);
    const rx = editRoutes(bx, b1.geometry, {
      version: 1,
      routesHash: routesHash(bx),
      edits: [
        { op: 'rip', targets: ['t1'], reason: '改直 SIG' },
        { op: 'draw', net: 'SIG', layer: 1, width: 10, points: [[120, 300], [680, 300]], reason: `测试 ${src} 过孔不让位` }
      ]
    });
    assert.equal(rx.ok, false, `${src} 来源的地过孔不得让位`);
  }

  // (c) 扇出过孔让开后，若该贴片地焊盘周围被底层其他铜线完全堵死无法补回自己的地过孔 → 整组不执行（fanout_lost）
  //     底层（层 2）用一排密铺的异网宽走线把 GSMD(300,300) 周边 100 mil 仅留 (300,360) 一处空位，
  //     这样顶层 SIG(y=360) 畅通无阻但占掉 (300,360) 后，GSMD 无法再打任何新地过孔！
  const botBlockers = [];
  for (let y = 190; y <= 410; y += 22) {
    if (Math.abs(y - 360) <= 18) {
      // y=360 这一行只在 x=300 留出一个 36 mil 的窗口，其余全封死
      botBlockers.push(track('BLK', [[180, y], [270, y]], 20, 2));
      botBlockers.push(track('BLK', [[330, y], [420, y]], 20, 2));
    } else {
      botBlockers.push(track('BLK', [[180, y], [420, y]], 20, 2));
    }
  }
  const bFan = makeBoard({
    width: 600, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 360, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [500, 360, 0], pins: { 1: 'SIG' } },
      { id: 'GSMD', fp: 'TP', at: [300, 300, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      track('SIG', [[100, 360], [100, 480], [500, 480], [500, 360]], 10, 1),
      track('GND', [[300, 300], [300, 360]], 12, 1), // 扇出引线连到 (300, 360) 的地过孔
      ...botBlockers
    ],
    vias: [via('GND', 300, 360)],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2] }] } }
  });
  writeProvenance(bFan.design, ['tool', 'tool', ...botBlockers.map(() => 'author')], ['tool']);
  const rLost = editRoutes(bFan.design, bFan.geometry, {
    version: 1,
    routesHash: routesHash(bFan.design),
    edits: [
      { op: 'rip', targets: ['t1'], reason: '试图占掉唯一地扇出过孔位置' },
      { op: 'draw', net: 'SIG', layer: 1, width: 10, points: [[100, 360], [500, 360]], reason: '横穿 (300,360) 挤走地扇出过孔' }
    ]
  });
  assert.equal(rLost.ok, false, '扇出过孔补不回来时必须整组不执行');
  assert.ok(rLost.report.failures.some((f) => f.errors.some((e) => e.kind === 'fanout_lost')));
});

test('04e-2.5：局部重布持平时不显示“（null）”；区域选中 > 40% 网络给提醒并照常执行', () => {
  const b = makeBoard({
    width: 600, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [450, 150, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [100, 260, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [450, 260, 0], pins: { 1: 'S2' } },
      { id: 'C1', fp: 'TP', at: [100, 380, 0], pins: { 1: 'S3' } },
      { id: 'C2', fp: 'TP', at: [450, 380, 0], pins: { 1: 'S3' } },
      { id: 'G1', fp: TH_PAD, at: [530, 100, 0], pins: { 1: 'GND' } }
    ],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const r0 = routeDesign(b.design, b.geometry, { stitch: false });
  assert.equal(r0.ok, true);
  // 选中整个板面（3/3 = 100% > 40%），结果与原版持平
  const rLoc = routeDesign(r0.design, b.geometry, { only: '[50, 50, 550, 450]', stitch: false });
  assert.equal(rLoc.ok, true);
  assert.ok(rLoc.report.localReroute.tooBroadWarning, '应给出范围太大提醒');
  assert.match(rLoc.report.localReroute.tooBroadWarning, /范围太大，比整板重布还慢，建议缩小范围或整板重布/);
  const txt = formatRoute(rLoc.report);
  assert.match(txt, /范围太大，比整板重布还慢/);
  assert.ok(!txt.includes('持平（null）'), `持平汇总行不能含 (null)：\n${txt}`);
  if (rLoc.report.localReroute.compare.verdict === 'same') {
    assert.match(txt, /前后 compare：持平(?![（(]null)/);
  }
});

// ---------------------------------------------------------------- 4. 第 3 节与审核意见第 1 节：多方案并行布线与确定性
test('04e-3：selectBestVariant “需要判断”不替换、备选按“非地过孔 + 短跳线”升序取前 2 个（同分按清单顺序）', () => {
  const mkMetrics = (vias, jmp, len, bnd) => ({
    connectivity: { routed: 4, total: 4, ratio: '4/4', unconnected: [], unconnectedCount: 0 },
    drc: { errors: 0, warnings: 0, byCode: {} },
    vias: { total: vias, nonGnd: vias, gnd: 0, thermal: 0 },
    shortJumpers: { count: jmp, jumpMax: 200 },
    planes: [
      { layer: 1, islands: 1, maxShare: 1, liveShare: 1, deadCount: 0, deadArea_mil2: 0, pourableArea_mil2: 100000 },
      { layer: 2, islands: 1, maxShare: 1, liveShare: 1, deadCount: 0, deadArea_mil2: 0, pourableArea_mil2: 100000 }
    ],
    sensitiveZones: { count: 0, trackCount: 0, viaCount: 0 },
    length: { nonGnd_mil: len, total_mil: len, bottomNonGnd_mil: 0 },
    detours: { count: 0, maxRatio: 1 },
    bends: { total: bnd, smallSteps: 0, zigzags: 0, simplifiable: 0 },
    diagonals: { count: 0, max_mil: 0, overDiagMax: 0, non45: 0, diagMax: 50 },
    deadEnds: { count: 0 },
    tees: { total: 0, covered: 0, uncovered: 0 }
  });
  const mkItem = (id, hash, m) => ({
    variant: { id, name: id, rationale: id, params: {} },
    result: { ok: true, design: { id }, report: { stats: {} } },
    metrics: m,
    routesHash: hash,
    elapsed_ms: 10
  });
  // v0: 4 vias, 0 jmp, 1000 len, 10 bends
  // m1: 3 vias, 1 jmp (和=4), 1200 len → worse（短跳线增加）
  // m2: 2 vias, 1 jmp (和=3), 1200 len → worse（短跳线增加）
  // m3: 1 via,  0 jmp (和=1), 1300 len → mixed（最少！）
  // m4: 3 vias, 0 jmp (和=3), 1200 len → mixed（m2 已因短跳线被淘汰）
  const picked = selectBestVariant([
    mkItem('default', 'h0', mkMetrics(4, 0, 1000, 10)),
    mkItem('m1', 'h1', mkMetrics(3, 1, 1200, 10)),
    mkItem('m2', 'h2', mkMetrics(2, 1, 1200, 10)),
    mkItem('m3', 'h3', mkMetrics(1, 0, 1300, 10)),
    mkItem('m4', 'h4', mkMetrics(3, 0, 1200, 10))
  ], { concurrency: 2, wall_ms: 20 });
  assert.equal(picked.report.variants.winnerIndex, 0, 'mixed 不得替换当前最优');
  assert.equal(picked.alternatives.length, 2, '备选版最多保留 2 个');
  assert.deepEqual(picked.alternatives.map((a) => a.id), ['m3', 'm4']);
});

test('04e-3/8：多方案并行度 1 vs 最大结果逐字节相同，且两次运行完全确定', async () => {
  const b = makeBoard({
    width: 700, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 120, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [600, 360, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [100, 360, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [600, 120, 0], pins: { 1: 'S2' } },
      { id: 'G1', fp: TH_PAD, at: [350, 440, 0], pins: { 1: 'GND' } }
    ],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const rConc1 = await routeVariants(b.design, b.geometry, { variants: 3, concurrency: 1, stripTracks: true, stitch: true });
  const rConc3 = await routeVariants(b.design, b.geometry, { variants: 3, concurrency: 3, stripTracks: true, stitch: true });
  const rSync3 = routeVariantsSync(b.design, b.geometry, { variants: 3, concurrency: 3, stripTracks: true, stitch: true });
  assert.equal(rConc1.ok, true);
  assert.equal(JSON.stringify(rConc1.design), JSON.stringify(rConc3.design), '并行度 1 与 3 结果必须逐字节相同');
  assert.equal(JSON.stringify(rConc1.design), JSON.stringify(rSync3.design), '同步与异步多方案结果必须逐字节相同');
  assert.equal(rConc1.report.variants.winnerIndex, rConc3.report.variants.winnerIndex);
});

// ---------------------------------------------------------------- 5. 第 4 节：wish route review 复查回路
test('04e-4：review 回路覆盖自动采用、不采用、连续 2 轮提示、pick 更差与拒绝未布通、非法 edits 不计轮数、轮数上限、输出行数限制', async () => {
  const dir = path.join(tmpDir('wish-rev-'), 'session');
  // 构造带 1 处短跳线的板作为 v0（--keep）
  const b = makeBoard({
    width: 800, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [120, 300, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [680, 300, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [120, 450, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [680, 450, 0], pins: { 1: 'S2' } },
      { id: 'G1', fp: TH_PAD, at: [720, 120, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      track('S1', [[120, 300], [360, 300]], 10, 1),
      track('S1', [[360, 300], [440, 300]], 10, 2), // 短跳线
      track('S1', [[440, 300], [680, 300]], 10, 1),
      track('S2', [[120, 450], [680, 450]], 10, 1)
    ],
    vias: [via('S1', 360, 300), via('S1', 440, 300)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  writeProvenance(b.design, ['tool', 'tool', 'tool', 'tool'], ['tool', 'tool']);

  const st = await reviewStart({ dir, design: b.design, geometry: b.geometry, keep: true, maxRounds: 4 });
  assert.equal(st.ok, true);

  // show 输出 ≤ 60 行
  const sh = reviewShow({ dir, noPng: true });
  const shTxt = formatReviewShow(sh);
  assert.ok(shTxt.split('\n').length <= 60, `show 超过 60 行：${shTxt.split('\n').length}`);
  const h0 = sh.routesHash;

  // (a) 不合法 edits（越界/撞线）→ 整组不执行，不消耗轮数，但记入 review.json
  const badRes = await reviewTry({
    dir,
    goal: '测试非法 edits 不计轮数',
    edits: {
      version: 1,
      routesHash: h0,
      edits: [{ op: 'draw', net: 'S1', layer: 1, width: 10, points: [[120, 300], [120, 450]], reason: '故意撞 S2 焊盘' }]
    },
    noPng: true
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.consumedRound, false);
  assert.equal(badRes.review.roundsUsed, 0);
  assert.ok(badRes.review.history.some((x) => x.type === 'try_rejected'));

  // (b) 消除短跳线 → 相对当前版更好且相对 v0 不更差 → 自动采用为 v1，try 输出 ≤ 30 行
  const goodRes = await reviewTry({
    dir,
    goal: '消除 S1 短跳线',
    edits: {
      version: 1,
      routesHash: h0,
      edits: [
        { op: 'rip', targets: ['t1', 't2', 't3', 'v1', 'v2'], reason: '拆掉短跳线' },
        { op: 'draw', net: 'S1', layer: 1, width: 10, points: [[120, 300], [680, 300]], reason: '顶层直连' }
      ]
    },
    noPng: true
  });
  assert.equal(goodRes.ok, true);
  assert.equal(goodRes.autoAdopted, true);
  assert.equal(goodRes.review.current, 'v1');
  assert.equal(goodRes.review.roundsUsed, 1);
  assert.ok(formatReviewTry(goodRes).split('\n').length <= 30);

  // (c) 制造一个断开的版本 v2 → 不自动采用，且 pick 必须拒绝！
  const h1 = goodRes.routesHash;
  const openRes = await reviewTry({
    dir,
    goal: '拆掉 S2 造成未布通',
    edits: {
      version: 1,
      routesHash: h1,
      edits: [{ op: 'rip', targets: ['t1'], reason: '删掉 S2 制造未布通' }]
    },
    noPng: true
  });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.autoAdopted, false);
  assert.equal(openRes.review.current, 'v1');
  assert.throws(() => reviewPick({ dir, version: 'v2', reason: '想选未布通版' }), /未布通|不能选用/);

  // (d) 再改一个比 v0 更差但全通且 0 DRC 的版本 v3（给 S2 多打 2 孔并绕大圈）→ 连续 2 轮未变好触发“可以考虑结束”提示
  const worseRes = await reviewTry({
    dir,
    from: 'v0',
    goal: '把 S2 也换到底层测试更差版本',
    edits: {
      version: 1,
      routesHash: h0,
      edits: [
        { op: 'rip', targets: ['t4'], reason: '拆掉 S2 顶层直连' },
        { op: 'draw', net: 'S2', layer: 1, width: 10, points: [[120, 450], [200, 450]], vias: [{ at: [200, 450] }, { at: [600, 450] }], reason: 'S2 换到底层' },
        { op: 'draw', net: 'S2', layer: 2, width: 10, points: [[200, 450], [600, 450]], reason: 'S2 底层段' },
        { op: 'draw', net: 'S2', layer: 1, width: 10, points: [[600, 450], [680, 450]], reason: 'S2 回顶层' }
      ]
    },
    noPng: true
  });
  assert.equal(worseRes.ok, true);
  assert.equal(worseRes.autoAdopted, false);
  assert.ok(worseRes.considerStopHint, '连续两轮未变好应提示可以考虑结束');
  assert.match(formatReviewTry(worseRes), /可以考虑结束/);

  // (e) pick v3（比 v0 更差但 0 DRC 全通）→ 允许，且首行写明“比默认版更差：差在……”和理由
  const pk = reviewPick({ dir, version: 'v3', reason: '预留顶层测试通道' });
  assert.ok(pk.worseNotice);
  const pkFirstLine = formatReviewPick(pk).split('\n')[0];
  assert.match(pkFirstLine, /^比默认版更差：差在.*预留顶层测试通道/);

  // (f) 用满第 4 轮后再试改 → 达到轮数上限被拒
  await reviewTry({
    dir,
    from: 'v1',
    goal: '第 4 轮持平改动',
    edits: { version: 1, routesHash: h1, edits: [{ op: 'rip', targets: ['t2'], reason: '重画 S1' }, { op: 'draw', net: 'S1', layer: 1, width: 10, points: [[120, 300], [680, 300]], reason: '原样重画' }] },
    noPng: true
  });
  await assert.rejects(() => reviewTry({
    dir,
    goal: '超限第 5 轮',
    edits: { version: 1, routesHash: h1, edits: [{ op: 'rip', targets: ['t2'], reason: 'x' }] },
    noPng: true
  }), /轮数上限/);

  // (g) 重新 pick v3 后 review done：首行与 report.md 首行均写明“比默认版更差”
  reviewPick({ dir, version: 'v3', reason: '最终决定保留顶层通道' });
  const dn = await reviewDone({ dir, reason: '确认保留顶层通道' });
  assert.match(formatReviewDone(dn).split('\n')[0], /^比默认版更差：差在/);
  assert.match(fs.readFileSync(dn.reportPath, 'utf8').split('\n')[0], /^比默认版更差：差在/);
});

// ---------------------------------------------------------------- 6. 第 5 节：流水线集成（L2 不冲掉、改 floorplan 保留/丢弃模型线、块内模板保护）
test('04e-5：L2 复查采用后 check 逐字节不变、verified 按规则失效；改 floorplan 后合法 model 保留、非法 model 去掉并说明；块内模板线不可改', async () => {
  const rep = await replayCase('01', { level: 'L2', keep: true });
  cleanup.push(path.dirname(rep.work));
  assert.equal(rep.stopped.step, 'build');
  const work = rep.work;

  // 在流水线目录直接跑 wish route edit 必须继续拒绝，提示改用 wish route review
  const dInit = readJson(path.join(work, 'design.json'));
  const gInit = readJson(path.join(work, 'geometry.json'));
  assert.throws(
    () => editRoutes(dInit, gInit, { version: 1, routesHash: routesHash(dInit), edits: [{ op: 'rip', targets: ['t1'], reason: 'test' }] }, { designPath: path.join(work, 'design.json') }),
    /wish route review/
  );

  // 模拟此前已校验（verified）
  const st0 = loadState(work);
  st0.verified = { at: new Date().toISOString(), hashes: verifiedHashes(work) };
  saveState(work, st0);

  // 启动复查
  await reviewStart({ work });
  const sh = reviewShow({ work, noPng: true });

  // (a) 点到功能块内部模板走线（t1 属于某个功能块模板）→ 拒绝且指明所属块、不计轮数
  const blkTrackMeta = dInit.meta.wishboard.blockTracks || [];
  assert.ok(blkTrackMeta.length > 0, 'expand 应记录块内模板走线');
  const blkTry = await reviewTry({
    work,
    goal: '尝试修改块内模板走线',
    edits: { version: 1, routesHash: sh.routesHash, edits: [{ op: 'rip', targets: ['t1'], reason: '测试块内走线保护' }] },
    noPng: true
  });
  assert.equal(blkTry.ok, false);
  assert.equal(blkTry.consumedRound, false);
  assert.ok(blkTry.failures.some((f) => f.errors.some((e) => e.kind === 'protected_block' && e.block)));

  // (b) 用 edits 把两条块间线重画为 model 来源（保留 VBUS，另加一条模型线），pick 并 done
  const vbusIdx = dInit.pcb.tracks.findIndex((t, i) => t.net === 'VBUS' && i >= blkTrackMeta.length);
  assert.ok(vbusIdx >= 0, '应存在块间 VBUS 走线');
  const vbusT = dInit.pcb.tracks[vbusIdx];
  const tryRes = await reviewTry({
    work,
    goal: '以模型来源确认 VBUS 走线',
    edits: {
      version: 1,
      routesHash: sh.routesHash,
      edits: [
        { op: 'rip', targets: [`t${vbusIdx + 1}`], reason: '重画 VBUS 为 model 来源' },
        { op: 'draw', net: vbusT.net, layer: vbusT.layer, width: vbusT.width, points: vbusT.points, reason: '模型确认 VBUS 路径' }
      ]
    },
    noPng: true
  });
  assert.equal(tryRes.ok, true, JSON.stringify(tryRes.failures));
  reviewPick({ work, version: tryRes.version, reason: '固定 VBUS 为模型确认走线' });
  await reviewDone({ work, reason: 'L2 复查完成' });

  // 记下 design.json 原始字节，再运行 wish check --work：
  //   1. state.verified 应因 design.json 改动而失效（verify_stale）
  //   2. 第 7 步直接恢复采用版本，不重布，design.json 逐字节不变！
  const adoptedBytes = fs.readFileSync(path.join(work, 'design.json'), 'utf8');
  const chkAfter = await runCheck(work);
  assert.equal(chkAfter.step.id, 'route');
  assert.equal(chkAfter.ok, true, JSON.stringify(chkAfter.result?.issues));
  assert.equal(fs.readFileSync(path.join(work, 'design.json'), 'utf8'), adoptedBytes, '输入未变时再次 check，design.json 必须逐字节不变');
  assert.equal(chkAfter.state.verified, undefined, 'verified 应按规则失效');
  assert.ok(chkAfter.state.verify_stale, '应记录 verify_stale');

  // (c) 改 floorplan.json（把一块平移，使已保存的一条 model 走线合法、另一条坐标固定的 model 走线撞块变非法）→ 重布并逐条说明
  const rDoc = readJson(path.join(work, 'routes.json'));
  const fpFile = path.join(work, 'floorplan.json');
  const fp = readJson(fpFile);
  // 把 led 块远离 osc 方向微调（向下移 20 mil），同时在 routes.json 里加一条穿过 led 新焊盘区域的非法 model 线（原 VBUS 模型线仍合法）
  const moveId = Object.keys(fp.blocks).find((k) => k === 'led') || Object.keys(fp.blocks)[0];
  fp.blocks[moveId].y -= 20;
  const badModelTrack = {
    net: 'TMR_OUT',
    layer: 1,
    width: 10,
    from: [fp.blocks[moveId].x + 20, fp.blocks[moveId].y + 20],
    to: [fp.blocks[moveId].x + 200, fp.blocks[moveId].y + 20],
    source: 'model'
  };
  rDoc.tracks.unshift(badModelTrack);
  fs.writeFileSync(path.join(work, 'routes.json'), `${JSON.stringify(rDoc, null, 2)}\n`);
  fs.writeFileSync(fpFile, `${JSON.stringify(fp, null, 2)}\n`);

  const c5 = await runCheck(work);
  assert.equal(c5.step.id, 'floorplan');
  assert.equal(c5.ok, true, JSON.stringify(c5.result?.issues));
  const c6 = await runCheck(work);
  assert.equal(c6.step.id, 'expand');
  assert.equal(c6.ok, true);
  const c7 = await runCheck(work);
  assert.equal(c7.step.id, 'route');
  assert.equal(c7.ok, true, JSON.stringify(c7.result?.issues));
  const notes7 = (c7.result.notes || []).join('\n');
  assert.match(notes7, /布线输入已变化.*重新布线/, notes7);
  assert.match(notes7, /保留 1\/2 条走线/, notes7);
  assert.match(notes7, /去掉不合法的模型走线 TMR_OUT/, notes7);
});

test('04e-审核第1/2/3节：顶层死铜热点归第3级末尾且需 ≥0.5% 门槛；升级版本/改方案数不冲掉已采用版；快照哈希不符时不盲用；三份文档 JSON 示例均通过 schema 校验', async () => {
  // (a) 顶层大片死铜（去掉该线使 liveShare 提高 >> 0.5 个百分点）归第 3 级且排在短跳线之后；微弱死铜不报
  const bTopCut = makeBoard({
    width: 800, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [400, 40, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [400, 560, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [100, 300, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [300, 300, 0], pins: { 1: 'S2' } },
      { id: 'G1', fp: TH_PAD, at: [120, 120, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      // S1 顶层纵贯整板，把右侧半块板变成大片顶层死铜（去掉可提高 liveShare ~45%）
      track('S1', [[400, 40], [400, 560]], 12, 1),
      // S2 制造一处第 3 级短跳线
      track('S2', [[100, 300], [160, 300]], 10, 1),
      track('S2', [[160, 300], [240, 300]], 10, 2),
      track('S2', [[240, 300], [300, 300]], 10, 1)
    ],
    vias: [via('S2', 160, 300), via('S2', 240, 300), via('GND', 120, 480)],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2] }] } }
  });
  writeProvenance(bTopCut.design, ['tool', 'tool', 'tool', 'tool'], ['tool', 'tool', 'tool']);
  const hsTop = findHotspots(bTopCut.design, bTopCut.geometry, { top: 20 });
  const topCut = hsTop.hotspots.find((h) => h.kind === 'plane_cut' && h.layer === 1);
  const jmpItem = hsTop.hotspots.find((h) => h.kind === 'short_jumper');
  assert.ok(topCut, '顶层造成 ≥ 0.5 个百分点死铜的走线应被报出');
  assert.equal(topCut.tier, 3, '顶层死铜热点必须归第 3 级');
  assert.ok(jmpItem, '应检出短跳线');
  assert.ok(hsTop.hotspots.indexOf(jmpItem) < hsTop.hotspots.indexOf(topCut), '顶层死铜热点必须排在第 3 级末尾（短跳线之后）');

  // (b) 审核意见 3.1 & 3.2：升级 routerVersion / 修改 WISH_ROUTE_VARIANTS 不冲掉已采用版；快照被篡改时忽略快照并从 routes.json 重展开
  const rep = await replayCase('01', { level: 'L2', keep: true });
  cleanup.push(path.dirname(rep.work));
  const work = rep.work;
  await reviewStart({ work });
  reviewShow({ work, noPng: true });
  await reviewDone({ work, reason: '测试升级与快照核对' });

  const routesFile = path.join(work, 'routes.json');
  const designFile = path.join(work, 'design.json');
  const snapFile = path.join(work, 'review', 'adopted-design.json');
  const adoptedBytes = fs.readFileSync(designFile, 'utf8');
  const rDoc = readJson(routesFile);
  assert.ok(rDoc.review && rDoc.review.adoptedSnapshotSha256, '应记录快照完整内容 SHA-256');
  // 模拟工具升级（routerVersion 变化）与方案数变化（variants 变化）
  rDoc.review.routerVersion = '9.9.9';
  rDoc.review.variants = 3;
  fs.writeFileSync(routesFile, `${JSON.stringify(rDoc, null, 2)}\n`);
  const prevEnvVar = process.env.WISH_ROUTE_VARIANTS;
  process.env.WISH_ROUTE_VARIANTS = '2';
  try {
    const rSame = routeStep({ work, level: 'L2', state: loadState(work) });
    assert.equal(rSame.ok, true, JSON.stringify(rSame.issues));
    assert.equal(fs.readFileSync(designFile, 'utf8'), adoptedBytes, '工具版本或方案数变化不应冲掉已采用版本，design.json 必须逐字节不变');
  } finally {
    if (prevEnvVar === undefined) delete process.env.WISH_ROUTE_VARIANTS;
    else process.env.WISH_ROUTE_VARIANTS = prevEnvVar;
  }

  // 篡改 design.json 且同时篡改 review/adopted-design.json → 不盲用快照，改从 routes.json 重新展开并复核 DRC/连通性
  const badDesign = readJson(designFile);
  badDesign.name = 'tampered-design';
  fs.writeFileSync(designFile, `${JSON.stringify(badDesign, null, 2)}\n`);
  const badSnap = readJson(snapFile);
  badSnap.name = 'tampered-snapshot';
  fs.writeFileSync(snapFile, `${JSON.stringify(badSnap, null, 2)}\n`);
  const rRecover = routeStep({ work, level: 'L2', state: loadState(work) });
  assert.equal(rRecover.ok, true, JSON.stringify(rRecover.issues));
  assert.ok((rRecover.notes || []).some((n) => n.includes('完整内容哈希校验不通过')), (rRecover.notes || []).join('\n'));
  const restoredDesign = readJson(designFile);
  assert.notEqual(restoredDesign.name, 'tampered-snapshot', '哈希不符的快照绝不能被使用');

  // (c) 审核意见 2.1：docs/route-review.md、docs/route-edit.md、docs/route-plan.md 中的每个 JSON 示例全部通过 schema 校验
  for (const [rel, defaultSchema] of [
    ['docs/route-review.md', 'route-edits'],
    ['docs/route-edit.md', 'route-edits'],
    ['docs/route-plan.md', 'route-plan']
  ]) {
    const md = fs.readFileSync(path.resolve(rel), 'utf8');
    const blocks = [...md.matchAll(/```json\r?\n([\s\S]*?)```/g)];
    assert.ok(blocks.length >= 1, `${rel} 应包含 JSON 示例`);
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const obj = JSON.parse(blocks[bi][1]);
      let schemaName = defaultSchema;
      let candidate = obj;
      if (obj && typeof obj === 'object' && obj.op && !obj.edits) {
        schemaName = 'route-edits';
        candidate = { version: 1, routesHash: '0123456789abcdef', edits: [obj] };
      } else if (obj && typeof obj === 'object' && Array.isArray(obj.edits)) {
        schemaName = 'route-edits';
      } else if (obj && typeof obj === 'object' && (obj.layers || obj.nets || obj.chains || obj.avoid || obj.locks)) {
        schemaName = 'route-plan';
      }
      const errs = validateWith(schemaName, candidate);
      assert.deepEqual(errs, [], `${rel} 第 ${bi + 1} 个 JSON 示例未通过 ${schemaName} 校验：${JSON.stringify(errs)}`);
    }
  }
});
