// 任务 04d1 第 10 节：合成小板测试（不依赖用户文件、不依赖浏览器）。
// 覆盖：地平面碎裂手算、compare 逐级判定与容差、位置写法、手动走线保护、route edit 原子性与合法性、hotspots、确定性。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContext } from '../src/lint/context.js';
import { groundPlanes, planes } from '../src/metrics/planes.js';
import { measureRouting } from '../src/metrics/routing.js';
import { compareRouting } from '../src/metrics/compare.js';
import {
  parseRegion, parsePadRef, parseElementRef, cellOfPoint,
  routeDesign, resolveProvenance, writeProvenance,
  editRoutes, findHotspots, formatHotspots, renderRouteSvg, regionInventory
} from '../src/route/index.js';
import { applyReadback } from '../src/cli/commands/readback.js';
import { tidyDesign } from '../src/tidy/index.js';
import { main } from '../src/cli/main.js';
import { routesHash } from '../tools/routes-hash.js';

const clone = (v) => JSON.parse(JSON.stringify(v));

/** 构造一块简单的两层合成板（2 个电阻 + 2 个电容或自定义器件，1000 × 800 mil）。 */
function makeSmallBoard({ tracks = [], vias = [], extraParts = [], extraFps = [], rules = {}, keepouts = [], pours = true } = {}) {
  const design = {
    name: 'small-04d1',
    powers: { GND: 'down' },
    board: { width: 1000, height: 800, layers: 2 },
    parts: [
      { id: 'R1', ic: '0805', value: '1k', pins: { 1: 'P3.6/WR#', 2: 'SIG_A' } },
      { id: 'R2', ic: '0805', value: '1k', pins: { 1: 'P3.6/WR#', 2: 'SIG_B' } },
      { id: 'C3', ic: '0805', value: '100nF', pins: { 1: 'SIG_A', 2: 'GND' } },
      { id: 'C4', ic: '0805', value: '100nF', pins: { 1: 'SIG_B', 2: 'GND' } },
      ...extraParts
    ],
    pcb: {
      mode: 'routed',
      rules: { clearance: 10, trackWidth: 10, edgeClearance: 12, ...rules },
      place: {
        R1: [200, 300, 0],
        R2: [600, 300, 0],
        C3: [200, 500, 0],
        C4: [600, 500, 0],
        ...Object.fromEntries(extraParts.map((p) => [p.id, p._place || [400, 400, 0]]))
      },
      tracks: clone(tracks),
      vias: clone(vias)
    },
    meta: {
      layout: {
        ...(pours ? { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1000, 800] }] } : {}),
        ...(keepouts.length ? { keepouts } : {})
      }
    }
  };
  const smd0805 = (ref) => ({
    ref,
    bbox: { x1: -50, y1: -25, x2: 50, y2: 25 },
    pads: [
      { num: '1', at: [-35, 0], width: 30, height: 40, layer: 1 },
      { num: '2', at: [35, 0], width: 30, height: 40, layer: 1 }
    ]
  });
  const geometry = {
    footprints: [
      smd0805('R1'), smd0805('R2'), smd0805('C3'), smd0805('C4'),
      ...extraFps
    ]
  };
  return { design, geometry };
}

// ---------------------------------------------------------------- 1. 地平面碎裂与手算一致

test('04d1-1：地平面碎裂指标与手算结果一致', () => {
  const design = {
    board: { width: 100, height: 60, layers: 2 },
    powers: { GND: 'down' },
    parts: [],
    pcb: {
      rules: { clearance: 1, edgeClearance: 1, trackWidth: 10 },
      place: {},
      tracks: [{ net: 'SIG', layer: 1, width: 10, points: [[50, 0], [50, 60]] }],
      vias: [{ net: 'GND', at: [15, 15], diameter: 12, drill: 6 }]
    }
  };
  const ctx = buildContext({ design, geometry: { footprints: [] } });
  const gp = groundPlanes(ctx);
  // 顶层：宽 100 高 60，10 mil 格 → 10×6=60 格；x=50 走线宽 10 + 间距 1 挡住中间 2 列 (x=45,55)，剩左 4×6=24 格(活) 和 右 4×6=24 格(死铜 2400 mil²)
  assert.equal(gp[0].islands, 2);
  assert.equal(gp[0].maxShare, 0.5);
  assert.equal(gp[0].deadCount, 1);
  assert.equal(gp[0].deadArea_mil2, 2400);
  // 底层完整 1 岛、0 死铜
  assert.equal(gp[1].islands, 1);
  assert.equal(gp[1].maxShare, 1);
  assert.equal(gp[1].deadCount, 0);
  assert.equal(gp[1].deadArea_mil2, 0);
  // 兼容 exam 口径
  assert.deepEqual(planes(ctx), [
    { 岛数: 2, 最大占比: 0.5, 死铜数: 1, '死铜面积mil²': 2400 },
    { 岛数: 1, 最大占比: 1, 死铜数: 0, '死铜面积mil²': 0 }
  ]);
});

// ---------------------------------------------------------------- 2. compare 逐级判定与容差

