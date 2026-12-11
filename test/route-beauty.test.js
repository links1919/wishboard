// 任务 03g（布线美观）单元测试与回归测试：
//   1. 进焊盘不对准中心：偏差在焊盘内缩范围内直线进焊盘；紧密焊盘兜底可布通；
//   2. cost.tee 与“串珠”拓扑：信号网络优先焊盘到焊盘、daisyChainOrders / routeByDaisyChain；
//   3. 少弯拉直（simplifyBends）：小台阶被拉直、锯齿被合并，且不新增过孔或 T 形接头、不超 diagMax；
//   4. meta.layout.teardrops 声明、schema 校验（teardrops / routes）与 wish schema teardrops CLI；
//   5. WL-RTE-016（① 小台阶、② 锯齿、③ 可简化含建议坐标、避障豁免、阈值覆盖）与 WL-RTE-017（无 T、未声明失败、有泪滴通过并计数、容差覆盖）；
//   6. 第 5 节回归测试：L1 板 R12 左侧 VSYS 无小台阶、U3→R10 TMR_OUT 无锯齿、WL-RTE-016/017 通过；B2 右侧主干与整板泪滴；
//   7. 确定性：routeDesign 与 L1 整板构建两次输出逐字节相同（含 meta.layout.teardrops）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as G from '../src/geom/index.js';
import { makeBoard, expectStatus, lintRule, track, via, REPO_ROOT } from './helpers.js';
import { DEFAULTS } from '../src/route/params.js';
import { Space } from '../src/route/space.js';
import { routeDesign } from '../src/route/router.js';
import { simplifyBends } from '../src/route/post.js';
import { daisyChainOrders } from '../src/route/optimize.js';
import { costFactor, cellPenalties } from '../src/route/astar.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { buildContext } from '../src/lint/context.js';
import { inspectRouteBends, inspectTeeJunctions, logicalBends } from '../src/lint/routing.js';
import { validateWith } from '../src/schema/index.js';
import { boardDesign } from '../tools/preview-svg.js';
import { benchB2 } from '../tools/bench-route.js';

