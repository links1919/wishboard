// wish tidy 自动整理测试（任务 03e 第 6 节）：
//   1. 对齐到引脚坐标；
//   2. 等间距（≥ 最大本体 + 20 mil，5 mil 网格）与位号同侧；
//   3. 统一朝向和极性；
//   4. 守住去耦距离约束（WL-PWR-001 ≤ 150 mil）；
//   5. 接受条件不满足时放弃改动并写明原因；
//   6. 确定性（同一输入两次输出逐字节相同）；
//   7. 全部 7 个功能块模板整理后 block check 通过，且 CLI 整板/块模板模式可用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from '../src/geom/index.js';
import { makeBoard, expectStatus } from './helpers.js';
import { buildContext } from '../src/lint/context.js';
import { tidyDesign, tidyBlockTemplate, checkAcceptance, countRoutingVias } from '../src/tidy/index.js';
import { routeDesign } from '../src/route/router.js';
import { polarityDirAt } from '../src/tidy/plan.js';
import { loadLibrary } from '../src/blocks/load.js';
import { checkBlock } from '../src/blocks/check.js';
import { main as cliMain } from '../src/cli/main.js';

const R = (id, x, y, pins = { 1: 'S1', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const C = (id, x, y, pins = { 1: 'VCC', 2: 'GND' }, rot = 0) => ({ id, fp: 'R0603', at: [x, y, rot], pins });
const U = (id, x, y, pins, ic = 'TEST_IC') => ({ id, fp: 'SOIC8', at: [x, y, 0], pins, ic });

// ---------------------------------------------------------------- 1. 对齐到引脚坐标
test('tidy：无源件优先对齐到所连芯片引脚坐标，使走线成为直线', () => {
  // SOIC8 U1 在 (600, 600)，U1.5 (S1) 在 (700, 525)，R1 初始偏离 Y = 537（偏 12 mil）
  const b = makeBoard({
    parts: [
      U('U1', 600, 600, { 1: 'GND', 4: 'GND', 5: 'S1', 8: 'VCC' }),
      R('R1', 820, 537, { 1: 'S1', 2: 'GND' }, 0)
    ],
    blocks: [{ title: 'A', parts: ['U1', 'R1'] }]
  });
  const res = tidyDesign(b.design, b.geometry, { route: false });
  assert.equal(res.ok, true);
  const ctx = buildContext({ design: res.design, geometry: b.geometry });
  const uPin = ctx.parts.get('U1').pads.find((p) => p.num === '5');
  const rPad = ctx.parts.get('R1').pads.find((p) => p.num === '1');
  assert.ok(Math.abs(rPad.y - uPin.y) <= 0.5, `R1.1 Y=${rPad.y} 应对齐 U1.5 Y=${uPin.y}`);
});

// ---------------------------------------------------------------- 2. 等间距、严格对齐与位号同侧
test('tidy：一组 3 颗无源件整理成严格对齐、等间距（≥ 本体 + 20 mil，5 mil 网格），且位号放到同一侧', () => {
  // 3 颗 0603（100 × 50 mil）故意差一点对齐且间距不等、间隙过小
  const b = makeBoard({
    parts: [
      R('R1', 500, 400, { 1: 'N1', 2: 'N2' }, 0),
      R('R2', 508, 462, { 1: 'N2', 2: 'N3' }, 0),
      R('R3', 496, 560, { 1: 'N3', 2: 'GND' }, 0)
    ],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3'] }]
  });
  expectStatus(b, 'WL-PART-005', 'fail');
  const res = tidyDesign(b.design, b.geometry, { route: false });
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.accepted, 1);

  const after = { design: res.design, geometry: b.geometry };
  expectStatus(after, 'WL-PART-005', 'pass');
  expectStatus(after, 'WL-PART-006', 'pass');
  expectStatus(after, 'WL-PART-007', 'pass');

  // 核对 3 颗器件落在同一条线上（同行或同列）、等间距且落 5 mil 网格、本体间隙 ≥ 20 mil
  const ctx = buildContext(after);
  const rawPs = ['R1', 'R2', 'R3'].map((id) => ctx.parts.get(id));
  const sameX = Math.max(...rawPs.map((p) => p.place[0])) - Math.min(...rawPs.map((p) => p.place[0])) <= 0.1;
  const sameY = Math.max(...rawPs.map((p) => p.place[1])) - Math.min(...rawPs.map((p) => p.place[1])) <= 0.1;
  assert.ok(sameX || sameY, '3 颗器件应严格对齐在同一行或同一列');
  const k = sameY ? 0 : 1;
  const ps = [...rawPs].sort((a, c) => a.place[k] - c.place[k]);
  const p1 = ps[1].place[k] - ps[0].place[k];
  const p2 = ps[2].place[k] - ps[1].place[k];
  assert.ok(Math.abs(p1 - p2) <= 0.1, `间距应相等：${p1} vs ${p2}`);
  assert.equal(p1 % 5, 0, `间距应落在 5 mil 网格上：${p1}`);
  assert.ok(G.rectGap(ps[0].bbox, ps[1].bbox) >= 20 - 1e-6);
  assert.ok(G.rectGap(ps[1].bbox, ps[2].bbox) >= 20 - 1e-6);

  // 位号 silk 放到同一侧且坐标不重叠
  const silks = (res.design.meta.layout.silk || []).filter((s) => s.kind === 'designator');
  assert.equal(silks.length, 3);
  assert.equal(new Set(silks.map((s) => s.side)).size, 1, '同一排位号应在同一侧');
  const uniqPts = new Set(silks.map((s) => s.at.join(',')));
  assert.equal(uniqPts.size, 3, '位号坐标不应重叠');
});

// ---------------------------------------------------------------- 3. 统一朝向与极性
test('tidy：块内无极性无源件统一到 0°/90°，同类有极性二极管统一极性朝向', () => {
  const b = makeBoard({
    parts: [
      R('R1', 500, 400, { 1: 'S1', 2: 'S2' }, 180),
      R('R2', 505, 480, { 1: 'S2', 2: 'S3' }, 90),
      R('R3', 500, 560, { 1: 'S3', 2: 'GND' }, 270),
      { id: 'D1', fp: 'R0603', at: [700, 400, 0], pins: { 1: 'A1', 2: 'K1' }, polarity: { 1: 'A', 2: 'K' } },
      { id: 'D2', fp: 'R0603', at: [706, 480, 180], pins: { 1: 'A2', 2: 'K2' }, polarity: { 1: 'A', 2: 'K' } }
    ],
    blocks: [{ title: 'A', parts: ['R1', 'R2', 'R3', 'D1', 'D2'] }]
  });
  expectStatus(b, 'WL-DFM-002', 'fail');
  expectStatus(b, 'WL-DFM-003', 'fail');

  const res = tidyDesign(b.design, b.geometry, { route: false });
  const after = { design: res.design, geometry: b.geometry };
  expectStatus(after, 'WL-DFM-002', 'pass');
  expectStatus(after, 'WL-DFM-003', 'pass');

  const ctx = buildContext(after);
  for (const id of ['R1', 'R2', 'R3']) {
    const a = G.normAngle(ctx.parts.get(id).place[2]);
    assert.ok(a === 0 || a === 90, `${id} 朝向应为 0° 或 90°，实际 ${a}°`);
  }
  const d1Dir = polarityDirAt(ctx.parts.get('D1'), ctx.parts.get('D1').place[2]);
  const d2Dir = polarityDirAt(ctx.parts.get('D2'), ctx.parts.get('D2').place[2]);
  assert.equal(d1Dir, d2Dir, `二极管阴极方向应一致：D1=${d1Dir} vs D2=${d2Dir}`);
});

// ---------------------------------------------------------------- 4. 守住去耦电容距离约束
test('tidy：整理时守住 WL-PWR-001，不把去耦电容拉出芯片电源引脚 150 mil 外', () => {
  // U1.8 (VCC) 在 (700, 675)；C1 作为去耦电容紧贴 U1.8（110 mil），R1、R2 在右侧偏远位置
  const b = makeBoard({
    parts: [
      U('U1', 600, 600, { 8: 'VCC', 4: 'GND', 1: 'S1', 5: 'S2' }),
      C('C1', 810, 675, { 1: 'VCC', 2: 'GND' }, 180),
      R('R1', 960, 665, { 1: 'S1', 2: 'GND' }, 0),
      R('R2', 968, 745, { 1: 'S2', 2: 'GND' }, 0)
    ],
    blocks: [{ title: 'A', parts: ['U1', 'C1', 'R1', 'R2'] }]
  });
  expectStatus(b, 'WL-PWR-001', 'pass');
  const res = tidyDesign(b.design, b.geometry, { route: false });
  const after = { design: res.design, geometry: b.geometry };
  expectStatus(after, 'WL-PWR-001', 'pass');

  // 芯片固定不动
  assert.deepEqual(res.design.pcb.place.U1, b.design.pcb.place.U1);
  // 去耦电容 C1.1 到 U1.8 距离仍 ≤ 150 mil
  const ctx = buildContext(after);
  const u8 = ctx.parts.get('U1').pads.find((p) => p.num === '8');
  const c1 = ctx.parts.get('C1').pads.find((p) => p.num === '1');
  assert.ok(G.dist(u8.at, c1.at) <= 150 + 1e-6, `C1.1 到 U1.8 距离 ${G.dist(u8.at, c1.at)} > 150 mil`);
});

// ---------------------------------------------------------------- 5. 接受条件不满足时放弃改动并写明原因
test('tidy：接受条件不满足时放弃该组改动，保留原摆放并写明原因', () => {
  // 5a. checkAcceptance 对各类退化都拦截并给出明确原因
  const baseEval = {
    drc: { errors: [] },
    conn: { unconnected: [] },
    routingVias: 0,
    lint: {
      metrics: {
        all: { pass: 20, of: 22, ratio: 20 / 22 },
        withoutNew: { pass: 18, of: 20, ratio: 18 / 20 },
        newRules: { 'WL-PART-005': 'pass', 'WL-PART-006': 'na', 'WL-PART-007': 'pass' },
        mustBad: [],
        byId: { 'WL-RTE-008': 'pass', 'WL-PART-005': 'pass' }
      }
    }
  };
  const drcBad = { ...baseEval, drc: { errors: [{ text: '间距不足' }] } };
  assert.equal(checkAcceptance(baseEval, drcBad).ok, false);
  assert.match(checkAcceptance(baseEval, drcBad).reasons.join('；'), /drc-lite/);

  const unconnBad = { ...baseEval, conn: { unconnected: ['VCC'] } };
  assert.equal(checkAcceptance(baseEval, unconnBad).ok, false);
  assert.match(checkAcceptance(baseEval, unconnBad).reasons.join('；'), /未连通/);

  const viaBad = { ...baseEval, routingVias: 2 };
  assert.equal(checkAcceptance(baseEval, viaBad).ok, false);
  assert.match(checkAcceptance(baseEval, viaBad).reasons.join('；'), /换层过孔数增加/);

  const oldRegress = {
    ...baseEval,
    lint: {
      metrics: {
        ...baseEval.lint.metrics,
        withoutNew: { pass: 17, of: 20, ratio: 17 / 20 },
        byId: { 'WL-RTE-008': 'fail', 'WL-PART-005': 'pass' }
      }
    }
  };
  assert.equal(checkAcceptance(baseEval, oldRegress).ok, false);
  assert.match(checkAcceptance(baseEval, oldRegress).reasons.join('；'), /WL-RTE-008/);

  const newRegress = {
    ...baseEval,
    lint: {
      metrics: {
        ...baseEval.lint.metrics,
        newRules: { 'WL-PART-005': 'fail', 'WL-PART-006': 'na', 'WL-PART-007': 'pass' }
      }
    }
  };
  assert.equal(checkAcceptance(baseEval, newRegress).ok, false);
  assert.match(checkAcceptance(baseEval, newRegress).reasons.join('；'), /WL-PART-005/);

  // 5b. 端到端：重布回调返回失败时，整组回滚、原坐标不变、报告写明原因
  const b = makeBoard({
    parts: [R('R1', 500, 400), R('R2', 508, 480)],
    blocks: [{ title: 'A', parts: ['R1', 'R2'] }]
  });
  const res = tidyDesign(b.design, b.geometry, {
    routeFn: (_oldD, newD) => ({ ok: false, design: newD, routed: true, report: { meta: { failed: ['VCC'] } } })
  });
  assert.equal(res.report.summary.accepted, 0);
  assert.equal(res.report.summary.rejected, 1);
  assert.deepEqual(res.design.pcb.place, b.design.pcb.place);
  assert.match(res.report.groups[0].reason, /重布未通.*VCC/);
});

// ---------------------------------------------------------------- 6. 确定性
test('tidy：确定性——同一输入运行两次，输出 design 与 report 逐字节相同', () => {
  const b = makeBoard({
    parts: [
      U('U1', 500, 500, { 5: 'S1', 6: 'S2', 7: 'S3', 8: 'VCC', 4: 'GND' }),
      R('R1', 700, 480, { 1: 'S1', 2: 'S2' }, 180),
      R('R2', 706, 540, { 1: 'S2', 2: 'S3' }, 90),
      R('R3', 698, 630, { 1: 'S3', 2: 'GND' }, 270)
    ],
    blocks: [{ title: 'A', parts: ['U1', 'R1', 'R2', 'R3'] }]
  });
  const r1 = tidyDesign(b.design, b.geometry, { route: false });
  const r2 = tidyDesign(b.design, b.geometry, { route: false });
  assert.equal(JSON.stringify(r1.design), JSON.stringify(r2.design));
  assert.equal(JSON.stringify(r1.report), JSON.stringify(r2.report));

  // 功能块模板模式同样确定性
  const t1 = tidyBlockTemplate('astable-555-cmos', { write: false });
  const t2 = tidyBlockTemplate('astable-555-cmos', { write: false });
  assert.equal(JSON.stringify(t1.block), JSON.stringify(t2.block));
  assert.equal(JSON.stringify(t1.report), JSON.stringify(t2.report));
});

// ---------------------------------------------------------------- 7. 7 个功能块模板整理后 block check 全通过 & CLI 检查
test('功能块模板：全部 7 个块通过 block check，且 WL-PART-005～007 无不通过', () => {
  const lib = loadLibrary();
  assert.equal(lib.blocks.size, 7);
  for (const id of lib.blocks.keys()) {
    const chk = checkBlock({ library: lib, id, official: false });
    assert.equal(chk.ok, true, `${id}: ${chk.why.join('；')}`);
    assert.equal(chk.drc.errors.length, 0, `${id} drc-lite`);
    assert.deepEqual(chk.connectivity.unconnected, [], `${id} connectivity`);
    for (const rid of ['WL-PART-005', 'WL-PART-006', 'WL-PART-007']) {
      const r = chk.lint.results.find((x) => x.id === rid);
      assert.notEqual(r.status, 'fail', `${id} ${rid} 不应不通过：${r.evidence.join('；')}`);
    }
  }
});

test('wish tidy CLI：整板模式写入 --out 且不改动输入，--out 与输入同路径报退出码 2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-tidy-cli-'));
  try {
    const b = makeBoard({
      parts: [R('R1', 500, 400), R('R2', 508, 480), R('R3', 500, 560)],
      blocks: [{ title: 'BLK', parts: ['R1', 'R2', 'R3'] }]
    });
    const dFile = path.join(dir, 'design.json');
    const gFile = path.join(dir, 'geometry.json');
    const oFile = path.join(dir, 'tidy.json');
    fs.writeFileSync(dFile, JSON.stringify(b.design, null, 2));
    fs.writeFileSync(gFile, JSON.stringify(b.geometry, null, 2));
    const origBytes = fs.readFileSync(dFile, 'utf8');

    const out = [];
    const err = [];
    const io = { stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
    const code = await cliMain(['tidy', '--design', dFile, '--geometry', gFile, '--out', oFile, '--no-route', '--json'], io);
    assert.equal(code, 0, err.join('\n'));
    assert.equal(fs.readFileSync(dFile, 'utf8'), origBytes, '不得修改输入 design.json');
    assert.ok(fs.existsSync(oFile), '应写入 --out');
    const rep = JSON.parse(out.join('\n'));
    assert.equal(rep.schema, 'wishboard-tidy-report/1');
    assert.equal(rep.after.lint.newRules['WL-PART-005'], 'pass');
    assert.equal(rep.after.lint.newRules['WL-PART-006'], 'pass');

    // --out 与 --design 相同路径应返回 2
    const badCode = await cliMain(['tidy', '--design', dFile, '--geometry', gFile, '--out', dFile], io);
    assert.equal(badCode, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 8. 交叉消除（调换顺序 & 旋转 180°）与换层过孔回滚（审核意见第 2 节第 3 条）
test('tidy：直接对齐会交叉、调换顺序后不交叉时，自动调换顺序并 0 换层过孔布通', () => {
  // U1 与 U2 之间被 G1（下）和 G2（上）两条顶层走线夹出通道：
  // 下侧通路为 S1→O1（Y=475），上侧通路为 S2→O2（Y=525）；
  // 初始把接下侧通路的 R1 摆在上方 Y=535、接上侧通路的 R2 摆在下方 Y=465（且 X 差 8 mil 触发 WL-PART-005）。
  // 直接对齐不换顺序必然交叉换层（4 个换层过孔）；调换 R1、R2 上下顺序后单层直连无交叉、0 换层过孔。
  const b = makeBoard({
    width: 1400,
    height: 1000,
    parts: [
      U('U1', 350, 500, { 4: 'GND', 5: 'G1', 6: 'S1', 7: 'S2', 8: 'G2' }),
      U('U2', 1050, 500, { 1: 'G2', 2: 'O2', 3: 'O1', 4: 'G1', 5: 'GND' }),
      R('R1', 700, 535, { 1: 'S1', 2: 'O1' }, 0),
      R('R2', 708, 465, { 1: 'S2', 2: 'O2' }, 0)
    ],
    tracks: [
      { net: 'G1', layer: 1, width: 10, points: [[450, 425], [950, 425]] },
      { net: 'G2', layer: 1, width: 10, points: [[450, 575], [950, 575]] }
    ],
    blocks: [{ title: 'A', parts: ['U1', 'U2', 'R1', 'R2'] }],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1400, 1000] }] } }
  });
  const initRouted = routeDesign(b.design, b.geometry, { stripTracks: false, stitch: true, context: 'standalone' });
  assert.equal(initRouted.ok, true);
  assert.ok(countRoutingVias(initRouted.design, b.geometry) > 0, '初始反序摆放应需要换层过孔');

  const res = tidyDesign(initRouted.design, b.geometry, {});
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.accepted, 1);
  assert.equal(countRoutingVias(res.design, b.geometry), 0, '调换顺序后应 0 换层过孔布通');
  // 确认 R2（接上方 S2/O2）已调到 R1（接下方 S1/O1）上方，且严格对齐同一列
  const pR1 = res.design.pcb.place.R1;
  const pR2 = res.design.pcb.place.R2;
  assert.ok(Math.abs(pR1[0] - pR2[0]) <= 0.5, `R1/R2 应对齐同列：${pR1[0]} vs ${pR2[0]}`);
  assert.ok(pR2[1] > pR1[1], `应调换顺序使 R2(Y=${pR2[1]}) 在 R1(Y=${pR1[1]}) 上方`);
  expectStatus({ design: res.design, geometry: b.geometry }, 'WL-PART-005', 'pass');
  expectStatus({ design: res.design, geometry: b.geometry }, 'WL-DFM-002', 'pass');
});

