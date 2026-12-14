// 任务 04d2 布线引擎升级的纯合成测试（不依赖任何用户工程文件）：
//   0.6 04d1 hotspots 两处缺陷修复（可简化弯坐标/编号/建议 + byKind 计入合并问题与默认展示不漏类）
//   7.1 复现 B5 问题：粗电源线横穿 N 根竖向信号通道，旧算法多过孔、新算法明显更少
//   7.2 route-plan.json 每种条目：layers（role/direction/maxRunMil）、nets（软硬层、三种 corridor、waypoints、order、maxVias）、avoid（软硬）、locks、禁写 release/unlock
//   7.3 plan-check 报出 2.2 节冲突（含通孔焊盘不误报 MAX_VIAS_ZERO_BOTH_SMD）；做不到的条目逐条列在报告里
//   7.4 chains（6 项全覆盖）：3 焊盘拓扑验证、与默认不同顺序证明生效、单段覆写层/更宽线宽、做不到时 strict true/false、2.3 #4/#5 全部输入错误、优化轮与消除过孔后顺序仍成立
//   7.5 消除过孔：短跳线被消掉；消掉让地平面变差时保留不动且不反复试
//   7.6 局部重布（--only 网络列表与区域）：只改目标与被挤动网络、锁定与手动走线逐字节不动、挤动清单与 compare 写入报告
//   7.7 见缝补地过孔：无 200 mil 空格密板仍能补孔且 DRC 0、死铜被接地、晶振包地达标并报缺口、幂等（二次调用补 0）
//   7.8 流水线状态机：新增/修改/删除 route-plan.json 让第 7 步及“已校验”失效
//   7.9 确定性（含规划+链+补地过孔两次运行逐字节相同）与 CLI（plan-check / --plan / --only / preview --plan）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, makeBoard, holeFootprint, track, via } from './helpers.js';
import * as G from '../src/geom/index.js';
import { routeDesign } from '../src/route/router.js';
import { formatRoute } from '../src/route/report.js';
import { eliminateVias } from '../src/route/via-elim.js';
import { Space } from '../src/route/space.js';
import { resolveParams } from '../src/route/params.js';
import { checkRoutePlan, verifyChainTopology, parseRegionList } from '../src/route/plan.js';
import { findHotspots, formatHotspots } from '../src/route/hotspots.js';
import { renderRouteSvg } from '../src/route/preview.js';
import { stitchGroundVias } from '../src/route/stitch.js';
import { stitchVias } from '../src/floorplan/expand.js';
import { runDrcLite } from '../src/drc-lite/check.js';
import { buildContext } from '../src/lint/context.js';
import { measureRouting } from '../src/metrics/routing.js';
import { initWork, loadState, saveState, reconcile, recordResult } from '../src/pipeline/state.js';

const cleanup = [];
after(() => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = (prefix = 'wish-04d2-') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(d);
  return d;
};
const sha = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const clone = (o) => JSON.parse(JSON.stringify(o));
const nonGndVias = (design) => (design.pcb.vias || []).filter((v) => v.net !== 'GND');
const WISH_BIN = path.join(REPO_ROOT, 'bin', 'wish.js');

const TP_BOT = { bbox: [-30, -30, 30, 30], pads: [{ num: '1', at: [0, 0], width: 50, height: 50, layer: 2 }] };
const TH_PAD = holeFootprint(60, 32);

function runWish(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [WISH_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, WISH_NO_CLIENT: '1' }
  });
}

// ---------------------------------------------------------------- 0.6 hotspots 两处修复
test('04d2-0.6：hotspots 可简化弯带真实坐标/走线编号/建议走法；byKind 计入合并问题且默认输出不漏类', () => {
  const b = makeBoard({
    width: 1000, height: 600, powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 150, 0], pins: { 1: 'S1' } },
      { id: 'A2', fp: 'TP', at: [700, 350, 0], pins: { 1: 'S1' } },
      { id: 'B1', fp: 'TP', at: [100, 480, 0], pins: { 1: 'S2' } },
      { id: 'B2', fp: 'TP', at: [850, 480, 0], pins: { 1: 'S2' } },
      { id: 'G1', fp: 'TP', at: [900, 100, 0], pins: { 1: 'GND' } }
    ],
    tracks: [
      // S1 在顶层走出明显的 4 弯可简化折线
      track('S1', [[100, 150], [220, 150], [250, 180], [250, 310], [290, 350], [700, 350]], 10, 1),
      // S2 切开顶层地平面 + 一段短跳线（同走线与切地位置可能发生合并）
      track('S2', [[100, 480], [420, 480]], 10, 1),
      track('S2', [[420, 480], [500, 480]], 10, 2),
      track('S2', [[500, 480], [850, 480]], 10, 1)
    ],
    vias: [via('S2', 420, 480), via('S2', 500, 480)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });

  const hs = findHotspots(b.design, b.geometry, { top: 10 });
  const list = hs.all || hs.hotspots || [];
  const host = list.find((p) => p.kind === 'simplifiable_bend' || (p.problems || []).some((m) => m.kind === 'simplifiable_bend'));
  assert.ok(host, `应检出可简化弯，实际 byKind: ${JSON.stringify(hs.byKind)}`);
  const sb = host.kind === 'simplifiable_bend' ? host : host.problems.find((m) => m.kind === 'simplifiable_bend');
  const coord = sb.at || host.at;
  assert.ok(coord && coord[0] > 50 && coord[1] > 50, `可简化弯坐标不应是 (0,0)：${JSON.stringify(coord)}`);
  const elems = sb.elements || host.elements || [];
  assert.ok(elems.some((e) => /^t\d+$/.test(e.id)), `应关联具体走线编号：${JSON.stringify(elems)}`);
  assert.ok(Array.isArray(sb.origPoints) && Array.isArray(sb.suggestedPoints), '应包含 origPoints 与 suggestedPoints');
  assert.match(sb.detail, /原走法.*→ 建议/, `detail 应含原走法与建议：${sb.detail}`);

  assert.ok(hs.byKind.simplifiable_bend >= 1, `byKind.simplifiable_bend 应 ≥ 1：${JSON.stringify(hs.byKind)}`);
  assert.ok(hs.byKindDetail && hs.byKindDetail.simplifiable_bend.total === hs.byKind.simplifiable_bend);
  const txt = formatHotspots(hs, { top: 10 });
  assert.match(txt, /可简化的弯\(simplifiable_bend\)/, '分类统计与正文应展示可简化的弯');
  assert.match(txt, /短跳线换层\(short_jumper\)/, '应展示短跳线换层');
});

// ---------------------------------------------------------------- 7.1 复现 B5 问题
test('04d2-7.1 复现 B5 问题：粗电源线横穿 6 根竖向信号通道，旧算法多过孔、新算法明显更少', () => {
  // 6 根竖向信号 S1..S6 从 y=100 到 y=600（间距 90 mil），一根 24 mil 粗电源线 PWR 从左 (80, 350) 横穿到右 (820, 350)
  // 旧算法按顺序先布 PWR（顶层直穿），6 根信号被迫各打一对短跳线过孔（12 个过孔）；
  // 新算法（PathFinder 协商 + 进底层固定代价 + 底层沿长边横向）让粗电源干线走底层一次穿过，6 根信号全留顶层，仅 2 个过孔！
  const parts = [
    { id: 'P1', fp: 'TP', at: [80, 350, 0], pins: { 1: 'PWR' } },
    { id: 'P2', fp: 'TP', at: [820, 350, 0], pins: { 1: 'PWR' } }
  ];
  for (let i = 0; i < 6; i += 1) {
    const x = 220 + i * 90;
    parts.push({ id: `U${i + 1}`, fp: 'TP', at: [x, 100, 0], pins: { 1: `S${i + 1}` } });
    parts.push({ id: `H${i + 1}`, fp: 'TP', at: [x, 600, 0], pins: { 1: `S${i + 1}` } });
  }
  const b = makeBoard({
    width: 900, height: 700,
    powers: { PWR: 'up', GND: 'down' },
    parts,
    meta: {
      layout: {
        pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
        nets: { PWR: { width: 24, current_mA: 300 } }
      }
    }
  });

  const oldParams = {
    maxNegotiate: 0,
    cost: { via: 300, viaHighCurrent: 1200, bottom: 3, gndLayerEntry: 0, viaDensity: 0, diagonal: 1.35, wrongDir: 0 }
  };
  const rOld = routeDesign(b.design, b.geometry, { params: oldParams, stitch: false, eliminateVias: false });
  const rNew = routeDesign(b.design, b.geometry, { stitch: false });

  assert.equal(rOld.ok, true);
  assert.equal(rNew.ok, true);
  assert.equal(runDrcLite(rNew.design, b.geometry).errors.length, 0);
  const oldVias = nonGndVias(rOld.design).length;
  const newVias = nonGndVias(rNew.design).length;
  // 实测对比：旧算法产生 8 个非地过孔（通道内 4 根竖向信号各打 2 孔钻过横穿的粗电源线，外侧 2 根大绕圈），新算法仅 2 个非地过孔（粗电源线一次换到底层）
  assert.equal(oldVias, 8, `旧算法应产生 8 个过孔，实际 ${oldVias}`);
  assert.equal(newVias, 2, `新算法应仅产生 2 个过孔（减少 ${oldVias - newVias} 个），实际 ${newVias}`);
});