test('04d1-2：compare 覆盖更好/更差/需要判断，漏布即使地平面更完整也判更差，容差内视为持平', () => {
  const base = {
    drc: { errors: 0 },
    connectivity: { unconnected: [] },
    sensitiveZones: { count: 0 },
    planes: [
      { layer: 1, islands: 1, maxShare: 0.90, deadCount: 0, deadArea_mil2: 0 },
      { layer: 2, islands: 1, maxShare: 0.95, deadCount: 0, deadArea_mil2: 0 }
    ],
    vias: { nonGnd: 12 },
    shortJumpers: { count: 4 },
    length: { nonGnd_mil: 1000 },
    bends: { total: 20 },
    diagonals: { overDiagMax: 1 }
  };

  // (a) 漏布一个网络但地平面更完整 → 第 1 级直接判更差
  const droppedNet = clone(base);
  droppedNet.connectivity.unconnected = ['NET1'];
  droppedNet.planes[0].maxShare = 1.0;
  droppedNet.planes[1].maxShare = 1.0;
  droppedNet.vias.nonGnd = 0;
  const rDrop = compareRouting(base, droppedNet);
  assert.equal(rDrop.verdict, 'worse');
  assert.equal(rDrop.decidedByTier, 1);

  // (b) 地平面占比只差 0.1%（< 1 个百分点容差）但少打 10 个过孔 → 第 2 级持平，第 4 级判更好
  const tinyPlaneDrop = clone(base);
  tinyPlaneDrop.planes[1].maxShare = 0.949;
  tinyPlaneDrop.vias.nonGnd = 2;
  const rBetter = compareRouting(base, tinyPlaneDrop);
  assert.equal(rBetter.verdict, 'better');
  assert.equal(rBetter.decidedByTier, 4);

  // (c) 线长变化 0.5%（≤ 1% 容差）且其他不变 → 持平
  const tinyLen = clone(base);
  tinyLen.length.nonGnd_mil = 1005;
  assert.equal(compareRouting(base, tinyLen).verdict, 'same');

  // (d) 同级内有升有降（过孔变少但弯数变多）→ 需要判断
  const mixed = clone(base);
  mixed.vias.nonGnd = 6;
  mixed.bends.total = 35;
  const rMixed = compareRouting(base, mixed);
  assert.equal(rMixed.verdict, 'mixed');
  assert.equal(rMixed.decidedByTier, 4);
});

// ---------------------------------------------------------------- 3. 位置与元素写法

test('04d1-3：位置写法（格子/板边/矩形/焊盘/走线/过孔），@C3 与器件 C3 不混淆，含 # / 网络正常，不存在报输入错误', () => {
  const { design, geometry } = makeSmallBoard({
    tracks: [
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[165, 300], [300, 300], [565, 300]] }
    ],
    vias: [
      { net: 'P3.6/WR#', at: [300, 300], diameter: 24, drill: 12 }
    ]
  });
  const ctx = buildContext({ design, geometry });

  // 格子 @C3 与器件 C3 不混淆
  const gCell = parseRegion('@C3', design.board);
  assert.deepEqual(gCell.rect, { x1: 500, y1: 500, x2: 750, y2: 750 });
  assert.throws(() => parseRegion('C3', design.board), /缺少前缀 @/);
  const pad = parsePadRef('C3.1', ctx);
  assert.equal(pad.ref, 'C3');
  assert.equal(pad.num, '1');
  assert.throws(() => parsePadRef('@C3', ctx), /格子区域/);

  // 范围、板边、矩形
  const gRange = parseRegion('@A1:B2', design.board);
  assert.deepEqual(gRange.rect, { x1: 0, y1: 0, x2: 500, y2: 500 });
  const edge = parseRegion('edge:top/150', design.board);
  assert.deepEqual(edge.rect, { x1: 0, y1: 650, x2: 1000, y2: 800 });
  const rect = parseRegion([100, 100, 300, 250], design.board);
  assert.deepEqual(rect.rect, { x1: 100, y1: 100, x2: 300, y2: 250 });

  // 走线、线段、过孔编号（网络名带 # / . 正常）
  const t1 = parseElementRef('t1', design);
  assert.equal(t1.track.net, 'P3.6/WR#');
  const t1s2 = parseElementRef('t1.2', design);
  assert.deepEqual(t1s2.a, [300, 300]);
  assert.deepEqual(t1s2.b, [565, 300]);
  const v1 = parseElementRef('v1', design);
  assert.equal(v1.via.net, 'P3.6/WR#');
  assert.equal(cellOfPoint([600, 600], design.board), '@C3');

  // 引用不存在 → 输入错误
  assert.throws(() => parseRegion('@Z9', design.board), /超出板子范围/);
  assert.throws(() => parsePadRef('NOPE.1', ctx), /不存在焊盘/);
  assert.throws(() => parseElementRef('t99', design), /不存在/);
  assert.throws(() => parseElementRef('t1.9', design), /不存在/);
  assert.throws(() => parseElementRef('v9', design), /不存在/);
});

// ---------------------------------------------------------------- 4. 手动走线保护