test('tidy：有极性器件直接对齐会交叉时，整组旋转 180° 消除交叉且保持极性一致', () => {
  // U1 在左侧提供 A1(Y=475)、A2(Y=525)，U2 在右侧接收 K1(Y=475)、K2(Y=525)，上下由 G1/G2 夹出通道；
  // 两颗有极性二极管 D1、D2 初始均朝 180°（阳极 1 脚朝右、阴极 2 脚朝左，正好全反）且 X 差 8 mil。
  // 不转 180° 直接对齐会导致 A1/K1、A2/K2 各自交叉换层；整组一起旋转 180°（到 0°）后直连 0 换层过孔且阴极方向一致。
  const b = makeBoard({
    width: 1400,
    height: 1000,
    parts: [
      U('U1', 350, 500, { 4: 'GND', 5: 'G1', 6: 'A1', 7: 'A2', 8: 'G2' }),
      U('U2', 1050, 500, { 1: 'G2', 2: 'K2', 3: 'K1', 4: 'G1', 5: 'GND' }),
      { id: 'D1', fp: 'R0603', at: [700, 465, 180], pins: { 1: 'A1', 2: 'K1' }, polarity: { 1: 'A', 2: 'K' } },
      { id: 'D2', fp: 'R0603', at: [708, 535, 180], pins: { 1: 'A2', 2: 'K2' }, polarity: { 1: 'A', 2: 'K' } }
    ],
    tracks: [
      { net: 'G1', layer: 1, width: 10, points: [[450, 425], [950, 425]] },
      { net: 'G2', layer: 1, width: 10, points: [[450, 575], [950, 575]] }
    ],
    blocks: [{ title: 'A', parts: ['U1', 'U2', 'D1', 'D2'] }],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1400, 1000] }] } }
  });
  const initRouted = routeDesign(b.design, b.geometry, { stripTracks: false, stitch: true, context: 'standalone' });
  assert.equal(initRouted.ok, true);
  assert.ok(countRoutingVias(initRouted.design, b.geometry) > 0, '初始反装 180° 应需要换层过孔');

  const res = tidyDesign(initRouted.design, b.geometry, {});
  assert.equal(res.ok, true);
  assert.equal(res.report.summary.accepted, 1);
  assert.equal(countRoutingVias(res.design, b.geometry), 0, '整组转 180° 后应 0 换层过孔布通');
  const ctx = buildContext({ design: res.design, geometry: b.geometry });
  const d1 = ctx.parts.get('D1');
  const d2 = ctx.parts.get('D2');
  assert.equal(d1.place[2], 0, 'D1 应整组旋转 180° 至 0°');
  assert.equal(d2.place[2], 0, 'D2 应整组旋转 180° 至 0°');
  assert.equal(polarityDirAt(d1, d1.place[2]), polarityDirAt(d2, d2.place[2]), '极性方向必须保持一致');
  expectStatus({ design: res.design, geometry: b.geometry }, 'WL-PART-005', 'pass');
  expectStatus({ design: res.design, geometry: b.geometry }, 'WL-DFM-003', 'pass');
});