const R = (id, x, y, pins = { 1: 'SIG', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const WIDE_PAD = { bbox: [-50, -50, 50, 50], pads: [{ num: '1', at: [0, 0], width: 80, height: 80, layer: 1 }] };
const NARROW_PAD = { bbox: [-20, -25, 20, 25], pads: [{ num: '1', at: [0, 0], width: 16, height: 32, layer: 1 }] };
const SPEC01 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json'), 'utf8'));

// ---------------------------------------------------------------- 1. 进焊盘不对准中心
test('1. 进焊盘不对准中心：两焊盘 Y 错开 15 mil（在 pad_half - w/2 = 35 mil 内），直接一条直线连接、0 弯且 WL-RTE-016 通过', () => {
  const b = makeBoard({
    width: 700, height: 500, powers: {},
    parts: [
      { id: 'P1', fp: WIDE_PAD, at: [150, 250, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: WIDE_PAD, at: [550, 265, 0], pins: { 1: 'SIG' } }
    ]
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  const sigTracks = r.design.pcb.tracks.filter((t) => t.net === 'SIG');
  assert.equal(sigTracks.length, 1);
  assert.equal(sigTracks[0].points.length, 2, `偏差在焊盘内缩范围内应直线进入，实际点列：${JSON.stringify(sigTracks[0].points)}`);
  assert.equal(sigTracks[0].points[0][1], sigTracks[0].points[1][1], '应水平直连不拐小台阶');
  assert.equal(logicalBends(sigTracks[0].points).length, 0);
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(r.design, b.geometry).unconnected, []);
  expectStatus({ design: r.design, geometry: b.geometry }, 'WL-RTE-016', 'pass');
});

test('1b. 紧密焊盘兜底：宽 16 mil 的窄焊盘缩进半线宽后仍能顺利布通且 0 DRC 错误', () => {
  const b = makeBoard({
    width: 600, height: 400, powers: {},
    parts: [
      { id: 'P1', fp: NARROW_PAD, at: [150, 200, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: NARROW_PAD, at: [450, 200, 0], pins: { 1: 'SIG' } }
    ]
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true);
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  assert.deepEqual(connectivity(r.design, b.geometry).unconnected, []);
});

// ---------------------------------------------------------------- 2. cost.tee 与串珠拓扑
test('2. cost.tee：默认信号网络（cost.tee = 120）优先焊盘到焊盘（0 处 T 形接头），关掉 cost.tee 时贪心会在中段分叉', () => {
  assert.ok(DEFAULTS.cost.tee > DEFAULTS.cost.teePower && DEFAULTS.cost.teePower > 0, '信号 T 罚分应高于电源且均 > 0');
  const b = makeBoard({
    width: 700, height: 500, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [150, 250, 0], pins: { 1: 'SIG' } },
      { id: 'T2', fp: 'TP', at: [550, 250, 0], pins: { 1: 'SIG' } },
      { id: 'T3', fp: 'TP', at: [350, 310, 0], pins: { 1: 'SIG' } }
    ]
  });

  // 默认参数：T1 → T3 → T2 焊盘到焊盘，避免走线中段 T 形接头
  const rDefault = routeDesign(b.design, b.geometry);
  assert.equal(rDefault.ok, true);
  const teesDefault = inspectTeeJunctions(buildContext({ design: rDefault.design, geometry: b.geometry }));
  assert.equal(teesDefault.tees.length, 0, `默认 cost.tee 应形成焊盘到焊盘（0 T 形接头），实际：${JSON.stringify(teesDefault.tees)}`);
  expectStatus({ design: rDefault.design, geometry: b.geometry }, 'WL-RTE-017', 'pass');

  // 关掉 cost.tee 与优化轮：贪心先连 T1→T2 或 T1→T3 后允许中段 T 形接出；
  // 故意让 T1/T2 更靠近（或把 T1–T2 放成已有直线）验证 T3 在 tee=0 下直接接中段、tee=120 下绕到焊盘
  const bTrunk = makeBoard({
    width: 700, height: 500, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [250, 250, 0], pins: { 1: 'SIG' } },
      { id: 'T2', fp: 'TP', at: [450, 250, 0], pins: { 1: 'SIG' } },
      { id: 'T3', fp: 'TP', at: [350, 320, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [track('SIG', [[250, 250], [450, 250]], 8, 1)]
  });
  const rZero = routeDesign(bTrunk.design, bTrunk.geometry, { params: { cost: { tee: 0 } }, optimize: false });
  assert.equal(rZero.ok, true);
  const teesZero = inspectTeeJunctions(buildContext({ design: rZero.design, geometry: bTrunk.geometry }));
  assert.ok(teesZero.tees.length >= 1, 'cost.tee = 0 时 T3 应直接接到 T1–T2 中段形成 T 形接头');

  const rPen = routeDesign(bTrunk.design, bTrunk.geometry, { optimize: false });
  assert.equal(rPen.ok, true);
  const teesPen = inspectTeeJunctions(buildContext({ design: rPen.design, geometry: bTrunk.geometry }));
  assert.equal(teesPen.tees.length, 0, `默认 cost.tee = 120 时 T3 宁可多走 ~30 mil 也应连到 T1/T2 焊盘，实际 T：${JSON.stringify(teesPen.tees)}`);
});

test('2b. 串珠拓扑候选（daisyChainOrders）与 4 焊盘交错网络：生成确定性去重顺序并连成无 T 形接头的串珠', () => {
  const mkIsl = (ref, x, y) => [{ kind: 'pad', ref, num: '1', center: [x, y] }];
  assert.deepEqual(daisyChainOrders([mkIsl('P1', 0, 0), mkIsl('P2', 100, 0)]), [], '少于 3 个岛不生成串珠');

  const isls = [mkIsl('P1', 100, 200), mkIsl('P2', 500, 200), mkIsl('P3', 240, 260), mkIsl('P4', 380, 140)];
  const orders1 = daisyChainOrders(isls);
  const orders2 = daisyChainOrders(isls);
  assert.deepEqual(orders1, orders2, 'daisyChainOrders 必须确定性');
  assert.ok(orders1.length >= 1 && orders1.length <= 3, `最多 3 条去重串珠顺序，实际 ${orders1.length}`);
  assert.ok(orders1.some((o) => o.label === 'daisy:x'), `横向跨度大时应含主轴顺序 daisy:x：${JSON.stringify(orders1)}`);
  assert.ok(orders1.every((o) => o.order.length === 4 && new Set(o.order).size === 4), '每条顺序覆盖全部 4 个岛');

  const b = makeBoard({
    width: 700, height: 450, powers: {},
    parts: [
      { id: 'T1', fp: 'TP', at: [120, 220, 0], pins: { 1: 'SIG' } },
      { id: 'T2', fp: 'TP', at: [250, 260, 0], pins: { 1: 'SIG' } },
      { id: 'T3', fp: 'TP', at: [390, 180, 0], pins: { 1: 'SIG' } },
      { id: 'T4', fp: 'TP', at: [540, 220, 0], pins: { 1: 'SIG' } }
    ]
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true);
  const tees = inspectTeeJunctions(buildContext({ design: r.design, geometry: b.geometry }));
  assert.equal(tees.tees.length, 0, `4 焊盘交错网络应经串珠拓扑连成 0 T 形接头，实际：${JSON.stringify(tees.tees)}`);
  expectStatus({ design: r.design, geometry: b.geometry }, 'WL-RTE-016', 'pass');
  expectStatus({ design: r.design, geometry: b.geometry }, 'WL-RTE-017', 'pass');
});

// ---------------------------------------------------------------- 3. 少弯拉直（simplifyBends）
test('3. 少弯拉直：小台阶拉直、锯齿合并，遵守 diagMax，且不新增过孔或 T 形接头', () => {
  const b = makeBoard({
    width: 800, height: 600, powers: {},
    parts: [
      { id: 'P1', fp: WIDE_PAD, at: [100, 300, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: WIDE_PAD, at: [500, 315, 0], pins: { 1: 'SIG' } }
    ]
  });
  const S = new Space(b.design, b.geometry, DEFAULTS);
  const P = { net: 'SIG', w: 10, layers: [1, 2], sensitive: false, own: new Uint8Array(1), ownConn: new Uint8Array(1) };
  const factor = costFactor(S, P);
  const penOf = cellPenalties(S, P);
  const p1 = S.fixedObs.find((o) => o.kind === 'pad' && o.ref === 'P1');
  const p2 = S.fixedObs.find((o) => o.kind === 'pad' && o.ref === 'P2');

  // 3a. 小台阶：15 mil 错开（落在 P2 焊盘内缩范围内），被拉成 0 弯直线
  const stepped = [[100, 300], [240, 300], [255, 315], [500, 315]];
  const straight = simplifyBends(S, stepped, { net: 'SIG', w: 10, L: 1, factor, penOf, diagMax: 50, startPad: p1, endPad: p2 });
  assert.equal(logicalBends(straight).length, 0, `小台阶应拉直为 0 弯，实际：${JSON.stringify(straight)}`);
  assert.equal(straight.length, 2);

  // 3b. 锯齿：连续多次小转向被合并为弯更少的倒角 L 形，且最长斜段 ≤ 50 mil
  const zigzag = [[100, 300], [160, 300], [180, 320], [180, 360], [200, 380], [260, 380], [280, 400], [420, 400]];
  const merged = simplifyBends(S, zigzag, { net: 'SIG', w: 10, L: 1, factor, penOf, diagMax: 50 });
  assert.ok(logicalBends(merged).length < logicalBends(zigzag).length, `锯齿弯数应严格减少：${logicalBends(zigzag).length} → ${logicalBends(merged).length} (${JSON.stringify(merged)})`);
  for (let i = 1; i < merged.length; i += 1) {
    const ang = G.segmentAxisAngle(merged[i - 1], merged[i]);
    if (ang > 0.5 && ang < 89.5) {
      assert.ok(Math.abs(ang - 45) <= 0.5, '斜段保持 45°');
      assert.ok(G.dist(merged[i - 1], merged[i]) <= 50 + 1e-6, `斜段不超 diagMax=50，实际 ${G.dist(merged[i - 1], merged[i])}`);
    }
    assert.deepEqual(S.check('SIG', 1, merged[i - 1], merged[i], 10), [], '每段通过 querySegment 真实几何复核');
  }

  // 3c. 不新增 T 形接头：如果拉直路径会穿过同网络已有线段中段，simplifyBends 必须拒绝该替换
  const uShape = [[120, 200], [120, 320], [140, 340], [360, 340], [380, 320], [380, 200]];
  const sameNetWall = [[[250, 150], [250, 260]]]; // 挡在 [120,200]→[380,200] 的直线上
  const kept = simplifyBends(S, uShape, { net: 'SIG', w: 10, L: 1, factor, penOf, diagMax: 50, sameNetSegs: sameNetWall });
  for (let i = 1; i < kept.length; i += 1) {
    assert.equal(G.segmentsIntersect(kept[i - 1], kept[i], sameNetWall[0][0], sameNetWall[0][1]), false, `替换后不得碰触同网已有线段产生新 T 形接头：${JSON.stringify(kept)}`);
  }
});

// ---------------------------------------------------------------- 4. meta.layout.teardrops 与 schema 校验
test('4. 无法避免的 T 形接头自动写入 meta.layout.teardrops，通过 teardrops/routes schema、WL-RTE-017 与 wish schema teardrops CLI', () => {
  const b = makeBoard({
    width: 800, height: 600, powers: {},
    parts: [[150, 300], [650, 300], [400, 550], [400, 60]].map(([x, y], i) => ({ id: `T${i + 1}`, fp: 'TP', at: [x, y, 0], pins: { 1: 'N' } }))
  });
  const r = routeDesign(b.design, b.geometry);
  assert.equal(r.ok, true);
  const tds = r.design.meta && r.design.meta.layout && r.design.meta.layout.teardrops;
  assert.ok(Array.isArray(tds) && tds.length >= 1, `十字 4 焊盘网络应自动生成泪滴声明，实际：${JSON.stringify(tds)}`);
  for (const td of tds) {
    assert.equal(td.net, 'N');
    assert.ok(Array.isArray(td.at) && td.at.length === 2);
    assert.ok(td.layer === 1 || td.layer === 2);
    assert.ok(td.trunkWidth > 0 && td.branchWidth > 0);
    assert.match(td.note, /任务 04/);
  }
  assert.deepEqual(validateWith('teardrops', tds), [], 'emitted teardrops 应通过 teardrops.schema.json');
  assert.deepEqual(validateWith('routes', { version: 1, tracks: [], teardrops: tds }), [], 'routes.schema.json 接受 teardrops 字段');
  assert.ok(validateWith('teardrops', [{ net: 'N', layer: 3, trunkWidth: -1 }]).length >= 1, '非法泪滴条目应被 schema 拦截');

  const r17 = expectStatus({ design: r.design, geometry: b.geometry }, 'WL-RTE-017', 'pass');
  assert.match(r17.evidence.join('\n'), /泪滴/);

  const cli = spawnSync(process.execPath, [path.join('bin', 'wish.js'), 'schema', 'teardrops'], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /trunkWidth/);
  assert.match(cli.stdout, /任务 04/);
});

// ---------------------------------------------------------------- 5. WL-RTE-016 与 WL-RTE-017 规则及阈值覆盖
test('5a. WL-RTE-016：干净走线通过；① 小台阶（可避免不通过、避障强制不误报）、② 锯齿、③ 可简化给出建议坐标，以及阈值覆盖', () => {
  // 干净倒角 L 形：通过，且证据标明“WishBoard 默认值，待校准”
  const clean = makeBoard({
    parts: [R('R1', 200, 300), R('R2', 600, 500)],
    tracks: [track('SIG', [[170, 300], [540, 300], [570, 330], [570, 500]], 10, 1)]
  });
  const rClean = expectStatus(clean, 'WL-RTE-016', 'pass');
  assert.match(rClean.evidence.join('\n'), /WishBoard 默认值，待校准/);

  // ① 小台阶：两段水平线错开 15 mil（< 默认 30 mil），中间无障碍 → fail
  const stepBoard = (offset, routeBeauty) => makeBoard({
    parts: [
      { id: 'P1', fp: WIDE_PAD, at: [200, 300, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: WIDE_PAD, at: [700, 300 + offset, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [track('SIG', [[200, 300], [380, 300], [380 + offset, 300 + offset], [700, 300 + offset]], 10, 1)],
    meta: routeBeauty ? { layout: { routeBeauty } } : {}
  });
  const rStep = expectStatus(stepBoard(15), 'WL-RTE-016', 'fail');
  assert.match(rStep.evidence.join('\n'), /① 小台阶/);

  // ① 避障强制小台阶：上下紧贴障碍、直线和单次 45° 都非法时，不误报小台阶
  const forcedStep = makeBoard({
    parts: [
      { id: 'P1', fp: 'TP', at: [200, 300, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: 'TP', at: [700, 315, 0], pins: { 1: 'SIG' } },
      { id: 'B1', fp: 'TP', at: [340, 345, 0], pins: { 1: 'OBS1' } }, // 挡在上方 y=320..370
      { id: 'B2', fp: 'TP', at: [460, 270, 0], pins: { 1: 'OBS2' } }  // 挡在下方 y=245..295
    ],
    tracks: [track('SIG', [[200, 300], [380, 300], [395, 315], [700, 315]], 10, 1)]
  });
  const bForced = inspectRouteBends(buildContext(forcedStep));
  assert.equal(bForced.smallSteps.length, 0, `避障强制的小台阶不应误报，实际：${JSON.stringify(bForced.smallSteps)}`);

  // ② 锯齿：150 mil 内转向 ≥ 3 次 → fail
  const zzBoard = (routeBeauty) => makeBoard({
    parts: [
      { id: 'P1', fp: 'TP', at: [170, 300, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: 'TP', at: [570, 420, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [track('SIG', [[170, 300], [240, 300], [260, 320], [260, 350], [280, 370], [320, 370], [340, 390], [340, 420], [570, 420]], 10, 1)],
    meta: routeBeauty ? { layout: { routeBeauty } } : {}
  });
  const rZz = expectStatus(zzBoard(), 'WL-RTE-016', 'fail');
  assert.match(rZz.evidence.join('\n'), /② 锯齿/);

  // ③ 可简化（2～6 段）：空旷区域多余的 Z+L 弯 → fail 且修改建议给出更简单走法坐标
  const simpBoard = makeBoard({
    parts: [
      { id: 'P1', fp: 'TP', at: [170, 300, 0], pins: { 1: 'SIG' } },
      { id: 'P2', fp: 'TP', at: [670, 500, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [track('SIG', [[170, 300], [300, 300], [330, 330], [330, 420], [360, 450], [520, 450], [550, 480], [550, 500], [670, 500]], 10, 1)]
  });
  const rSimp = expectStatus(simpBoard, 'WL-RTE-016', 'fail');
  assert.match(rSimp.evidence.join('\n'), /③ 可简化/);
  assert.match(rSimp.fix, /建议改为.*→/, `可简化项应在修改建议中给出坐标：${rSimp.fix}`);

  // 阈值覆盖：meta.layout.routeBeauty.stepMax 覆盖默认 30 mil（35 mil 错开默认不算小台阶，改 stepMax=40 后触发小台阶）
  const b35Default = inspectRouteBends(buildContext(stepBoard(35)));
  assert.equal(b35Default.smallSteps.length, 0, '35 mil 错开在默认 stepMax=30 下不算小台阶');
  const r35Over = lintRule(stepBoard(35, { stepMax: 40, zigzagWindow: 120, zigzagTurns: 4 }), 'WL-RTE-016');
  assert.equal(r35Over.status, 'fail');
  assert.match(r35Over.evidence.join('\n'), /① 小台阶/);
  assert.match(r35Over.evidence.join('\n'), /meta\.layout\.routeBeauty\.stepMax/);
  assert.match(r35Over.evidence.join('\n'), /meta\.layout\.routeBeauty\.zigzagWindow/);
  assert.match(r35Over.evidence.join('\n'), /meta\.layout\.routeBeauty\.zigzagTurns/);
});

test('5b. WL-RTE-017：无 T 形接头通过、未声明泪滴不通过、已声明泪滴通过并列出数量，以及 teardropTol 覆盖', () => {
  const parts = [
    { id: 'T1', fp: 'TP', at: [150, 300, 0], pins: { 1: 'SIG' } },
    { id: 'T2', fp: 'TP', at: [550, 300, 0], pins: { 1: 'SIG' } },
    { id: 'T3', fp: 'TP', at: [350, 450, 0], pins: { 1: 'SIG' } }
  ];
  // 1. 不触发：焊盘到焊盘（0 T 形接头）
  const noTee = makeBoard({
    width: 700, height: 600, powers: {}, parts,
    tracks: [
      track('SIG', [[150, 300], [320, 300], [350, 330], [350, 450]], 10, 1),
      track('SIG', [[350, 450], [380, 450], [410, 420], [550, 420], [550, 300]], 10, 1)
    ]
  });
  const rNone = expectStatus(noTee, 'WL-RTE-017', 'pass');
  assert.match(rNone.evidence.join('\n'), /T 形接头 0 处/);

  // 2. 触发：中段 T 形接头在 (350, 300)，未声明泪滴
  const teeTracks = [
    track('SIG', [[150, 300], [550, 300]], 10, 1),
    track('SIG', [[350, 300], [350, 450]], 10, 1)
  ];
  const rMissing = expectStatus(makeBoard({ width: 700, height: 600, powers: {}, parts, tracks: teeTracks }), 'WL-RTE-017', 'fail');
  assert.match(rMissing.evidence.join('\n'), /350.*300/);

  // 3. 有泪滴声明：通过，且报告列出泪滴数量
  const withTd = makeBoard({
    width: 700, height: 600, powers: {}, parts, tracks: teeTracks,
    meta: { layout: { teardrops: [{ net: 'SIG', at: [350, 300], layer: 1, trunkWidth: 10, branchWidth: 10 }] } }
  });
  const rCov = expectStatus(withTd, 'WL-RTE-017', 'pass');
  assert.match(rCov.evidence.join('\n'), /1 处.*泪滴|均已声明泪滴（1 处）/);

  // 4. 阈值覆盖：teardropTol（偏移 4 mil 默认 2 mil 不通过，覆盖为 5 mil 通过）
  const offTd = (routeBeauty) => makeBoard({
    width: 700, height: 600, powers: {}, parts, tracks: teeTracks,
    meta: { layout: { teardrops: [{ net: 'SIG', at: [354, 300], layer: 1, trunkWidth: 10, branchWidth: 10 }], ...(routeBeauty ? { routeBeauty } : {}) } }
  });
  expectStatus(offTd(), 'WL-RTE-017', 'fail');
  const rTol = expectStatus(offTd({ teardropTol: 5 }), 'WL-RTE-017', 'pass');
  assert.match(rTol.evidence.join('\n'), /meta\.layout\.routeBeauty\.teardropTol/);
});

// ---------------------------------------------------------------- 6. 第 5 节回归测试（L1 与 B2）
test('6a. 回归（第 5.1 节 L1 板）：R12 左侧 VSYS 无小台阶、U3→R10 TMR_OUT 无锯齿、WL-RTE-016/017 通过、0 非地过孔', () => {
  const { design, geometry, board } = boardDesign('555-breathing-typec', SPEC01);
  assert.equal(board.routes.tracks.length, 0, 'L1 板模板 routes.json 不再留手工块间走线');
  const ctx = buildContext({ design, geometry });
  const bends = inspectRouteBends(ctx);
  const tees = inspectTeeJunctions(ctx);

  // R12 左侧的 VSYS 没有小台阶
  const vsysSteps = bends.smallSteps.filter((s) => s.net === 'VSYS');
  assert.deepEqual(vsysSteps, [], `L1 VSYS 不应有小台阶：${JSON.stringify(vsysSteps)}`);
  // U3 到 R10 的 TMR_OUT 没有锯齿
  const tmrZigzags = bends.zigzags.filter((z) => z.net === 'TMR_OUT');
  assert.deepEqual(tmrZigzags, [], `L1 TMR_OUT 不应有锯齿：${JSON.stringify(tmrZigzags)}`);
  assert.equal(bends.smallSteps.length, 0);
  assert.equal(bends.zigzags.length, 0);
  assert.equal(bends.simplifiable.length, 0);
  assert.equal(tees.uncovered.length, 0, 'L1 剩余 T 形接头全部声明泪滴');

  expectStatus({ design, geometry }, 'WL-RTE-014', 'pass');
  expectStatus({ design, geometry }, 'WL-RTE-015', 'pass');
  expectStatus({ design, geometry }, 'WL-RTE-016', 'pass');
  expectStatus({ design, geometry }, 'WL-RTE-017', 'pass');
  const nonGndVias = (design.pcb.vias || []).filter((v) => v.net && v.net !== 'GND');
  assert.equal(nonGndVias.length, 0, `L1 整板非地过孔应为 0，实际 ${nonGndVias.length}`);
});

test('6b. 回归（第 5.2 节 B2）：右侧主干无未声明泪滴的 T 形接头，整板 T 形接头均声明泪滴且数量 ≤ 优化后实测值（7）', () => {
  const b = benchB2();
  assert.equal(b.drc_errors, 0);
  assert.equal(b.vias.route, 0);
  assert.equal(b.vias.nonGndTotal, 0);
  assert.equal(b.lint.status['WL-RTE-014'], 'pass');
  assert.equal(b.lint.status['WL-RTE-015'], 'pass');
  assert.equal(b.lint.status['WL-RTE-016'], 'pass');
  assert.equal(b.lint.status['WL-RTE-017'], 'pass');
  assert.equal(b.tees.missing, 0, 'B2 所有剩余 T 形接头必须声明泪滴');
  assert.ok(b.tees.total <= 7, `B2 整板 T 形接头数应 ≤ 7（优化后实测值），实际 ${b.tees.total}`);
  // 确认右侧 VBAT 主干上的任何 T 形接头均已声明泪滴（无未声明的半路 T 形接头）
  const tees = inspectTeeJunctions(buildContext({ design: b.design, geometry: b.geometry }));
  const rightVbatUncovered = tees.uncovered.filter((t) => t.net === 'VBAT' && t.at[0] >= 1200);
  assert.deepEqual(rightVbatUncovered, [], `B2 右侧 VBAT 主干不应有未声明泪滴的 T 形接头：${JSON.stringify(rightVbatUncovered)}`);
});

// ---------------------------------------------------------------- 7. 确定性
test('7. 确定性：routeDesign 与 L1 整板构建两次输出逐字节相同（含少弯拉直与 meta.layout.teardrops）', () => {
  const b = makeBoard({
    width: 800, height: 600, powers: {},
    parts: [[150, 300], [650, 300], [400, 550], [400, 60]].map(([x, y], i) => ({ id: `T${i + 1}`, fp: 'TP', at: [x, y, 0], pins: { 1: 'N' } }))
  });
  const r1 = routeDesign(b.design, b.geometry);
  const r2 = routeDesign(b.design, b.geometry);
  assert.equal(JSON.stringify(r1.design), JSON.stringify(r2.design), '同一输入两次 routeDesign 输出应逐字节相同');

  const l1a = boardDesign('555-breathing-typec', SPEC01);
  const l1b = boardDesign('555-breathing-typec', SPEC01);
  assert.equal(JSON.stringify(l1a.design), JSON.stringify(l1b.design), '同一输入两次 L1 整板构建输出应逐字节相同');
});