test('04d1-4：手动走线保护（复现 4.1、指纹不匹配、旧文件无指纹、单条改动不锁全部、挡路报告、--release、tidy 后保护）', () => {
  // (a) 复现 4.1 缺陷：全工具布线（记录从 0 开始）→ 客户端读回把某网换成手画线 → 重新 wish route 不删手画线
  const { design, geometry } = makeSmallBoard();
  const r0 = routeDesign(design, geometry, { stripTracks: true, stitch: false });
  assert.equal(r0.ok, true);
  assert.equal(r0.design.meta.wishboard.routing.auto.tracks.from, 0);

  // 构造 readback：把 P3.6/WR# 换成作者绕上方的新路线，其余网络沿用工具走线
  const lines = [];
  for (const t of r0.design.pcb.tracks) {
    if (t.net === 'P3.6/WR#') continue;
    for (let i = 1; i < t.points.length; i += 1) {
      lines.push({ net: t.net, layer: t.layer, width: t.width, from: t.points[i - 1], to: t.points[i] });
    }
  }
  const authorPts = [[165, 300], [165, 220], [565, 220], [565, 300]];
  for (let i = 1; i < authorPts.length; i += 1) {
    lines.push({ net: 'P3.6/WR#', layer: 1, width: 10, from: authorPts[i - 1], to: authorPts[i] });
  }
  const rb = applyReadback(r0.design, { lines, arcs: [], vias: r0.design.pcb.vias });
  const provRb = resolveProvenance(rb.design);
  const authorIdx = rb.design.pcb.tracks.findIndex((t) => t.net === 'P3.6/WR#');
  assert.equal(provRb.tracks[authorIdx], 'author');
  const authorTrackBefore = JSON.stringify(rb.design.pcb.tracks[authorIdx]);

  // 重新运行 wish route：作者手画的 P3.6/WR# 逐字节保留
  const r1 = routeDesign(rb.design, geometry, { stitch: false });
  assert.equal(r1.ok, true);
  assert.ok(r1.design.pcb.tracks.some((t) => JSON.stringify(t) === authorTrackBefore), '作者手画线应逐字节保留');

  // (b) 只改动一条工具走线后重新布线：被改的那条按 author 保护，其余工具走线仍可重布
  const tampered = clone(r0.design);
  const sigIdx = tampered.pcb.tracks.findIndex((t) => t.net === 'SIG_A');
  assert.ok(sigIdx >= 0);
  tampered.pcb.tracks[sigIdx].points[0][1] += 1; // 轻微改动使其指纹不匹配
  const provTamp = resolveProvenance(tampered);
  assert.equal(provTamp.tracks[sigIdx], 'author');
  assert.ok(provTamp.tracks.some((s, i) => i !== sigIdx && s === 'tool'), '其余工具走线仍保持 tool');
  assert.ok(provTamp.warnings.length > 0);

  // (c) 旧文件没有 provenance 指纹（只有旧版 auto 范围）：重新布线不误删
  const legacy = clone(r0.design);
  delete legacy.meta.wishboard.routing.provenance;
  const provLeg = resolveProvenance(legacy);
  assert.equal(provLeg.legacy, true);
  assert.ok(provLeg.tracks.every((s) => s === 'author'));
  const rLeg = routeDesign(legacy, geometry, { stitch: false });
  assert.equal(rLeg.design.pcb.tracks.length >= legacy.pcb.tracks.length, true);

  // (d) --release 只放开指定网络，其他网络的手动走线保持不动
  const rRel = routeDesign(rb.design, geometry, { release: ['P3.6/WR#'], stitch: false });
  assert.equal(rRel.ok, true);
  assert.ok(rRel.report.releasedManual.some((m) => m.net === 'P3.6/WR#'));

  // (e) 手动走线挡路时，失败报告指出是哪一条手动走线
  const wallBoard = makeSmallBoard({
    tracks: [
      { net: 'SIG_B', layer: 1, width: 40, points: [[380, 10], [380, 790]] },
      { net: 'SIG_B', layer: 2, width: 40, points: [[380, 10], [380, 790]] }
    ]
  });
  writeProvenance(wallBoard.design, ['author', 'author'], []);
  const rBlocked = routeDesign(wallBoard.design, wallBoard.geometry, { nets: ['P3.6/WR#'], stitch: false, fanout: false });
  assert.equal(rBlocked.ok, false);
  const blockText = rBlocked.report.failures[0].blockages.map((b) => b.text).join(' ');
  assert.match(blockText, /手动走线 t[12]（SIG_B，author）/);

  // (f) tidy 之后手动走线仍然受保护
  const tidyRes = tidyDesign(rb.design, geometry);
  assert.ok(tidyRes.design.pcb.tracks.some((t) => JSON.stringify(t) === authorTrackBefore), 'tidy 后作者走线逐字节保留');
  const provAfterTidy = resolveProvenance(tidyRes.design);
  const idxAfter = tidyRes.design.pcb.tracks.findIndex((t) => JSON.stringify(t) === authorTrackBefore);
  assert.equal(provAfterTidy.tracks[idxAfter], 'author');
});

// ---------------------------------------------------------------- 5. 按线段修改（route edit）