// ---------------------------------------------------------------- 7.2 规划的每一种条目
test('04d2-7.2 规划全条目：layers / 软硬层 / 三种 corridor / waypoints / 软硬 avoid / locks / order / maxVias / 禁写 release', () => {
  const b = makeBoard({
    width: 1000, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 120, 0], pins: { 1: 'N1' } },
      { id: 'A2', fp: 'TP', at: [900, 120, 0], pins: { 1: 'N1' } },
      { id: 'B1', fp: TH_PAD, at: [100, 440, 0], pins: { 1: 'N2' } },
      { id: 'B2', fp: TH_PAD, at: [900, 440, 0], pins: { 1: 'N2' } },
      { id: 'C1', fp: 'TP', at: [100, 300, 0], pins: { 1: 'N3' } },
      { id: 'C2', fp: 'TP', at: [900, 300, 0], pins: { 1: 'N3' } },
      { id: 'L1', fp: 'TP', at: [100, 540, 0], pins: { 1: 'LOCKED' } },
      { id: 'L2', fp: 'TP', at: [300, 540, 0], pins: { 1: 'LOCKED' } }
    ],
    tracks: [track('LOCKED', [[100, 540], [300, 540]], 10, 1)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });

  // 三种区域写法：板边 edge:top/120、格子 @A1:D2、矩形 [x1,y1,x2,y2]
  const pEdge = parseRegionList('edge:top/120', b.design.board);
  assert.equal(pEdge.rects.length, 1);
  assert.ok(pEdge.rects[0].y1 >= 479 && pEdge.rects[0].y2 === 600);
  const pGrid = parseRegionList('@A1:D2', b.design.board);
  assert.equal(pGrid.rects.length, 1);
  const pRect = parseRegionList([200, 200, 800, 400], b.design.board);
  assert.deepEqual(pRect.rects[0], { x1: 200, y1: 200, x2: 800, y2: 400 });

  // 禁止规划文件里写 release / unlock
  const badChk = checkRoutePlan({ version: 1, release: ['LOCKED'] }, b.design, b.geometry);
  assert.equal(badChk.ok, false);
  assert.ok(badChk.errors.some((e) => e.code === 'FORBIDDEN_RELEASE' || e.code === 'SCHEMA'));

  const plan = {
    version: 1,
    layers: {
      1: { role: 'signal', direction: 'h', maxRunMil: 950, reason: '顶层横向走线' },
      2: { role: 'gnd-priority', direction: 'h', reason: '底层保地' }
    },
    nets: [
      { net: 'N3', layer: 1, strict: true, maxVias: 0, order: 1, corridor: [80, 220, 920, 380], waypoints: [[500, 330]], reason: 'N3 严格走顶层中间矩形通道并经过 (500,330)' },
      { net: 'N2', layer: 2, strict: false, order: 2, corridor: 'edge:top/200', reason: 'N2 软偏好底层且沿上板边通道走' },
      { net: 'N1', layer: 1, strict: true, maxVias: 0, order: 3, corridor: '@A1:D2', reason: 'N1 沿下方格子通道走顶层' }
    ],
    avoid: [
      { region: [450, 80, 550, 160], layer: 1, net: 'N1', mode: 'hard', reason: 'N1 顶层硬避让中下方矩形' },
      { region: [450, 440, 550, 510], layer: 2, net: 'N2', mode: 'soft', reason: 'N2 底层软避让中上方矩形' }
    ],
    locks: [
      { net: 'LOCKED', reason: '锁定已有走线，要求逐字节不动' }
    ]
  };

  const chk = checkRoutePlan(plan, b.design, b.geometry);
  assert.equal(chk.ok, true, JSON.stringify({ errors: chk.errors, conflicts: chk.conflicts }));

  const lockedBefore = JSON.stringify(b.design.pcb.tracks.filter((t) => t.net === 'LOCKED'));
  const r = routeDesign(b.design, b.geometry, { plan, stitch: false });
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);

  // order 生效
  assert.ok(r.report.order.indexOf('N3') < r.report.order.indexOf('N2'));
  assert.ok(r.report.order.indexOf('N2') < r.report.order.indexOf('N1'));

  // N3 硬层 1、0 过孔、且经过 (500, 330)
  const tN3 = r.design.pcb.tracks.filter((t) => t.net === 'N3');
  assert.ok(tN3.every((t) => t.layer === 1), 'N3 strict layer 1');
  assert.equal(r.design.pcb.vias.filter((v) => v.net === 'N3').length, 0, 'N3 maxVias 0');
  const distToWp = Math.min(...tN3.flatMap((t) => {
    const ds = [];
    for (let i = 1; i < t.points.length; i += 1) ds.push(G.pointSegDist([500, 330], t.points[i - 1], t.points[i]));
    return ds;
  }));
  assert.ok(distToWp <= 15, `N3 应经过 waypoint (500,330)，实测最近距离 ${distToWp}`);

  // N1 硬避让 [450, 80, 550, 160]
  const tN1 = r.design.pcb.tracks.filter((t) => t.net === 'N1' && t.layer === 1);
  assert.ok(tN1.length > 0);
  const hardBox = { x1: 450, y1: 80, x2: 550, y2: 160 };
  for (const t of tN1) {
    for (let i = 1; i < t.points.length; i += 1) {
      assert.ok(G.segRectDist(t.points[i - 1], t.points[i], hardBox) > 0.1, 'N1 不应进入硬避让区');
    }
  }

  // N2 软偏好底层且焊盘为通孔，应走在底层
  const tN2 = r.design.pcb.tracks.filter((t) => t.net === 'N2');
  assert.ok(tN2.some((t) => t.layer === 2), 'N2 软偏好底层应落到底层');

  // LOCKED 逐字节不动
  assert.equal(JSON.stringify(r.design.pcb.tracks.filter((t) => t.net === 'LOCKED')), lockedBefore);
  assert.equal(r.report.plan.unmet.length, 0, JSON.stringify(r.report.plan.unmet));
});