test('tidy：怎么对齐都会新增换层过孔时，放弃该组改动、保留原摆放并写明原因', () => {
  // 构造两颗微错位（dx = 14 mil，触发 WL-PART-005）的串联电阻 R1(600, 465)、R2(614, 535)：
  // 原始错位时，左侧 20 mil 干线 SIG_L 刚好能从 R2 左侧与顶层走线禁布区之间单层穿过，右侧 SIG_R 刚好从 R1 右侧穿过（0 换层过孔）；
  // 在限定块框内把 R1、R2 对齐到任意同一列 X（无论调换顺序还是转 180°），左右至少一侧通道变窄迫使干线换到底层新增过孔。
  // tidy 必须拒绝该组改动、保留原始摆放、保持 0 换层过孔，并在原因里写明“换层过孔数增加”。
  const b = makeBoard({
    width: 1400,
    height: 1000,
    rules: { trackWidth: 16, clearance: 10, viaDiameter: 24, viaDrill: 12, edgeClearance: 12 },
    nets: { SIG_L: { width: 20 }, SIG_R: { width: 20 }, MID: { width: 16 } },
    parts: [
      { id: 'TP_VL', fp: 'TP', at: [545, 320, 0], pins: { 1: 'SIG_L' } },
      { id: 'TP_VT', fp: 'TP', at: [545, 680, 0], pins: { 1: 'SIG_L' } },
      { id: 'TP_RB', fp: 'TP', at: [670, 320, 0], pins: { 1: 'SIG_R' } },
      { id: 'TP_RT', fp: 'TP', at: [670, 680, 0], pins: { 1: 'SIG_R' } },
      R('R1', 600, 465, { 1: 'SIG_L', 2: 'MID' }, 0),
      R('R2', 614, 535, { 1: 'MID', 2: 'SIG_R' }, 0)
    ],
    blocks: [{ title: 'A', parts: ['TP_VL', 'TP_VT', 'TP_RB', 'TP_RT', 'R1', 'R2'] }],
    meta: {
      layout: {
        pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 1400, 1000] }],
        keepouts: [
          { id: 'K_L_T', kind: 'generic', rect: [0, 380, 534, 620], layers: [1], prohibit: ['TRACK'] },
          { id: 'K_R_T', kind: 'generic', rect: [681, 380, 1400, 620], layers: [1], prohibit: ['TRACK'] }
        ]
      }
    }
  });
  const initRouted = routeDesign(b.design, b.geometry, { stripTracks: true, stitch: true, context: 'standalone', layers: { SIG_L: [1], SIG_R: [1], MID: [1] } });
  assert.equal(initRouted.ok, true);
  assert.equal(countRoutingVias(initRouted.design, b.geometry), 0, '原始摆放应为 0 换层过孔');

  const res = tidyDesign(initRouted.design, b.geometry, { blockBounds: [535, 380, 679, 620] });
  assert.equal(res.report.summary.accepted, 0);
  assert.equal(res.report.summary.rejected, 1);
  assert.deepEqual(res.design.pcb.place.R1, initRouted.design.pcb.place.R1, '应保留 R1 原始坐标');
  assert.deepEqual(res.design.pcb.place.R2, initRouted.design.pcb.place.R2, '应保留 R2 原始坐标');
  assert.equal(countRoutingVias(res.design, b.geometry), 0, '回滚后仍保持 0 换层过孔');
  assert.match(res.report.groups[0].reason, /换层过孔数增加/, `原因应写明换层过孔增加，实际：${res.report.groups[0].reason}`);
});