test('04d1-5：wish route edit（rip 三种方式、draw、route、原子回滚、指纹校验、author 保护、流水线目录拒绝）', () => {
  const { design, geometry } = makeSmallBoard();
  const r0 = routeDesign(design, geometry, { stripTracks: true, stitch: false });
  assert.equal(r0.ok, true);
  const d0 = r0.design;
  const h0 = routesHash(d0);

  // 找一条 P3.6/WR# 走线索引
  const p3Idx = d0.pcb.tracks.findIndex((t) => t.net === 'P3.6/WR#');
  const untouchedIdx = d0.pcb.tracks.findIndex((t) => t.net === 'SIG_B');
  const untouchedBefore = JSON.stringify(d0.pcb.tracks[untouchedIdx]);

  // (a) rip（编号）+ draw（model 手画）
  const edit1 = {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: `t${p3Idx + 1}`, reason: '拆掉原 P3.6/WR# 工具走线' },
      { op: 'draw', net: 'P3.6/WR#', layer: 1, width: 10, points: ['R1.1', [165, 220], [565, 220], 'R2.1'], reason: '模型手画绕下方路径' }
    ]
  };
  const res1 = editRoutes(d0, geometry, edit1);
  assert.equal(res1.ok, true, JSON.stringify(res1.report.failures));
  // 没点名的走线逐字节不变
  assert.ok(res1.design.pcb.tracks.some((t) => JSON.stringify(t) === untouchedBefore));
  // 新画的线来源为 model
  const prov1 = resolveProvenance(res1.design);
  const modelIdx = res1.design.pcb.tracks.findIndex((t) => t.net === 'P3.6/WR#');
  assert.equal(prov1.tracks[modelIdx], 'model');

  // (b) 模型可以直接删自己画的（model）线 + 用 route（tool）重画
  const edit2 = {
    version: 1,
    routesHash: routesHash(res1.design),
    edits: [
      { op: 'rip', net: 'P3.6/WR#', between: ['R1.1', 'R2.1'], reason: '按两焊盘之间删掉 model 线' },
      { op: 'route', net: 'P3.6/WR#', from: 'R1.1', to: 'R2.1', layers: [1], maxVias: 0, reason: '用 A* 单层重布' }
    ]
  };
  const res2 = editRoutes(res1.design, geometry, edit2);
  assert.equal(res2.ok, true, JSON.stringify(res2.report.failures));
  const prov2 = resolveProvenance(res2.design);
  const routedIdx = res2.design.pcb.tracks.findIndex((t) => t.net === 'P3.6/WR#');
  assert.equal(prov2.tracks[routedIdx], 'tool');

  // (c) rip 按 region 只删区域内部分
  const editReg = {
    version: 1,
    routesHash: routesHash(res1.design),
    edits: [
      { op: 'rip', net: 'P3.6/WR#', region: [250, 200, 450, 250], reason: '只删中间矩形内的部分' }
    ]
  };
  const resReg = editRoutes(res1.design, geometry, editReg);
  assert.equal(resReg.ok, true);
  assert.ok(resReg.report.deadEnds.length >= 2, '删掉中间段后留下的断头应列出');

  // (d) 有一条不合法（短路/撞到他网焊盘）→ 整组不执行，报告指出撞到什么和差多少 mil
  const editBad = {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: `t${p3Idx + 1}`, reason: '先删原线' },
      { op: 'draw', net: 'P3.6/WR#', layer: 1, width: 10, points: [[165, 300], [235, 300], [565, 300]], reason: '故意穿过 R1.2(SIG_A) 焊盘' }
    ]
  };
  const resBad = editRoutes(d0, geometry, editBad);
  assert.equal(resBad.ok, false);
  assert.equal(resBad.design, null);
  const errText = resBad.report.failures[0].errors.map((e) => e.text).join(' ');
  assert.match(errText, /SIG_A/);
  assert.match(errText, /差 \d/);

  // (e) 布线指纹对不上 → InputError
  assert.throws(() => editRoutes(d0, geometry, { ...edit1, routesHash: '0000000000000000' }), /布线指纹不匹配/);

  // (f) 没有 --release 时删不了 author 的线；加 --release 后可删
  const dAuthor = clone(d0);
  const pArr = dAuthor.pcb.tracks.map(() => 'author');
  const vArr = dAuthor.pcb.vias.map(() => 'author');
  writeProvenance(dAuthor, pArr, vArr);
  const editAuth = {
    version: 1,
    routesHash: routesHash(dAuthor),
    edits: [{ op: 'rip', target: `t${p3Idx + 1}`, reason: '尝试删作者线' }]
  };
  const resDenied = editRoutes(dAuthor, geometry, editAuth);
  assert.equal(resDenied.ok, false);
  assert.match(resDenied.report.failures[0].errors[0].text, /--release/);
  const resAllowed = editRoutes(dAuthor, geometry, editAuth, { release: ['P3.6/WR#'] });
  assert.equal(resAllowed.ok, true);

  // (g) 在流水线工作目录里运行被拒绝
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-pipe-guard-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'state.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'wish.txt'), 'test');
    const dp = path.join(tmpDir, 'design.json');
    fs.writeFileSync(dp, JSON.stringify(d0));
    assert.throws(() => editRoutes(d0, geometry, edit1, { designPath: dp }), /流水线工作目录/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 6. 最差位置清单（hotspots）

test('04d1-6：hotspots 检出各类问题、按优先级排序、标注 author 警告', () => {
  const { design, geometry } = makeSmallBoard({
    extraParts: [
      { id: 'Y1', ic: 'HC-49S', kind: 'crystal', pins: { 1: 'XTAL1', 2: 'XTAL2' }, _place: [400, 650, 0] }
    ],
    extraFps: [{
      ref: 'Y1',
      bbox: { x1: -60, y1: -30, x2: 60, y2: 30 },
      pads: [
        { num: '1', at: [-40, 0], width: 30, height: 30, layer: 1 },
        { num: '2', at: [40, 0], width: 30, height: 30, layer: 1 }
      ]
    }],
    tracks: [
      // t1 (author): 穿过晶振 Y1 下方 + 长斜线 (> 50 mil) + 死头
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[300, 650], [500, 650], [600, 750]] },
      // t2 (tool): 短跳线底层 60 mil
      { net: 'SIG_B', layer: 2, width: 10, points: [[600, 360], [600, 420]] },
      // t3 (tool): 绕远 (> 1.3x, manhattan >= 150)
      { net: 'SIG_A', layer: 1, width: 10, points: [[235, 300], [50, 300], [50, 500], [165, 500]] }
    ],
    vias: [
      { net: 'SIG_B', at: [600, 360], diameter: 24, drill: 12 },
      { net: 'SIG_B', at: [600, 420], diameter: 24, drill: 12 }
    ]
  });
  writeProvenance(design, ['author', 'tool', 'tool'], ['tool', 'tool']);
  const res = findHotspots(design, geometry, { top: 20 });
  assert.ok(res.hotspots.length >= 4);
  const kinds = new Set(res.hotspots.flatMap((h) => h.problems.map((p) => p.kind)));
  assert.ok(kinds.has('unconnected'), '应检出未布通');
  assert.ok(kinds.has('sensitive_zone'), '应检出晶振下方异网线');
  assert.ok(kinds.has('short_jumper'), '应检出短跳线');
  assert.ok(kinds.has('detour'), '应检出绕远');
  assert.ok(kinds.has('diagonal_exception'), '应检出超限斜线');
  assert.ok(kinds.has('dead_end'), '应检出死头');

  // 排序检查：tier 非降序
  for (let i = 1; i < res.hotspots.length; i += 1) {
    assert.ok(res.hotspots[i].tier >= res.hotspots[i - 1].tier);
  }
  // author 走线 t1 应带警告
  const t1Hot = res.hotspots.find((h) => h.elements.some((e) => e.id === 't1'));
  assert.ok(t1Hot);
  assert.match(t1Hot.authorWarning, /作者画的/);
});