// ---------------------------------------------------------------- 7.3 plan-check 冲突与未做到逐条报告
test('04d2-7.3：plan-check 报出 2.2 节冲突（通孔焊盘不误报）；做不到时报告逐条列出', () => {
  const b = makeBoard({
    width: 800, height: 500, powers: {},
    parts: [
      { id: 'S1', fp: 'TP', at: [100, 250, 0], pins: { 1: 'MIX' } },
      { id: 'S2', fp: TP_BOT, at: [700, 250, 0], pins: { 1: 'MIX' } },
      { id: 'T1', fp: 'TP', at: [100, 120, 0], pins: { 1: 'WITH_TH' } },
      { id: 'T2', fp: TP_BOT, at: [400, 120, 0], pins: { 1: 'WITH_TH' } },
      { id: 'TH', fp: TH_PAD, at: [250, 120, 0], pins: { 1: 'WITH_TH' } },
      { id: 'K1', fp: 'TP', at: [100, 400, 0], pins: { 1: 'WPNET' } },
      { id: 'K2', fp: 'TP', at: [700, 400, 0], pins: { 1: 'WPNET' } }
    ],
    meta: {
      layout: {
        keepouts: [{ kind: 'mechanical', rect: [360, 360, 440, 440], reason: '机械柱' }]
      }
    }
  });

  const conflictPlan = {
    version: 1,
    nets: [
      { net: 'MIX', layer: 1, strict: true, maxVias: 0, reason: '双面贴片无通孔却要求硬层1且0过孔' },
      { net: 'WITH_TH', layer: 1, strict: false, maxVias: 0, reason: '有通孔焊盘桥接双面贴片，不应误报 MAX_VIAS_ZERO_BOTH_SMD' },
      { net: 'WPNET', waypoints: [[400, 400]], corridor: [370, 370, 430, 430], reason: '经过点落在禁布区内且通道被硬避让完全覆盖' }
    ],
    avoid: [
      { region: [350, 350, 450, 450], layer: 'any', net: 'WPNET', mode: 'hard', reason: '覆盖 WPNET 通道' }
    ]
  };
  const chk = checkRoutePlan(conflictPlan, b.design, b.geometry);
  assert.equal(chk.ok, false);
  const codes = new Set(chk.conflicts.map((c) => c.code));
  assert.ok(codes.has('STRICT_LAYER_OPPOSITE_PAD'), `应报 STRICT_LAYER_OPPOSITE_PAD：${JSON.stringify(chk.conflicts)}`);
  assert.ok(codes.has('MAX_VIAS_ZERO_BOTH_SMD'), `MIX 应报 MAX_VIAS_ZERO_BOTH_SMD：${JSON.stringify(chk.conflicts)}`);
  assert.ok(!chk.conflicts.some((c) => c.code === 'MAX_VIAS_ZERO_BOTH_SMD' && c.message.includes('WITH_TH')), 'WITH_TH 含通孔焊盘不应误报');
  assert.ok(codes.has('WAYPOINT_BLOCKED'), `应报 WAYPOINT_BLOCKED：${JSON.stringify(chk.conflicts)}`);
  assert.ok(codes.has('CORRIDOR_BLOCKED_BY_AVOID'), `应报 CORRIDOR_BLOCKED_BY_AVOID：${JSON.stringify(chk.conflicts)}`);

  // 做不到的软条目：经过点落进禁布区，布线器布通但把该条目逐条列在 report.plan.unmet 中
  const unmetPlan = {
    version: 1,
    nets: [{ net: 'WPNET', waypoints: [[400, 400]], reason: '经过点故意放在机械禁布区中心' }]
  };
  const r = routeDesign(b.design, b.geometry, { plan: unmetPlan, stitch: false });
  assert.equal(r.ok, true);
  assert.ok(r.report.plan.unmet.length >= 1, '做不到的规划条目不能悄悄忽略，必须列在 unmet 里');
  assert.ok(r.report.plan.unmet.some((u) => u.target === 'WPNET' && /经过点/.test(u.detail)), JSON.stringify(r.report.plan.unmet));
});

// ---------------------------------------------------------------- 7.4 chains（全部 6 项）
test('04d2-7.4 连接顺序 chains：拓扑验证、非默认顺序、单段覆写层宽、strict true/false、输入错误与优化/消孔后保持', () => {
  // 线性排列三个焊盘 P1(100,250) - P2(300,250) - P3(500,250)
  // 默认最短连接为 P1-P2-P3；规划指定 P1 → P3 → P2，证明确实生效
  const b = makeBoard({
    width: 700, height: 500,
    powers: { PWR: 'up', GND: 'down' },
    parts: [
      { id: 'P1', fp: TH_PAD, at: [100, 250, 0], pins: { 1: 'PWR' } },
      { id: 'P2', fp: TH_PAD, at: [300, 250, 0], pins: { 1: 'PWR' } },
      { id: 'P3', fp: TH_PAD, at: [500, 250, 0], pins: { 1: 'PWR' } },
      { id: 'X1', fp: 'TP', at: [600, 100, 0], pins: { 1: 'OTHER' } },
      { id: 'X2', fp: 'TP', at: [600, 400, 0], pins: { 1: 'OTHER' } },
      { id: 'G1', fp: 'TP', at: [600, 250, 0], pins: { 1: 'GND' } }
    ],
    nets: { PWR: { width: 12 } },
    meta: {
      layout: {
        pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }]
      }
    }
  });

  const rDef = routeDesign(b.design, b.geometry, { stitch: false });
  assert.equal(rDef.ok, true);
  const planNonDefault = {
    version: 1,
    chains: [{
      net: 'PWR',
      pads: ['P1.1', 'P3.1', 'P2.1'],
      segments: [
        { from: 'P1.1', to: 'P3.1', layer: 2, width: 20 },
        { from: 'P3.1', to: 'P2.1', layer: 1, width: 12 }
      ],
      reason: '故意指定与默认最短路不同的顺序 P1→P3→P2，且 P1→P3 段单独加宽到 20 mil 并走底层'
    }]
  };
  const chk = checkRoutePlan(planNonDefault, b.design, b.geometry);
  assert.equal(chk.ok, true, JSON.stringify({ errors: chk.errors, conflicts: chk.conflicts }));
  const chainObj = chk.compiled.chains[0];

  // 默认结果不满足 P1 → P3 → P2 链拓扑
  const ctxDef = buildContext({ design: rDef.design, geometry: b.geometry });
  assert.equal(verifyChainTopology(rDef.design, ctxDef, chainObj).ok, false, '默认布线不应满足 P1→P3→P2 拓扑');

  // 带 chains + 开启优化轮与消除过孔：拓扑仍成立，且 P1→P3 段用了 20 mil 宽走底层
  const rChain = routeDesign(b.design, b.geometry, { plan: planNonDefault, optimize: true, eliminateVias: true, stitch: false });
  assert.equal(rChain.ok, true, JSON.stringify(rChain.report.failures));
  // 额外验证：输入已有走线配合 stripTracks + chains 时不会误引用未定义变量
  const rChainStrip = routeDesign(rDef.design, b.geometry, { plan: planNonDefault, stripTracks: true, optimize: false, eliminateVias: false, stitch: false });
  assert.equal(rChainStrip.ok, true, 'stripTracks + chains 应正常布通');
  assert.equal(runDrcLite(rChain.design, b.geometry).errors.length, 0);
  const ctxChain = buildContext({ design: rChain.design, geometry: b.geometry });
  const topoAfter = verifyChainTopology(rChain.design, ctxChain, chainObj);
  assert.equal(topoAfter.ok, true, `优化轮与消除过孔后链拓扑必须仍成立：${JSON.stringify(topoAfter)}`);
  assert.equal(rChain.report.plan.unmet.length, 0, JSON.stringify(rChain.report.plan.unmet));
  const pwrTracks = rChain.design.pcb.tracks.filter((t) => t.net === 'PWR');
  assert.ok(pwrTracks.some((t) => t.width >= 20 - 1e-6 && t.layer === 2), 'P1→P3 段应按 segments 覆写为 20 mil 宽且走底层');

  // 做不到时 strict: true（留空失败）vs strict: false（回退自由连接并报告）
  const bBlocked = makeBoard({
    width: 700, height: 500, powers: {},
    parts: [
      { id: 'P1', fp: TH_PAD, at: [100, 250, 0], pins: { 1: 'N' } },
      { id: 'P2', fp: TH_PAD, at: [300, 250, 0], pins: { 1: 'N' } },
      { id: 'P3', fp: TH_PAD, at: [500, 250, 0], pins: { 1: 'N' } }
    ]
  });
  // 把 P1→P3 在层 1 上彻底隔断（而层 2 通畅）
  const rStrict = routeDesign(bBlocked.design, bBlocked.geometry, {
    plan: {
      version: 1,
      avoid: [{ region: [390, 0, 410, 500], layer: 1, net: 'N', mode: 'hard', reason: '层1全高隔断' }],
      chains: [{
        net: 'N',
        pads: ['P1.1', 'P3.1', 'P2.1'],
        strict: true,
        segments: [{ from: 'P1.1', to: 'P3.1', layer: 1, strict: true }],
        reason: 'strict: true 不可达时应留空失败'
      }]
    },
    stitch: false,
    diagnose: false
  });
  assert.equal(rStrict.ok, false, 'strict: true 链段做不到应留空不算布通');
  assert.ok(rStrict.meta.failed.includes('N'));

  // 构造链段完全被自身焊盘挡死的不可达（用硬避让把层 1 隔断且网络层也只允许层 1 对 P1→P3? 更直接：把 P3 围在两层硬避让只留一层给 P2→P3，
  // 或者把 P1→P3 设为层 1 软约束但把 P2 放在窄缝中心逼走自由连接——最干净的是两层均放非全高禁布区使 P1→P3 在 forbidden P2 下无法绕过，而自由连 P1-P2-P3 可以！）
  const bBridge = makeBoard({
    width: 700, height: 500, powers: {},
    parts: [
      { id: 'P1', fp: 'TP', at: [100, 250, 0], pins: { 1: 'N' } },
      { id: 'P2', fp: TH_PAD, at: [350, 250, 0], pins: { 1: 'N' } },
      { id: 'P3', fp: 'TP', at: [600, 250, 0], pins: { 1: 'N' } }
    ],
    meta: {
      layout: {
        // 上下两堵全层机械墙把通道夹成仅够经过 P2 焊盘的一条缝，所以不能绕过 P2 直连 P1→P3，只能 P1→P2→P3！
        keepouts: [
          { kind: 'mechanical', rect: [320, 0, 380, 210], reason: '下墙' },
          { kind: 'mechanical', rect: [320, 290, 380, 500], reason: '上墙' }
        ]
      }
    }
  });
  const unachievableChain = (strict) => ({
    version: 1,
    chains: [{ net: 'N', pads: ['P1.1', 'P3.1', 'P2.1'], strict, reason: '通道仅过 P2，无法绕过 P2 直连 P1→P3' }]
  });
  const rBridgeStrict = routeDesign(bBridge.design, bBridge.geometry, { plan: unachievableChain(true), stitch: false, diagnose: false });
  assert.equal(rBridgeStrict.ok, false, '无法绕过中间焊盘时 strict: true 应失败');
  const rBridgeSoft = routeDesign(bBridge.design, bBridge.geometry, { plan: unachievableChain(false), stitch: false });
  assert.equal(rBridgeSoft.ok, true, '无法绕过中间焊盘时 strict: false 应回退自由连接并布通');
  assert.ok(rBridgeSoft.report.plan.unmet.some((u) => u.section === 'chains'), '回退后应在报告里列出未做到的链');

  // 2.3 第 4、5 条的全部输入错误
  const errCases = [
    ['不存在的焊盘', { version: 1, chains: [{ net: 'PWR', pads: ['P1.1', 'NO_SUCH.1'], reason: 'r' }] }, 'CHAIN_UNKNOWN_PAD'],
    ['不属于该网络的焊盘', { version: 1, chains: [{ net: 'PWR', pads: ['P1.1', 'X1.1'], reason: 'r' }] }, 'CHAIN_PAD_WRONG_NET'],
    ['重复焊盘', { version: 1, chains: [{ net: 'PWR', pads: ['P1.1', 'P2.1', 'P1.1'], reason: 'r' }] }, 'CHAIN_DUPLICATE_PAD'],
    ['非相邻焊盘段', { version: 1, chains: [{ net: 'PWR', pads: ['P1.1', 'P2.1', 'P3.1'], segments: [{ from: 'P1.1', to: 'P3.1', layer: 1 }], reason: 'r' }] }, 'CHAIN_SEG_NOT_ADJACENT'],
    ['线宽比声明更窄', { version: 1, chains: [{ net: 'PWR', pads: ['P1.1', 'P2.1'], segments: [{ from: 'P1.1', to: 'P2.1', width: 8 }], reason: 'r' }] }, 'CHAIN_WIDTH_NARROWER'],
    ['地网络写入 chains', { version: 1, chains: [{ net: 'GND', pads: ['G1.1', 'G1.1'], reason: 'r' }] }, 'CHAIN_GROUND_NET'],
    ['同网络两条链互相矛盾', {
      version: 1,
      chains: [
        { net: 'PWR', pads: ['P1.1', 'P2.1', 'P3.1'], reason: 'r1' },
        { net: 'PWR', pads: ['P1.1', 'P3.1', 'P2.1'], reason: 'r2' }
      ]
    }, 'CHAIN_CONTRADICTION']
  ];
  for (const [label, doc, expectCode] of errCases) {
    const c = checkRoutePlan(doc, b.design, b.geometry);
    assert.equal(c.ok, false, `${label} 应报错`);
    assert.ok(c.errors.some((e) => e.code === expectCode), `${label} 应包含错误码 ${expectCode}，实际：${JSON.stringify(c.errors)}`);
  }
});