// ---------------------------------------------------------------- 7. 确定性与预览/CLI

test('04d1-7：确定性（两次运行逐字节相同）与预览 SVG / 区域清单 / route compare CLI', async () => {
  const { design, geometry } = makeSmallBoard();
  const a = routeDesign(design, geometry, { stripTracks: true, stitch: false });
  const b = routeDesign(design, geometry, { stripTracks: true, stitch: false });
  assert.equal(JSON.stringify(a.design), JSON.stringify(b.design));

  const svg1 = renderRouteSvg({ design: a.design, geometry, congestion: true });
  const svg2 = renderRouteSvg({ design: b.design, geometry, congestion: true });
  assert.equal(svg1.svg, svg2.svg);

  const zoomSvg = renderRouteSvg({ design: a.design, geometry, zoom: '@A2:C3' });
  assert.match(zoomSvg.svg, /t1/);
  const inv = regionInventory(a.design, geometry, '@A2:C3');
  assert.ok(inv.pads.length > 0);
  assert.ok(inv.tracks.length > 0);

  // CLI compare / hotspots / preview 测试（不依赖浏览器）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cmp-cli-'));
  try {
    const fa = path.join(tmpDir, 'a.json');
    const fb = path.join(tmpDir, 'b.json');
    const fg = path.join(tmpDir, 'geometry.json');
    fs.writeFileSync(fa, JSON.stringify(a.design));
    fs.writeFileSync(fb, JSON.stringify(b.design));
    fs.writeFileSync(fg, JSON.stringify(geometry));
    let out = '';
    const code = await main(['route', 'compare', fa, fb, '--geometry', fg, '--json'], { stdout: (s) => { out += s; }, stderr: () => {} });
    assert.equal(code, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.verdict, 'same');

    // 1.4: routesHash 出现在 route 报告、hotspots、preview、区域清单中
    const expectedHash = routesHash(a.design);
    assert.equal(a.report.routesHash, expectedHash);
    assert.equal(inv.routesHash, expectedHash);
    let hotOut = '';
    assert.equal(await main(['route', 'hotspots', '--design', fa, '--geometry', fg], { stdout: (s) => { hotOut += s; }, stderr: () => {} }), 0);
    assert.ok(hotOut.includes(expectedHash), 'hotspots 文字输出应包含 routesHash');
    let pvOut = '';
    const pvPrefix = path.join(tmpDir, 'pv');
    assert.equal(await main(['route', 'preview', '--design', fa, '--geometry', fg, '--out', pvPrefix, '--zoom', '@A2:C3', '--no-png'], { stdout: (s) => { pvOut += s; }, stderr: () => {} }), 0);
    assert.ok(pvOut.includes(expectedHash), 'preview 文字输出应包含 routesHash');
    assert.ok(fs.readFileSync(`${pvPrefix}-inventory.txt`, 'utf8').includes(expectedHash), '区域清单应包含 routesHash');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 8. 审核意见 1.1～1.3：原文件编号稳定、多段删、空删拒绝、弯线最近点端点

test('04d1-8：1.1 原文件编号不错位、拒绝已删/异网端点', () => {
  const { design, geometry } = makeSmallBoard({
    tracks: [
      { net: 'SIG_A', layer: 1, width: 10, points: [[235, 300], [235, 400]] },
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[165, 300], [165, 220]] }
    ],
    vias: [
      // v1: SIG_A (将被删)
      { net: 'SIG_A', at: [235, 400], diameter: 24, drill: 12 },
      // v2: P3.6/WR# (保留，删掉 v1 后编号仍应是 v2)
      { net: 'P3.6/WR#', at: [165, 220], diameter: 24, drill: 12 },
      // v3: SIG_B (异网，不能被 P3.6/WR# 引用)
      { net: 'SIG_B', at: [635, 220], diameter: 24, drill: 12 }
    ]
  });
  writeProvenance(design, ['tool', 'tool'], ['tool', 'tool', 'tool']);
  const h0 = routesHash(design);

  // (a) 先删 v1，再以 v2 为起点画 P3.6/WR# → 必须落在原 v2 (165, 220)，不因 v1 被删而错位到 v3 (635, 220)
  const rOk = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: 'v1', reason: '删掉 SIG_A 过孔 v1' },
      { op: 'draw', net: 'P3.6/WR#', layer: 2, width: 10, points: ['v2', [565, 220]], reason: '从原 v2 继续在底层走线' }
    ]
  });
  assert.equal(rOk.ok, true, JSON.stringify(rOk.report.failures));
  const drawn = rOk.design.pcb.tracks.find((t) => t.net === 'P3.6/WR#' && t.layer === 2);
  assert.ok(drawn);
  assert.deepEqual(drawn.points[0], [165, 220]);

  // (b) 端点引用已经删掉的过孔 v1 → 整组拒绝
  const rDel = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: 'v1', reason: '删掉 v1' },
      { op: 'draw', net: 'SIG_A', layer: 2, width: 10, points: ['v1', [300, 400]], reason: '错误引用已删的 v1' }
    ]
  });
  assert.equal(rDel.ok, false);
  assert.equal(rDel.design, null);
  assert.ok(rDel.report.failures[0].errors.some((e) => e.kind === 'deleted_ref'));

  // (c) 端点引用异网过孔 v3 (SIG_B) → 整组拒绝
  const rWrong = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'draw', net: 'P3.6/WR#', layer: 2, width: 10, points: ['v3', [565, 220]], reason: '错误引用异网过孔 v3' }
    ]
  });
  assert.equal(rWrong.ok, false);
  assert.equal(rWrong.design, null);
  assert.ok(rWrong.report.failures[0].errors.some((e) => e.kind === 'wrong_net_ref'));
});

test('04d1-9：1.2 同一条线删多段、先删一段再删整条、空删拒绝', () => {
  const { design, geometry } = makeSmallBoard({
    tracks: [
      // t1 共 4 段：t1.1 (100,200)-(200,200), t1.2 (200,200)-(300,200), t1.3 (300,200)-(400,200), t1.4 (400,200)-(500,200)
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[100, 200], [200, 200], [300, 200], [400, 200], [500, 200]] }
    ]
  });
  writeProvenance(design, ['tool'], []);
  const h0 = routesHash(design);

  // (a) 同时删 t1.2 和 t1.4 → 两段都删掉，只留 t1.1 和 t1.3
  const rTwo = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', targets: ['t1.2', 't1.4'], reason: '删掉第 2 和第 4 段' }
    ]
  });
  assert.equal(rTwo.ok, true, JSON.stringify(rTwo.report.failures));
  assert.equal(rTwo.design.pcb.tracks.length, 2);
  assert.deepEqual(rTwo.design.pcb.tracks[0].points, [[100, 200], [200, 200]]);
  assert.deepEqual(rTwo.design.pcb.tracks[1].points, [[300, 200], [400, 200]]);

  // (b) 先删 t1.2 再删整条 t1 → 剩下的全部删干净
  const rAll = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: 't1.2', reason: '先删第 2 段' },
      { op: 'rip', target: 't1', reason: '再删整条 t1 剩余部分' }
    ]
  });
  assert.equal(rAll.ok, true, JSON.stringify(rAll.report.failures));
  assert.equal(rAll.design.pcb.tracks.length, 0);

  // (c) 重复删已删的段 → 判为不合法，整组不执行
  const rDup = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', target: 't1.2', reason: '第一次删' },
      { op: 'rip', target: 't1.2', reason: '重复删已删段' }
    ]
  });
  assert.equal(rDup.ok, false);
  assert.ok(rDup.report.failures[0].errors.some((e) => e.kind === 'already_deleted'));

  // (d) 按区域删但区域里没有该网络的线 → 判为不合法
  const rEmptyReg = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'rip', net: 'P3.6/WR#', region: [700, 600, 900, 750], reason: '空区域删除' }
    ]
  });
  assert.equal(rEmptyReg.ok, false);
  assert.ok(rEmptyReg.report.failures[0].errors.some((e) => e.kind === 'nothing_ripped'));
});

test('04d1-10：1.3 有拐弯的走线作端点时取线上最近点', () => {
  const { design, geometry } = makeSmallBoard({
    tracks: [
      // t1: L 形拐弯走线 (100, 100) → (100, 500) → (500, 500)，首尾中点是 (300, 300) 不在线上！
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[100, 100], [100, 500], [500, 500]] },
      // t2: 另一条 P3.6/WR# 走线 (350, 180) → (350, 260)，距 t1 最近点对是 (100, 180..260) 或 (350, 500)→(350, 260) 距离 240
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[350, 180], [350, 260]] }
    ]
  });
  writeProvenance(design, ['tool', 'tool'], []);
  const h0 = routesHash(design);

  // (a) draw 从 t1 接到 (400, 420)：离 t1 最近的点是 (400, 500)（在线上），不是 (300, 300)
  const rDraw = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'draw', net: 'P3.6/WR#', layer: 1, width: 10, points: ['t1', [400, 420]], reason: '从 L 形线 t1 接出分支' }
    ]
  });
  assert.equal(rDraw.ok, true, JSON.stringify(rDraw.report.failures));
  const added = rDraw.design.pcb.tracks[2];
  assert.deepEqual(added.points[0], [400, 500]);
  assert.deepEqual(added.points[1], [400, 420]);

  // (b) 双方都用走线编号 t1 ↔ t2：最近点对是 (350, 500) 和 (350, 260)（距离 240，小于 (100,260)-(350,260) 的 250）
  const rPair = editRoutes(design, geometry, {
    version: 1,
    routesHash: h0,
    edits: [
      { op: 'draw', net: 'P3.6/WR#', layer: 1, width: 10, points: ['t1', 't2'], reason: '用两条走线编号直接连最近点对' }
    ]
  });
  assert.equal(rPair.ok, true, JSON.stringify(rPair.report.failures));
  const pairTrack = rPair.design.pcb.tracks[2];
  assert.deepEqual(pairTrack.points[0], [350, 500]);
  assert.deepEqual(pairTrack.points[1], [350, 260]);
});