// ---------------------------------------------------------------- 7.5 消除过孔
test('04d2-7.5 消除过孔：短跳线能被消掉；消掉会让地平面变差时保留不动', () => {
  // 场景 A：A1(120,150)→A2(680,350)，OBS 挡在下方 (400,150)；给 SIG 构造一条带 2 过孔 80 mil 短跳线的走法
  // （(120,150)→(360,150) [via]→L2 (440,150) [via]→(680,150)→(680,350)），而顶层上 L 形等长 0 过孔 → eliminateVias 必须消掉这 2 个过孔！
  const bDirect = makeBoard({
    width: 800, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [120, 150, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [680, 350, 0], pins: { 1: 'SIG' } },
      { id: 'O1', fp: 'TP', at: [400, 120, 0], pins: { 1: 'OBS' } },
      { id: 'O2', fp: 'TP', at: [400, 180, 0], pins: { 1: 'OBS' } },
      { id: 'G1', fp: TH_PAD, at: [740, 60, 0], pins: { 1: 'GND' } }
    ],
    tracks: [track('OBS', [[400, 120], [400, 180]], 10, 1)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const S = new Space(bDirect.design, bDirect.geometry, resolveParams());
  const jumperCu = {
    tracks: [
      { layer: 1, width: 10, points: [[120, 150], [350, 150]], kind: 'route' },
      { layer: 2, width: 10, points: [[350, 150], [450, 150]], kind: 'route' },
      { layer: 1, width: 10, points: [[450, 150], [665, 150], [680, 165], [680, 350]], kind: 'route' }
    ],
    vias: [{ at: [350, 150] }, { at: [450, 150] }]
  };
  S.commit('SIG', jumperCu);
  const infoMap = new Map([['SIG', {
    net: 'SIG', w: 10, wn: null, layers: [1, 2], prefLayer: 0, viaCost: 350,
    sensitive: false, own: null, ownConn: false, layerEntryCost: { 1: 0, 2: 600 }
  }]]);
  const resMap = new Map([['SIG', { status: 'routed', conns: [], necks: [], diagExceptions: [] }]]);
  const assembleDesign = () => {
    const out = clone(bDirect.design);
    const cu = S.auto.get('SIG');
    for (const t of cu.tracks) out.pcb.tracks.push({ net: 'SIG', layer: t.layer, width: t.width, points: t.points, auto: true });
    for (const v of cu.vias) out.pcb.vias.push({ net: 'SIG', at: v.at, diameter: 24, drill: 12, auto: true });
    return { out };
  };
  const elimRes = eliminateVias(S, {
    ordered: ['SIG'],
    info: infoMap,
    results: resMap,
    islandsOf: () => [0],
    assembleDesign,
    geometry: bDirect.geometry,
    routeNetFn: (sp, inf) => {
      const r = routeDesign(bDirect.design, bDirect.geometry, { layers: { SIG: inf.layers }, optimize: false, eliminateVias: false, stitch: false });
      const sigT = r.design.pcb.tracks.filter((t) => t.net === 'SIG');
      const sigV = r.design.pcb.vias.filter((v) => v.net === 'SIG');
      return { ok: r.ok, pending: { tracks: sigT, vias: sigV }, conns: [], necks: [], diagExceptions: [], expanded: 0 };
    },
    verifyNetFn: () => [],
    maxPasses: 2
  });
  assert.equal(elimRes.viasSaved, 2, `短跳线应被消掉 2 个过孔：${JSON.stringify(elimRes)}`);
  assert.equal(S.auto.get('SIG').vias.length, 0);
  const finalA = assembleDesign().out;
  assert.equal(runDrcLite(finalA, bDirect.geometry).errors.length, 0);

  // 场景 B：顶层有一道从 y=60 到 y=440 的长墙 WALL，若消孔把 SIG 挪到顶层绕远会让结果变差（Tier 2/3）→ compare 门控拒绝并保留 2 过孔
  const lowViaParams = { maxNegotiate: 0, cost: { via: 1, gndLayerEntry: 0, bottom: 0, viaDensity: 0, turn: 20 } };
  const bKeep = makeBoard({
    width: 800, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [320, 250, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [480, 250, 0], pins: { 1: 'SIG' } },
      { id: 'W1', fp: 'TP', at: [400, 60, 0], pins: { 1: 'WALL' } },
      { id: 'W2', fp: 'TP', at: [400, 440, 0], pins: { 1: 'WALL' } },
      { id: 'G1', fp: TH_PAD, at: [740, 60, 0], pins: { 1: 'GND' } }
    ],
    tracks: [track('WALL', [[400, 60], [400, 440]], 10, 1)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const rKeep = routeDesign(bKeep.design, bKeep.geometry, { optimize: false, eliminateVias: true, stitch: false, params: lowViaParams });
  assert.equal(rKeep.ok, true);
  assert.equal(runDrcLite(rKeep.design, bKeep.geometry).errors.length, 0);
  assert.equal(nonGndVias(rKeep.design).length, 2, '消孔会让结果变差，compare 门控应拒绝并保留 2 个过孔');
  assert.equal(rKeep.report.viaElimination.viasSaved, 0);
  assert.ok(rKeep.report.viaElimination.rejectedCount >= 1);
});

// ---------------------------------------------------------------- 7.6 局部重布（--only）
test('04d2-7.6 局部重布（--only）：网络模式挤动挡路工具网且锁定/手动逐字节不动；区域模式正常生效', () => {
  const b = makeBoard({
    width: 900, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 200, 0], pins: { 1: 'NET_A' } },
      { id: 'A2', fp: 'TP', at: [800, 200, 0], pins: { 1: 'NET_A' } },
      { id: 'B1', fp: 'TP', at: [100, 340, 0], pins: { 1: 'NET_B' } },
      { id: 'B2', fp: 'TP', at: [800, 340, 0], pins: { 1: 'NET_B' } },
      { id: 'C1', fp: 'TP', at: [100, 500, 0], pins: { 1: 'NET_C' } },
      { id: 'C2', fp: 'TP', at: [800, 500, 0], pins: { 1: 'NET_C' } },
      { id: 'M1', fp: 'TP', at: [100, 80, 0], pins: { 1: 'MANUAL' } },
      { id: 'M2', fp: 'TP', at: [400, 80, 0], pins: { 1: 'MANUAL' } }
    ],
    tracks: [track('MANUAL', [[100, 80], [400, 80]], 10, 1)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });

  const r0 = routeDesign(b.design, b.geometry, { stitch: false });
  assert.equal(r0.ok, true);
  const manualBefore = JSON.stringify(r0.design.pcb.tracks.filter((t) => t.net === 'MANUAL'));
  const netCBefore = JSON.stringify(r0.design.pcb.tracks.filter((t) => t.net === 'NET_C'));

  // 修改规划：硬避让把 NET_A 在 x=400..500 处逼进 [330..350] 窄缝——正好穿过原 NET_B (y=340) 的顶层路径，迫使 NET_B 让位！
  const localPlan = {
    version: 1,
    nets: [{ net: 'NET_A', layer: 1, strict: true, reason: 'NET_A 改从中部通道走顶层' }],
    avoid: [
      { region: [400, 0, 500, 325], layer: 1, net: 'NET_A', mode: 'hard', reason: '封住下方' },
      { region: [400, 355, 500, 600], layer: 1, net: 'NET_A', mode: 'hard', reason: '封住上方，只留 y=325..355 通道' }
    ],
    locks: [{ net: 'NET_C', reason: '锁定 NET_C 不允许被改动' }]
  };
  const rLoc = routeDesign(r0.design, b.geometry, { plan: localPlan, only: 'NET_A', stitch: false });
  assert.equal(rLoc.ok, true, JSON.stringify(rLoc.report.failures));
  assert.equal(runDrcLite(rLoc.design, b.geometry).errors.length, 0);
  assert.equal(rLoc.report.localReroute.mode, 'nets');
  assert.deepEqual(rLoc.report.localReroute.targetNets, ['NET_A']);
  assert.ok(rLoc.report.localReroute.pushedNets.includes('NET_B'), `应挤动挡路的 NET_B：${JSON.stringify(rLoc.report.localReroute)}`);
  assert.ok(rLoc.report.localReroute.compare && rLoc.report.localReroute.compare.verdict);

  // 锁定网络与手动走线逐字节不动
  assert.equal(JSON.stringify(rLoc.design.pcb.tracks.filter((t) => t.net === 'MANUAL')), manualBefore);
  assert.equal(JSON.stringify(rLoc.design.pcb.tracks.filter((t) => t.net === 'NET_C')), netCBefore);

  // 区域模式：--only @B1:C2
  const rReg = routeDesign(r0.design, b.geometry, { only: '@B1:C2', stitch: false });
  assert.equal(rReg.ok, true);
  assert.equal(runDrcLite(rReg.design, b.geometry).errors.length, 0);
  assert.equal(rReg.report.localReroute.mode, 'region');
  assert.equal(JSON.stringify(rReg.design.pcb.tracks.filter((t) => t.net === 'MANUAL')), manualBefore);
});

// ---------------------------------------------------------------- 7.7 见缝补地过孔
test('04d2-7.7 见缝补地过孔：无 200 mil 空格密板能补孔且 DRC 0、死铜接地、晶振包地达标并报缺口、二次调用幂等', () => {
  // (1) 密板：每隔 110 mil 排一根顶层走线，没有任何 200 mil 整块空格，但条带间有缝隙
  const parts = [];
  const tracks = [];
  for (let i = 0; i < 5; i += 1) {
    const y = 80 + i * 110;
    parts.push({ id: `L${i}`, fp: 'TP', at: [60, y, 0], pins: { 1: `S${i}` } });
    parts.push({ id: `R${i}`, fp: 'TP', at: [740, y, 0], pins: { 1: `S${i}` } });
    tracks.push(track(`S${i}`, [[60, y], [740, y]], 10, 1));
  }
  const bDense = makeBoard({
    width: 800, height: 600,
    powers: { GND: 'down' },
    parts,
    tracks,
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const d1 = clone(bDense.design);
  const res1 = stitchGroundVias(d1, bDense.geometry);
  assert.ok(res1.added > 0, `密板没有 200 mil 空格也应见缝补上地过孔，实际 ${res1.added}`);
  assert.equal(runDrcLite(d1, bDense.geometry).errors.length, 0);
  assert.equal(stitchGroundVias(d1, bDense.geometry).added, 0, '二次补地过孔必须幂等（补 0 个）');

  // (2) 死铜岛被接地
  const bIsland = makeBoard({
    width: 800, height: 600,
    powers: { GND: 'down' },
    parts: [
      { id: 'P1', fp: 'TP', at: [200, 150, 0], pins: { 1: 'RING' } },
      { id: 'P2', fp: 'TP', at: [600, 450, 0], pins: { 1: 'RING' } },
      { id: 'G1', fp: TH_PAD, at: [80, 80, 0], pins: { 1: 'GND' } }
    ],
    tracks: [track('RING', [[200, 150], [600, 150], [600, 450], [200, 450], [200, 150]], 12, 1)],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const mBefore = measureRouting(bIsland.design, bIsland.geometry, { includeCongestion: false });
  assert.ok(mBefore.planes[0].deadCount >= 1, '补孔前顶层围出的内部铜皮应是死铜');
  const dIsl = clone(bIsland.design);
  const stIsl = stitchGroundVias(dIsl, bIsland.geometry);
  assert.ok(stIsl.byCategory.dead_copper >= 1, `应分类计入 dead_copper：${JSON.stringify(stIsl.byCategory)}`);
  const mAfter = measureRouting(dIsl, bIsland.geometry, { includeCongestion: false });
  assert.equal(mAfter.planes[0].deadCount, 0, '补孔后顶层死铜岛应全部接地');
  assert.equal(runDrcLite(dIsl, bIsland.geometry).errors.length, 0);

  // (3) 晶振外围包地：满足 WL-SIG-002 数量，且被整侧禁铺铜区挡住的位置列在 crystalGaps 里
  const bXtal = makeBoard({
    width: 1000, height: 800,
    powers: { GND: 'down' },
    parts: [
      { id: 'X1', fp: 'XTAL', at: [500, 400, 0], pins: { 1: 'XTAL1', 2: 'GND', 3: 'XTAL2', 4: 'GND' } },
      { id: 'C1', fp: 'R0603', at: [360, 450, 0], pins: { 1: 'XTAL1', 2: 'GND' } },
      { id: 'C2', fp: 'R0603', at: [360, 350, 0], pins: { 1: 'XTAL2', 2: 'GND' } },
      { id: 'U1', fp: 'SOIC8', at: [160, 400, 0], pins: { 5: 'XTAL2', 6: 'XTAL1', 4: 'GND' } }
    ],
    meta: {
      layout: {
        pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
        // 整条上侧禁铺区覆盖晶振+电容上方，制造明确可验证的包地缺口
        keepouts: [{ kind: 'no-pour', rect: [280, 480, 620, 620], reason: '晶振上方禁铺区' }]
      }
    }
  });
  const dX = clone(bXtal.design);
  const stX = stitchGroundVias(dX, bXtal.geometry);
  assert.equal(stX.crystalRing.length, 1);
  assert.ok(stX.crystalRing[0].after >= stX.crystalRing[0].need, `晶振外围应达标（need ${stX.crystalRing[0].need}，实际 ${stX.crystalRing[0].after}）`);
  assert.equal(stX.crystalRing[0].met, true);
  assert.ok(stX.crystalGaps.length >= 1, `被禁铺区挡住的晶振包地位置应报出缺口：${JSON.stringify(stX.crystalRing)}`);
  assert.equal(runDrcLite(dX, bXtal.geometry).errors.length, 0);
  assert.equal(stitchVias(dX, bXtal.geometry), 0, 'stitchVias 二次调用应补 0 个');
});

// ---------------------------------------------------------------- 7.8 流水线状态机（route-plan.json 失效）
test('04d2-7.8 流水线：新增/修改/删除 route-plan.json 使第 7 步与已校验失效', () => {
  const work = tmpDir('wish-plan-state-');
  initWork(work, { wish: '测试规划失效', level: 'L2' });
  const files = ['spec.json', 'blocks.json', 'floorplan.json', 'design.json', 'geometry.json', 'routes.json'];
  for (const f of files) fs.writeFileSync(path.join(work, f), '{}\n');
  let st = loadState(work);
  for (const id of ['spec', 'confirm', 'architecture', 'compose', 'floorplan', 'expand', 'route', 'build', 'verify']) {
    recordResult(work, st, id, { ok: true });
  }
  saveState(work, st);
  assert.ok(st.verified, 'verify 通过后应写入 verified');

  // 1. 新增 route-plan.json → 第 7 步（route）与 verified 失效
  const planPath = path.join(work, 'route-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ version: 1, layers: { 2: { role: 'gnd-priority', reason: '保地' } } }, null, 2));
  st = loadState(work);
  let notes = reconcile(work, st);
  assert.ok(notes.some((n) => n.includes('route-plan.json')), `新增 route-plan.json 应产生失效说明：${JSON.stringify(notes)}`);
  assert.equal(st.steps.route.status, 'pending');
  assert.equal(st.steps.build.status, 'pending');
  assert.equal(st.verified, undefined, '新增 route-plan.json 后 verified 应失效');
  assert.ok(st.verify_stale && st.verify_stale.files.includes('route-plan.json'));

  // 2. 重新通过后再修改 route-plan.json → 再次失效
  for (const id of ['route', 'build', 'verify']) recordResult(work, st, id, { ok: true });
  saveState(work, st);
  assert.ok(st.verified && st.verified.hashes['route-plan.json']);
  fs.writeFileSync(planPath, JSON.stringify({ version: 1, layers: { 2: { role: 'signal', reason: '改规划' } } }, null, 2));
  st = loadState(work);
  notes = reconcile(work, st);
  assert.ok(notes.some((n) => n.includes('route-plan.json')));
  assert.equal(st.steps.route.status, 'pending');
  assert.equal(st.verified, undefined, '修改 route-plan.json 后 verified 必须失效');

  // 3. 重新通过后再删除 route-plan.json → 同样失效
  for (const id of ['route', 'build', 'verify']) recordResult(work, st, id, { ok: true });
  saveState(work, st);
  fs.unlinkSync(planPath);
  st = loadState(work);
  notes = reconcile(work, st);
  assert.ok(notes.some((n) => n.includes('route-plan.json')));
  assert.equal(st.steps.route.status, 'pending');
  assert.equal(st.verified, undefined, '删除 route-plan.json 后 verified 必须失效');
});

// ---------------------------------------------------------------- 7.9 确定性 + CLI 冒烟
test('04d2-7.9 确定性（含规划+链+补地过孔两次运行逐字节相同）与 CLI 命令冒烟', () => {
  const b = makeBoard({
    width: 700, height: 500,
    powers: { PWR: 'up', GND: 'down' },
    parts: [
      { id: 'P1', fp: TH_PAD, at: [100, 250, 0], pins: { 1: 'PWR' } },
      { id: 'P2', fp: TH_PAD, at: [300, 250, 0], pins: { 1: 'PWR' } },
      { id: 'P3', fp: TH_PAD, at: [500, 250, 0], pins: { 1: 'PWR' } },
      { id: 'S1', fp: 'TP', at: [200, 100, 0], pins: { 1: 'SIG' } },
      { id: 'S2', fp: 'TP', at: [200, 400, 0], pins: { 1: 'SIG' } },
      { id: 'G1', fp: TH_PAD, at: [600, 400, 0], pins: { 1: 'GND' } }
    ],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const plan = {
    version: 1,
    layers: { 2: { role: 'gnd-priority', direction: 'h', reason: '底层保地' } },
    chains: [{ net: 'PWR', pads: ['P1.1', 'P3.1', 'P2.1'], reason: '电源按顺序串连' }],
    nets: [{ net: 'SIG', layer: 1, corridor: '@A1:B2', waypoints: [[200, 200]], reason: 'SIG 走左侧通道' }],
    avoid: [{ region: [550, 80, 650, 180], layer: 1, mode: 'soft', reason: '预留测试点空间' }]
  };

  const r1 = routeDesign(b.design, b.geometry, { plan, stitch: true });
  const r2 = routeDesign(b.design, b.geometry, { plan, stitch: true });
  assert.equal(r1.ok, true);
  assert.equal(sha(r1.design), sha(r2.design), '含规划、链、补地过孔两次运行输出必须逐字节相同');

  // 预览图包含规划叠层（通道、避让区、经过点、链顺序）
  const { svg } = renderRouteSvg({ design: r1.design, geometry: b.geometry, plan });
  assert.match(svg, /通道:SIG/, '预览图应绘出通道');
  assert.match(svg, /避让/, '预览图应绘出避让区');
  assert.match(svg, /PWR#1/, '预览图应绘出链顺序箭头');
  assert.match(svg, /polygon/, '预览图应绘出经过点菱形');

  // CLI: plan-check / route --plan / route --only
  const dir = tmpDir('wish-cli-04d2-');
  const dFile = path.join(dir, 'design.json');
  const gFile = path.join(dir, 'geometry.json');
  const pFile = path.join(dir, 'route-plan.json');
  const outFile = path.join(dir, 'routed.json');
  const locFile = path.join(dir, 'local.json');
  fs.writeFileSync(dFile, JSON.stringify(b.design, null, 2));
  fs.writeFileSync(gFile, JSON.stringify(b.geometry, null, 2));
  fs.writeFileSync(pFile, JSON.stringify(plan, null, 2));

  const pc = runWish(['route', 'plan-check', pFile, '--design', dFile, '--geometry', gFile, '--json']);
  assert.equal(pc.status, 0, pc.stderr || pc.stdout);
  assert.equal(JSON.parse(pc.stdout).ok, true);

  const rt = runWish(['route', '--design', dFile, '--geometry', gFile, '--plan', pFile, '--out', outFile, '--json']);
  assert.equal(rt.status, 0, rt.stderr || rt.stdout);
  const rtJson = JSON.parse(rt.stdout);
  assert.equal(rtJson.ok, true);
  assert.equal(rtJson.plan.unmet.length, 0);

  const lr = runWish(['route', '--design', outFile, '--geometry', gFile, '--plan', pFile, '--only', 'SIG', '--out', locFile, '--json']);
  assert.equal(lr.status, 0, lr.stderr || lr.stdout);
  const lrJson = JSON.parse(lr.stdout);
  assert.equal(lrJson.ok, true);
  assert.equal(lrJson.localReroute.mode, 'nets');
});

// ---------------------------------------------------------------- 审核意见 2.1：locks 与 --strip-tracks / 未连通锁定网 / 总连通性把关
test('04d2-审核2.1：--strip-tracks 保留 locks 走线与过孔；锁定未连通网络报错退出码 1；总连通性把关兜底', () => {
  // (1) --strip-tracks 保留 locks 锁定的网络（走线 + 过孔均逐字节不动）
  const b1 = makeBoard({
    width: 800, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'L1', fp: 'TP', at: [100, 120, 0], pins: { 1: 'LOCKED' } },
      { id: 'L2', fp: 'TP', at: [500, 120, 0], pins: { 1: 'LOCKED' } },
      { id: 'S1', fp: 'TP', at: [100, 360, 0], pins: { 1: 'SIG' } },
      { id: 'S2', fp: 'TP', at: [700, 360, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [
      track('LOCKED', [[100, 120], [260, 120]], 10, 1),
      track('LOCKED', [[260, 120], [340, 120]], 10, 2),
      track('LOCKED', [[340, 120], [500, 120]], 10, 1),
      track('SIG', [[100, 360], [700, 360]], 10, 1)
    ],
    vias: [via('LOCKED', 260, 120), via('LOCKED', 340, 120)]
  });
  const lockedTracksBefore = JSON.stringify(b1.design.pcb.tracks.filter((t) => t.net === 'LOCKED'));
  const lockedViasBefore = JSON.stringify(b1.design.pcb.vias.filter((v) => v.net === 'LOCKED'));
  const lockPlan = { version: 1, locks: [{ net: 'LOCKED', reason: '锁定已有走线和过孔' }] };

  const rStrip = routeDesign(b1.design, b1.geometry, { plan: lockPlan, stripTracks: true, stitch: false });
  assert.equal(rStrip.ok, true, JSON.stringify(rStrip.report.failures));
  assert.equal(runDrcLite(rStrip.design, b1.geometry).errors.length, 0);
  assert.equal(JSON.stringify(rStrip.design.pcb.tracks.filter((t) => t.net === 'LOCKED')), lockedTracksBefore, '--strip-tracks 不得删掉锁定网络的走线');
  assert.equal(JSON.stringify(rStrip.design.pcb.vias.filter((v) => v.net === 'LOCKED')), lockedViasBefore, '--strip-tracks 不得删掉锁定网络的过孔');
  assert.deepEqual(rStrip.report.connectivity.unconnected, []);
  assert.equal(rStrip.report.plan.unmet.length, 0);

  // (2) 锁定一个本身尚未连通的网络：plan-check 提前警告；全量与 --only 均返回 ok: false、退出码 1、unmet 写明原因
  const b2 = makeBoard({
    width: 800, height: 500,
    powers: {},
    parts: [
      { id: 'L1', fp: 'TP', at: [100, 120, 0], pins: { 1: 'LOCKED_OPEN' } },
      { id: 'L2', fp: 'TP', at: [500, 120, 0], pins: { 1: 'LOCKED_OPEN' } },
      { id: 'S1', fp: 'TP', at: [100, 360, 0], pins: { 1: 'SIG' } },
      { id: 'S2', fp: 'TP', at: [700, 360, 0], pins: { 1: 'SIG' } }
    ],
    tracks: [track('SIG', [[100, 360], [700, 360]], 10, 1)]
  });
  const openLockPlan = { version: 1, locks: [{ net: 'LOCKED_OPEN', reason: '误锁了尚未走线的网络' }] };

  const chk = checkRoutePlan(openLockPlan, b2.design, b2.geometry);
  assert.ok(chk.warnings.some((w) => w.code === 'LOCKED_NET_UNCONNECTED' && /LOCKED_OPEN/.test(w.message)), `plan-check 应提前给出未连通锁定提醒：${JSON.stringify(chk.warnings)}`);

  const rFull = routeDesign(b2.design, b2.geometry, { plan: openLockPlan, stitch: false });
  assert.equal(rFull.ok, false, '锁定未连通网络时全量布线 ok 不能为 true');
  assert.ok(rFull.report.failures.some((f) => f.net === 'LOCKED_OPEN' && f.reason === 'locked_unconnected'), JSON.stringify(rFull.report.failures));
  assert.ok(rFull.report.plan.unmet.some((u) => u.id === 'locks[0]' && /锁定的网络本身没有连通/.test(u.detail)), JSON.stringify(rFull.report.plan.unmet));

  const rOnly = routeDesign(b2.design, b2.geometry, { plan: openLockPlan, only: 'SIG', stitch: false });
  assert.equal(rOnly.ok, false, '锁定未连通网络时 --only 别的网络 ok 也不能为 true');
  assert.ok(rOnly.report.failures.some((f) => f.net === 'LOCKED_OPEN' && f.reason === 'locked_unconnected'));
  assert.ok(rOnly.report.plan.unmet.some((u) => u.id === 'locks[0]' && /锁定的网络本身没有连通/.test(u.detail)));

  // CLI 退出码必须为 1
  const dir = tmpDir('wish-lock-open-');
  const dFile = path.join(dir, 'design.json');
  const gFile = path.join(dir, 'geometry.json');
  const pFile = path.join(dir, 'plan.json');
  fs.writeFileSync(dFile, JSON.stringify(b2.design, null, 2));
  fs.writeFileSync(gFile, JSON.stringify(b2.geometry, null, 2));
  fs.writeFileSync(pFile, JSON.stringify(openLockPlan, null, 2));
  const cliRes = runWish(['route', '--design', dFile, '--geometry', gFile, '--plan', pFile, '--only', 'SIG', '--json']);
  assert.equal(cliRes.status, 1, `锁定未连通网络 CLI 应返回退出码 1，实际 ${cliRes.status}`);
  assert.equal(JSON.parse(cliRes.stdout).ok, false);

  // (3) 总连通性把关：任意应当布线的非地网络出现在 connectivity.unconnected 里，即使走 --only 其他网络分支，ok 也不得为 true
  const rGuard = routeDesign(b2.design, b2.geometry, { only: 'SIG', stitch: false });
  assert.equal(rGuard.ok, false, '未目标化的非地网络仍未连通时，总把关必须阻止 ok: true');
  assert.ok(rGuard.report.connectivity.unconnected.includes('LOCKED_OPEN'));
  assert.ok(rGuard.report.failures.some((f) => f.net === 'LOCKED_OPEN'), JSON.stringify(rGuard.report.failures));
});

// ---------------------------------------------------------------- 审核意见 2.2：按区域局部重布多网一起协商 + “比重布前更差”首行提示
test('04d2-审核2.2：区域内多根线先接回边界且过孔不增加；结果更差时首行写明', () => {
  // 合成板：4 根竖向信号 S1..S4 与 1 根 24 mil 粗电源线 PWR 在区域 @A1:D3 内交叉竞争
  const parts = [
    { id: 'P1', fp: 'TP', at: [80, 300, 0], pins: { 1: 'PWR' } },
    { id: 'P2', fp: 'TP', at: [720, 300, 0], pins: { 1: 'PWR' } },
    { id: 'O1', fp: 'TP', at: [80, 520, 0], pins: { 1: 'OUTSIDE' } },
    { id: 'O2', fp: 'TP', at: [720, 520, 0], pins: { 1: 'OUTSIDE' } }
  ];
  for (let i = 0; i < 4; i += 1) {
    const x = 220 + i * 100;
    parts.push({ id: `U${i + 1}`, fp: 'TP', at: [x, 100, 0], pins: { 1: `S${i + 1}` } });
    parts.push({ id: `H${i + 1}`, fp: 'TP', at: [x, 440, 0], pins: { 1: `S${i + 1}` } });
  }
  const b = makeBoard({
    width: 800, height: 600,
    powers: { PWR: 'up', GND: 'down' },
    parts,
    meta: {
      layout: {
        pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }],
        nets: { PWR: { width: 24, current_mA: 300 } }
      }
    }
  });

  const r0 = routeDesign(b.design, b.geometry, { stitch: false });
  assert.equal(r0.ok, true);
  const viasBefore = nonGndVias(r0.design).length;
  const outsideBefore = JSON.stringify(r0.design.pcb.tracks.filter((t) => t.net === 'OUTSIDE'));

  const rReg = routeDesign(r0.design, b.geometry, { only: '@A1:D2', stitch: false });
  assert.equal(rReg.ok, true, JSON.stringify(rReg.report.failures));
  assert.equal(runDrcLite(rReg.design, b.geometry).errors.length, 0);
  assert.equal(rReg.report.localReroute.mode, 'region');
  assert.ok(rReg.report.localReroute.targetNets.length >= 4, `区域内应命中多根竞争线：${JSON.stringify(rReg.report.localReroute.targetNets)}`);
  const expanded = rReg.report.localReroute.expandedToWholeNet;
  assert.equal(rReg.report.negotiation.enabled, expanded.length > 1, '只有放宽为整网的多个目标一起进协商');
  const viasAfter = nonGndVias(rReg.design).length;
  assert.ok(viasAfter <= viasBefore, `区域重布后过孔不应增加（重布前 ${viasBefore}，重布后 ${viasAfter}）`);
  assert.notEqual(rReg.report.localReroute.compare.verdict, 'worse', JSON.stringify(rReg.report.localReroute.compare));
  assert.equal(JSON.stringify(rReg.design.pcb.tracks.filter((t) => t.net === 'OUTSIDE')), outsideBefore, '区域外网络应逐字节不动');

  // 验证“比重布前更差”时照常输出，且汇报第一行直接写明退化项
  const bWorse = makeBoard({
    width: 800, height: 500,
    powers: { GND: 'down' },
    parts: [
      { id: 'A1', fp: 'TP', at: [200, 250, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [600, 250, 0], pins: { 1: 'SIG' } },
      { id: 'G1', fp: TH_PAD, at: [80, 80, 0], pins: { 1: 'GND' } }
    ],
    meta: { layout: { pours: [{ net: 'GND', layer: 1 }, { net: 'GND', layer: 2 }] } }
  });
  const rw0 = routeDesign(bWorse.design, bWorse.geometry, { stitch: false });
  assert.equal(rw0.ok, true);
  assert.equal(nonGndVias(rw0.design).length, 0);
  const worsePlan = {
    version: 1,
    avoid: [{ region: [360, 0, 440, 500], layer: 1, net: 'SIG', mode: 'hard', reason: '顶层全高硬避让，迫使局部重布打 2 孔换到底层' }]
  };
  const rw1 = routeDesign(rw0.design, bWorse.geometry, { plan: worsePlan, only: 'SIG', stitch: false });
  assert.equal(rw1.ok, true);
  assert.equal(rw1.report.localReroute.compare.verdict, 'worse');
  const firstLine = formatRoute(rw1.report).split('\n')[0];
  assert.match(firstLine, /^比重布前更差/, `首行应写明比重布前更差，实际：${firstLine}`);
  assert.match(firstLine, /非地过孔/, `首行应列出差在哪几项，实际：${firstLine}`);
});

// ---------------------------------------------------------------- 审核意见 2.3：三种硬约束拦断的失败诊断
test('04d2-审核2.3a：avoid hard 拦断时明确指出 avoid[0]、首选项建议放宽、plan.unmet 标明导致布不通', () => {
  const b = makeBoard({
    width: 800, height: 500, powers: {},
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 250, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [700, 250, 0], pins: { 1: 'SIG' } }
    ]
  });
  const plan = {
    version: 1,
    avoid: [{ region: [370, 0, 430, 500], layer: 'any', net: 'SIG', mode: 'hard', reason: '双层竖向硬拦断 SIG' }]
  };
  const r = routeDesign(b.design, b.geometry, { plan, stitch: false });
  assert.equal(r.ok, false);
  const f = r.report.failures.find((x) => x.net === 'SIG');
  assert.ok(f, '应输出 SIG 失败诊断');
  assert.equal(f.reason, 'plan-hard');
  assert.ok(f.blockages.some((blk) => blk.planItem === 'avoid[0]' && /avoid\[0\]/.test(blk.text)), JSON.stringify(f.blockages));
  assert.equal(f.options[0].id, 'A');
  assert.match(f.options[0].text, /放宽这一条.*avoid\[0\]/, f.options[0].text);
  const unmet = r.report.plan.unmet.find((u) => u.id === 'avoid[0]');
  assert.ok(unmet, `avoid[0] 必须写入 plan.unmet：${JSON.stringify(r.report.plan)}`);
  assert.match(unmet.detail, /已遵守，但导致 SIG 布不通/, unmet.detail);
});

test('04d2-审核2.3b：nets[].strict 硬层限制拦断时明确指出 nets[0]、首选项建议放宽、plan.unmet 标明导致布不通', () => {
  // 顶层从 y=10 到 y=490 被固定走线 WALL 竖向截断（底层完全畅通），但规划硬性把 SIG 锁在层 1
  const b = makeBoard({
    width: 800, height: 500, powers: {},
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 250, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [700, 250, 0], pins: { 1: 'SIG' } },
      { id: 'W1', fp: 'TP', at: [400, 40, 0], pins: { 1: 'WALL' } },
      { id: 'W2', fp: 'TP', at: [400, 460, 0], pins: { 1: 'WALL' } }
    ],
    tracks: [track('WALL', [[400, 20], [400, 480]], 20, 1)]
  });
  const plan = {
    version: 1,
    nets: [{ net: 'SIG', layer: 1, strict: true, reason: '强制 SIG 仅走顶层' }]
  };
  const r = routeDesign(b.design, b.geometry, { plan, stitch: false });
  assert.equal(r.ok, false);
  const f = r.report.failures.find((x) => x.net === 'SIG');
  assert.ok(f, '应输出 SIG 失败诊断');
  assert.equal(f.reason, 'plan-hard');
  assert.ok(f.blockages.some((blk) => blk.planItem === 'nets[0]' && /nets\[0\]/.test(blk.text)), JSON.stringify(f.blockages));
  assert.equal(f.options[0].id, 'A');
  assert.match(f.options[0].text, /放宽这一条.*nets\[0\]/, f.options[0].text);
  const unmet = r.report.plan.unmet.find((u) => u.id === 'nets[0]');
  assert.ok(unmet, `nets[0] 必须写入 plan.unmet：${JSON.stringify(r.report.plan)}`);
  assert.match(unmet.detail, /已遵守，但导致 SIG 布不通/, unmet.detail);
});

test('04d2-审核2.3c：locks 锁定挡路网络时明确指出 locks[0]、首选项建议放宽、plan.unmet 标明导致布不通', () => {
  // LOCKED_WALL 在顶底层都有贯穿全高的走线把板子截断，并写在 locks 里不可挤动
  const b = makeBoard({
    width: 800, height: 500, powers: {},
    parts: [
      { id: 'A1', fp: 'TP', at: [100, 250, 0], pins: { 1: 'SIG' } },
      { id: 'A2', fp: 'TP', at: [700, 250, 0], pins: { 1: 'SIG' } },
      { id: 'W1', fp: 'TP', at: [400, 40, 0], pins: { 1: 'LOCKED_WALL' } },
      { id: 'W2', fp: 'TP', at: [400, 460, 0], pins: { 1: 'LOCKED_WALL' } }
    ],
    tracks: [
      track('LOCKED_WALL', [[400, 20], [400, 480]], 20, 1),
      track('LOCKED_WALL', [[400, 20], [400, 480]], 20, 2)
    ]
  });
  const plan = {
    version: 1,
    locks: [{ net: 'LOCKED_WALL', reason: '锁定双层竖向走线挡住 SIG' }]
  };
  const r = routeDesign(b.design, b.geometry, { plan, stitch: false });
  assert.equal(r.ok, false);
  const f = r.report.failures.find((x) => x.net === 'SIG');
  assert.ok(f, '应输出 SIG 失败诊断');
  assert.equal(f.reason, 'plan-hard');
  assert.ok(f.blockages.some((blk) => blk.planItem === 'locks[0]' && /locks\[0\]/.test(blk.text)), JSON.stringify(f.blockages));
  assert.equal(f.options[0].id, 'A');
  assert.match(f.options[0].text, /放宽这一条.*locks\[0\]/, f.options[0].text);
  const unmet = r.report.plan.unmet.find((u) => u.id === 'locks[0]');
  assert.ok(unmet, `locks[0] 必须写入 plan.unmet：${JSON.stringify(r.report.plan)}`);
  assert.match(unmet.detail, /已遵守，但导致 SIG 布不通/, unmet.detail);
});