// ---------------------------------------------------------------- 9. 审核意见 1.5：分类显示最差位置清单

test('04d1-11：1.5 切断地平面很多、短跳线很少时，默认 hotspots 仍能看到短跳线，且支持 --kind', () => {
  // 构造 6 条在底层各切出一个独立口袋的走线（都会产生 plane_cut）+ 1 处短跳线（short_jumper）
  const cuts = [];
  for (let i = 0; i < 6; i += 1) {
    const x1 = 40 + i * 155;
    const x2 = x1 + 125;
    cuts.push({ net: `CUT_${i + 1}`, layer: 2, width: 12, points: [[x1, 26], [x1, 160], [x2, 160], [x2, 26]] });
  }
  const { design, geometry } = makeSmallBoard({
    tracks: [
      ...cuts,
      // 1 处短跳线（底层 60 mil）
      { net: 'SIG_B', layer: 2, width: 10, points: [[600, 680], [600, 740]] }
    ],
    vias: [
      // 给底层主岛打一个地过孔
      { net: 'GND', at: [500, 400], diameter: 24, drill: 12 },
      // 短跳线一对过孔
      { net: 'SIG_B', at: [600, 680], diameter: 24, drill: 12 },
      { net: 'SIG_B', at: [600, 740], diameter: 24, drill: 12 }
    ]
  });
  // 让已声明的信号网络保持简单，只保留短跳线和切地平面的网络
  design.pcb.tracks.push(
    { net: 'P3.6/WR#', layer: 1, width: 10, points: [[165, 300], [165, 240], [565, 240], [565, 300]] },
    { net: 'SIG_A', layer: 1, width: 10, points: [[235, 300], [235, 420], [165, 420], [165, 500]] },
    { net: 'SIG_B', layer: 1, width: 10, points: [[635, 300], [635, 680], [600, 680]] },
    { net: 'SIG_B', layer: 1, width: 10, points: [[600, 740], [565, 740], [565, 500]] }
  );
  const res = findHotspots(design, geometry);
  assert.ok((res.byKind.plane_cut || 0) >= 5, `应有 ≥ 5 处切断地平面，实际 ${res.byKind.plane_cut}`);
  assert.equal(res.byKind.short_jumper, 1, '应有 1 处短跳线');
  assert.ok(res.hotspots.some((h) => h.kind === 'short_jumper'), '默认分类输出里必须能看到短跳线');
  // 切断地平面在默认输出里最多显示 3 处
  const shownCuts = res.hotspots.filter((h) => h.kind === 'plane_cut');
  assert.equal(shownCuts.length, 3);
  // 筛选 --kind short_jumper，保留全局 rank
  const onlyJumper = findHotspots(design, geometry, { kind: 'short_jumper', top: 5 });
  assert.equal(onlyJumper.hotspots.length, 1);
  assert.ok(onlyJumper.hotspots[0].rank > 3, '全局排名应大于前 3 名');
  const txt = formatHotspots(res);
  assert.match(txt, /分类统计/);
  assert.match(txt, /short_jumper/);
});

// ---------------------------------------------------------------- 10. 审核意见 1.6：compare 全部容差边界测试

test('04d1-12：1.6 compare 每一项容差“刚好在内”与“刚好超出”+ 小台阶与锯齿', () => {
  const mk = (ov = {}) => ({
    connectivity: { routed: 10, total: 10, ratio: '10/10', unconnected: [], unconnectedCount: 0 },
    drc: { errors: 0, warnings: 0, byCode: {} },
    vias: { total: 4, nonGnd: 2, gnd: 2, thermal: 0 },
    shortJumpers: { count: 0, jumpMax: 200 },
    planes: [
      { layer: 1, islands: 4, maxShare: 0.85, liveShare: 0.98, deadCount: 2, deadArea_mil2: 2000, pourableArea_mil2: 100000 },
      { layer: 2, islands: 2, maxShare: 0.95, liveShare: 0.995, deadCount: 1, deadArea_mil2: 500, pourableArea_mil2: 100000 }
    ],
    sensitiveZones: { count: 0, trackCount: 0, viaCount: 0 },
    length: { nonGnd_mil: 1000, total_mil: 1000, bottomNonGnd_mil: 100 },
    detours: { count: 0, maxRatio: 1 },
    bends: { total: 20, smallSteps: 1, zigzags: 2, simplifiable: 0 },
    diagonals: { count: 0, max_mil: 0, overDiagMax: 0, non45: 0, diagMax: 50 },
    deadEnds: { count: 0 },
    tees: { total: 0, covered: 0, uncovered: 0 },
    ...ov
  });
  const base = mk();

  // 1) 底层地平面最大占比 ±1 个百分点；顶层最大占比仅参考不参与判定（04e 第 2.1 节）
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], maxShare: 0.941 }] })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], maxShare: 0.939 }] })).verdict, 'worse');
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], maxShare: 0.40 }, base.planes[1]] })).verdict, 'same');

  // 1b) 顶层接地铜占比 ±1 个百分点
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], liveShare: 0.971 }, base.planes[1]] })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], liveShare: 0.969 }, base.planes[1]] })).verdict, 'worse');

  // 2) 底层岛数 ±1；顶层岛数仅参考不参与判定
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], islands: 3 }] })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], islands: 4 }] })).verdict, 'worse');
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], islands: 25 }, base.planes[1]] })).verdict, 'same');

  // 3) 底层死铜个数 ±1；顶层死铜个数仅参考不参与判定（审核意见第 1 节）
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], deadCount: 2 }] })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], deadCount: 3 }] })).verdict, 'worse');
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], deadCount: 9 }, base.planes[1]] })).verdict, 'same');

  // 4) 底层死铜面积 ±该层可铺面积的 1%（100000 * 1% = 1000 mil²）；顶层死铜面积仅参考不参与判定
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], deadArea_mil2: 1499 }] })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ planes: [base.planes[0], { ...base.planes[1], deadArea_mil2: 1501 }] })).verdict, 'worse');
  assert.equal(compareRouting(base, mk({ planes: [{ ...base.planes[0], deadArea_mil2: 8000 }, base.planes[1]] })).verdict, 'same');

  // 5) 线长 ±1%（1000 * 1% = 10 mil）
  assert.equal(compareRouting(base, mk({ length: { ...base.length, nonGnd_mil: 1009 } })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ length: { ...base.length, nonGnd_mil: 1011 } })).verdict, 'worse');

  // 6) 弯数 ±2%，至少 ±2（20 弯时容差为 2；200 弯时容差为 4）
  assert.equal(compareRouting(base, mk({ bends: { ...base.bends, total: 22 } })).verdict, 'same');
  assert.equal(compareRouting(base, mk({ bends: { ...base.bends, total: 23 } })).verdict, 'worse');
  const bigBends = mk({ bends: { ...base.bends, total: 200 } });
  assert.equal(compareRouting(bigBends, mk({ bends: { ...base.bends, total: 204 } })).verdict, 'same');
  assert.equal(compareRouting(bigBends, mk({ bends: { ...base.bends, total: 205 } })).verdict, 'worse');

  // 7) 小台阶 + 锯齿（无容差）
  assert.equal(compareRouting(base, mk({ bends: { ...base.bends, smallSteps: 2 } })).verdict, 'worse');
  assert.equal(compareRouting(base, mk({ bends: { ...base.bends, zigzags: 1 } })).verdict, 'better');
});

// ---------------------------------------------------------------- 11. 审核意见 1.7：改线后同步泪滴声明

test('04d1-13：1.7 新 T 形接头补工具泪滴声明，旧接头删工具声明、保留作者声明并提示', () => {
  const { design, geometry } = makeSmallBoard({
    tracks: [
      // t1: 横线 (165, 220) → (565, 220)
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[165, 220], [565, 220]] },
      // t2: 已有工具 T 形分支，交于 (300, 220)
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[300, 220], [300, 140]] },
      // t3: 已有作者 T 形分支，交于 (420, 220)
      { net: 'P3.6/WR#', layer: 1, width: 10, points: [[420, 220], [420, 140]] }
    ]
  });
  writeProvenance(design, ['tool', 'tool', 'tool'], []);
  design.meta.layout.teardrops = [
    { net: 'P3.6/WR#', layer: 1, at: [300, 220], note: '泪滴由任务 04 在客户端生成' },
    { net: 'P3.6/WR#', layer: 1, at: [420, 220], note: '作者手动声明' }
  ];
  design.meta.wishboard.routing.auto = {
    tracks: { from: 0, count: 3 },
    vias: { from: 0, count: 0 },
    teardrops: ['P3.6/WR#@1@300,220']
  };

  // (a) 拆掉 t2（工具声明应被删）、拆掉 t3（作者声明应保留并提示）、在 (240, 220) 新画一条分支（新接头应补声明）
  const r = editRoutes(design, geometry, {
    version: 1,
    routesHash: routesHash(design),
    edits: [
      { op: 'rip', targets: ['t2', 't3'], reason: '拆掉两个旧 T 形分支' },
      { op: 'draw', net: 'P3.6/WR#', layer: 1, width: 10, points: [[240, 220], [240, 140]], reason: '在 (240,220) 新建 T 形分支' }
    ]
  });
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  const tds = r.design.meta.layout.teardrops || [];
  // 新接头 (240, 220) 补上
  assert.ok(tds.some((td) => td.at[0] === 240 && td.at[1] === 220), '新 T 形接头应补上泪滴声明');
  // 旧工具接头 (300, 220) 删掉
  assert.ok(!tds.some((td) => td.at[0] === 300 && td.at[1] === 220), '已消失的工具泪滴声明应删除');
  // 旧作者接头 (420, 220) 保留并在报告里提示
  assert.ok(tds.some((td) => td.at[0] === 420 && td.at[1] === 220), '作者泪滴声明应保留');
  assert.equal(r.report.teardrops.added.length, 1);
  assert.equal(r.report.teardrops.removedTool.length, 1);
  assert.equal(r.report.teardrops.staleAuthor.length, 1);
  // routesHashAfter 必须反映更新后的泪滴声明
  assert.equal(r.report.routesHashAfter, routesHash(r.design));
});
