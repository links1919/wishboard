// wish route 接入流水线的测试（任务 03c 第 10 节 9～11）：
//   9. 缝合过孔在 L2 下挪到布线之后（第 6 步没有，第 7 步布线、扇出之后才补）；扇出本身见 route-cli.test.js；
//  10. L2 回放跑到第 8 步（见 case-replay.test.js）；L3 的模型走线被保留；布不通 → 改 floorplan.json → 回到第 5 步；
//  11. 基准 B1、B2 的阈值断言；B3 的基本断言（审核意见 2.4、3.1）。
import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replayCase } from '../src/cases/replay.js';
import { composeWork } from '../src/pipeline/work.js';
import { checkFloorplan } from '../src/floorplan/check.js';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState } from '../src/pipeline/state.js';
import { expandWork } from '../src/pipeline/impl/expand.js';
import { run as routeStep } from '../src/pipeline/impl/route.js';
import { openChanges, change } from '../src/ui/changes.js';
import { current } from '../src/ui/library.js';
import { submitRequest, respond, decide } from '../src/ui/responses.js';
import { queue } from '../src/ui/events.js';
import { reviewShow, reviewDone, reviewStart, reviewTry, loadReviewState } from '../src/route/review.js';
import { stitchVias } from '../src/floorplan/expand.js';
import { setPath } from '../src/route/router.js';
import { runDrcLite } from '../src/drc-lite/check.js';
import { benchB1, benchB2, benchB3, benchT1 } from '../tools/bench-route.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cleanup = [];
after(() => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });

/** 用例 01 的 L2 回放（--keep），整个文件共用一次；需要改动的测试先复制一份。 */
let l2 = null;
async function l2Work() {
  if (!l2) {
    l2 = replayCase('01', { level: 'L2', keep: true }).then((r) => {
      cleanup.push(path.dirname(r.work));
      assert.equal(r.stopped.step, 'build', '回放应跑到第 8 步 build');
      return r.work;
    });
  }
  return l2;
}
async function copyOfL2() {
  const src = await l2Work();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-route-pipe-'));
  cleanup.push(dir);
  const work = path.join(dir, 'work');
  fs.cpSync(src, work, { recursive: true });
  return work;
}

// ---------------------------------------------------------------- 9. 缝合过孔在布线之后
test('L2：第 6 步的展开结果没有缝合过孔；第 7 步之后有，并且排在工具过孔（布线 + GND 扇出）之后', async () => {
  const work = await l2Work();
  const ctx = { work, level: 'L2', state: loadState(work) };
  // 第 6 步（L2 默认不补缝合过孔）
  const ex6 = expandWork(ctx, { write: false });
  assert.equal(ex6.ok, true);
  assert.ok(ex6.notes.includes('缝合过孔留到布线之后再补（第 7 步）'), ex6.notes.join('\n'));
  const d6 = ex6.expanded.design;
  assert.ok(stitchVias(clone(d6), ex6.expanded.geometry) > 0, '第 6 步的结果里有空白格（补缝合过孔会加上），说明确实没补');
  // 第 7 步之后
  const d7 = readJson(path.join(work, 'design.json'));
  const g7 = readJson(path.join(work, 'geometry.json'));
  const a = d7.meta.wishboard.routing.auto;
  assert.equal(a.vias.from, d6.pcb.vias.length, '工具过孔紧接在第 6 步已有的过孔后面');
  assert.deepEqual(d7.pcb.vias.slice(0, a.vias.from), d6.pcb.vias, '工具过孔之前就是第 6 步的过孔：布线时没有缝合过孔');
  const stitched = d7.pcb.vias.slice(a.vias.from + a.vias.count);
  assert.ok(stitched.length > 0, '第 7 步之后补了缝合过孔');
  assert.ok(stitched.every((v) => v.net === 'GND' && v.diameter === 24 && v.drill === 12));
  assert.equal(stitchVias(clone(d7), g7), 0, '缝合过孔已经补齐');
  assert.equal(runDrcLite(d7, g7).errors.length, 0);
});

test('网页编辑流水线：不能移器件，改孔并完成复查后 check 保留手改版', async () => {
  const work = await copyOfL2(), dir = path.join(work, 'review');
  await reviewStart({ work, keep:true, reset:true, level:'L2' });
  const model = openChanges(dir, current(dir), work);
  await assert.rejects(change(dir, model, { type:'move', refs:[model.info.parts[0].ref], delta:[5,0] }), /流水线管理/);
  const count = model.design.pcb.vias.length;
  const { pcb } = await change(dir, model, { type:'delete', targets:['v' + count] });
  await change(dir, pcb, { type:'save' });
  reviewShow({ work, noPng:true });
  await reviewDone({ work, reason:'检查过手动调整的过孔' });
  const check = await runCheck(work, { step:'route' });
  assert.ok(check.ok, JSON.stringify(check.issues));
  assert.deepEqual(readJson(path.join(work, 'design.json')).pcb.vias, pcb.design.pcb.vias);
});

// ---------------------------------------------------------------- 10. L3 保留模型走线 + 要求看图复查；布不通 → 回到第 5 步
test('L3：routes.json 可不写；写了则原样保留模型走线；布完要求 review show + review done 才通过，通过后重跑 design.json 逐字节不变', async () => {
  const work = await copyOfL2();
  const model = { net: 'VBUS', layer: 1, width: 20, from: 'usb.VBUS', to: 'chg.VIN', note: '模型写的' };
  fs.writeFileSync(path.join(work, 'routes.json'), `${JSON.stringify({ version: 1, tracks: [model] }, null, 2)}\n`);
  const ctx = { work, level: 'L3', state: loadState(work) };
  const r1 = routeStep(ctx);
  // 04e 第 5.2 节：L3 布完后要求看图并 review done 才通过（RTE-V01），但设计、走线与 review 目录已写出
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.issues.map((i) => i.code), ['RTE-V01']);
  assert.ok(r1.notes.some((n) => n.includes('保留 routes.json 里模型写的 1 条走线')));
  const routes = readJson(path.join(work, 'routes.json'));
  assert.deepEqual(routes.tracks[0], model, '模型走线原样保留，排在最前');
  assert.ok(routes.tracks.length > 1 && routes.tracks.slice(1).every((t) => t.auto === true));
  const d = readJson(path.join(work, 'design.json'));
  const anchors = d.meta.wishboard.anchors;
  assert.ok(d.pcb.tracks.some((t) => t.net === 'VBUS' && JSON.stringify(t.points) === JSON.stringify([anchors['usb.VBUS'], anchors['chg.VIN']])), 'design.json 里有模型那条走线');
  const routing = d.meta.wishboard.routing;
  assert.equal(routing.nets.find((n) => n.net === 'VBUS').status, 'already', 'VBUS 由模型连通，工具不布');
  assert.deepEqual(routing.nets.filter((n) => n.status === 'routed').map((n) => n.net).sort(), ['TMR_OUT', 'VBAT', 'VSYS']);

  // L3 未看图直接 review done 应拒绝
  await assert.rejects(() => reviewDone({ work, reason: '没看图就结束' }), /先看图/);
  // 看图 + done（改 0 轮也可，须写理由）→ 再次 check 通过且 design.json 逐字节不变
  reviewShow({ work, noPng: true });
  await reviewDone({ work, reason: '检查整板图与热点后确认无需再改' });
  const designBytes = fs.readFileSync(path.join(work, 'design.json'), 'utf8');
  const r2 = routeStep({ work, level: 'L3', state: loadState(work) });
  assert.equal(r2.ok, true, r2.issues.map((i) => `${i.code} ${i.msg}`).join('\n'));
  assert.equal(fs.readFileSync(path.join(work, 'design.json'), 'utf8'), designBytes, '再次 check 时 design.json 必须逐字节不变');

  // L3 不写 routes.json 也能布通并走完（不再报 RTE-F01）
  fs.rmSync(path.join(work, 'routes.json'));
  const r3 = routeStep({ work, level: 'L3', state: loadState(work) });
  assert.equal(r3.ok, false);
  assert.deepEqual(r3.issues.map((i) => i.code), ['RTE-V01']);
  reviewShow({ work, noPng: true });
  await reviewDone({ work, reason: '不写 routes.json 从头自动布线并复查通过' });
  const r4 = routeStep({ work, level: 'L3', state: loadState(work) });
  assert.equal(r4.ok, true, r4.issues.map((i) => `${i.code} ${i.msg}`).join('\n'));
});

// 加强筋（竖筋夹在 led 与 osc 之间、横筋挡在上下两排之间，左侧留出绕行通道）；
// 整理后的 tp4056-charger 走线更紧凑，顶边留出了空间，因此用 T 形两段加强筋保证块间网络都限顶层时 TMR_OUT 真正卡死、绕远测试另加一条纵筋
const RIBS = [
  { rect: [850, 830, 905, 1575], kind: 'mechanical', reason: '外壳加强筋' },
  { rect: [60, 835, 1355, 985], kind: 'mechanical', reason: '外壳横向加强筋' }
];

test('布不通（第 7 步）：报 RTE-R01 和 2～4 个试过的选项，不动 design.json；照选项改 floorplan.json 后 check 回到第 5 步，重新走到第 7 步布通', async () => {
  const work = await copyOfL2();
  const fpFile = path.join(work, 'floorplan.json');
  const fp = readJson(fpFile);
  // 加强筋夹在 led 与 osc 及上下排之间；块间网络都只许走顶层，TMR_OUT 两端被筋和别的网络的走线隔开
  fp.keepouts = RIBS;
  fp.routing = { layers: { TMR_OUT: [1], VBUS: [1], VSYS: [1], VBAT: [1] } };
  fs.writeFileSync(fpFile, `${JSON.stringify(fp, null, 2)}\n`);
  const c5 = await runCheck(work);
  assert.ok(c5.notes.some((n) => n.includes('回到第 5 步')), c5.notes.join('\n'));
  assert.equal(c5.step.id, 'floorplan');
  assert.equal(c5.ok, true);
  const c6 = await runCheck(work);
  assert.equal(c6.step.id, 'expand');
  assert.equal(c6.ok, true);
  const before = ['design.json', 'geometry.json', 'routes.json'].map((f) => fs.readFileSync(path.join(work, f), 'utf8'));
  const c7 = await runCheck(work);
  assert.equal(c7.step.id, 'route');
  assert.equal(c7.ok, false);
  const errs = c7.result.issues.filter((i) => i.level === 'error');
  assert.deepEqual(errs.map((i) => [i.code, i.where]), [['RTE-R01', '网络 TMR_OUT']]);
  const options = errs[0].fix.match(/[A-D]\. /g) || [];
  assert.ok(options.length >= 2 && options.length <= 4, errs[0].fix);
  assert.match(errs[0].fix, /A\. 允许网络 TMR_OUT 走底层（floorplan\.json → routing\.layers\.TMR_OUT 改为 \[1, 2\]）——已试过：这样改能布通/);
  assert.match(errs[0].fix, /把错误原文发给用户/);
  assert.deepEqual(['design.json', 'geometry.json', 'routes.json'].map((f) => fs.readFileSync(path.join(work, f), 'utf8')), before, '布不通时三个文件都不动');
  const rep = readJson(path.join(work, 'reports', 'route.json'));
  assert.deepEqual(rep.failures.map((f) => f.net), ['TMR_OUT']);
  // 照选项 A 改
  setPath(fp, 'routing.layers.TMR_OUT', [1, 2]);
  fs.writeFileSync(fpFile, `${JSON.stringify(fp, null, 2)}\n`);
  const b5 = await runCheck(work);
  assert.ok(b5.notes.some((n) => n.includes('回到第 5 步')), b5.notes.join('\n'));
  assert.equal(b5.step.id, 'floorplan');
  assert.equal((await runCheck(work)).ok, true);
  const b7 = await runCheck(work);
  assert.equal(b7.step.id, 'route');
  assert.equal(b7.ok, true, b7.result.issues.map((i) => `${i.code} ${i.msg}`).join('\n'));
  assert.equal(loadState(work).current, 'build');
  const d = readJson(path.join(work, 'design.json'));
  assert.deepEqual(d.meta.wishboard.routing.failed, []);
});

test('绕远提醒：走线超过曼哈顿距离 3 倍的连接，第 7 步照样通过，check 输出里单独列一条 RTE-W01 警告（不设硬上限）', async () => {
  const work = await copyOfL2();
  const fpFile = path.join(work, 'floorplan.json');
  const fp = readJson(fpFile);
  // SW1 外移后原来的 T 形筋只造成 2.08 倍绕行；在 chg 与 sw 间留出下侧通道。
  fp.keepouts = [...RIBS, { rect: [1280, 110, 1300, 835], kind: 'mechanical', reason: '纵向加强筋' }];
  fp.routing = { layers: { TMR_OUT: [1] } };
  fs.writeFileSync(fpFile, `${JSON.stringify(fp, null, 2)}\n`);
  assert.equal((await runCheck(work)).step.id, 'floorplan');
  assert.equal((await runCheck(work)).ok, true);
  const c7 = await runCheck(work);
  const all = c7.result.issues.map((i) => `${i.code} ${i.msg}`).join('\n');
  assert.equal(c7.step.id, 'route');
  assert.equal(c7.ok, true, all);
  const warns = c7.result.issues.filter((i) => i.code === 'RTE-W01');
  assert.equal(warns.length, 1, all);
  assert.equal(warns[0].level, 'warning');
  assert.equal(warns[0].where, '网络 TMR_OUT');
  const ratio = Number(/的 ([\d.]+) 倍（> 3）/.exec(warns[0].msg)[1]);
  assert.ok(ratio > 3, warns[0].msg);
  assert.match(warns[0].fix, /不算失败/);
  const rep = readJson(path.join(work, 'reports', 'route.json'));
  assert.deepEqual(rep.detours.filter((d) => d.warn).map((d) => d.net), ['TMR_OUT']);
  assert.equal(loadState(work).current, 'build');
});

// SW1 外移后 B1 的 VBAT 从开关上方经过，VSYS 用一对换层孔跨过 VBAT；B2 仍为零。
// ---------------------------------------------------------------- 11. 基准 B1、B2
for (const [name, fn, maxRouteVias, maxNonGndVias, minLint, minLint59] of [['B1', benchB1, 2, 2, 40, 38], ['B2', benchB2, 0, 0, 41, 38]]) {
  test(`基准 ${name}：全部布通、drc-lite 0 错误、没有 must 级 fail 或 unknown、lint 通过率 ≥ 80 %、布线 ≤ 10 s、非地过孔不增、工具走线无超 diagMax 斜线`, async () => {
    const b = await fn();
    assert.deepEqual(b.nets.failed, []);
    assert.equal(b.nets.routed, b.nets.need);
    assert.deepEqual(b.nets.unconnected, []);
    assert.equal(b.drc_errors, 0);
    assert.deepEqual(b.lint.mustFail, []);
    assert.deepEqual(b.lint.mustUnknown, []);
    assert.ok(b.lint.ratio >= 0.8, `lint 通过率 ${b.lint.pass}/${b.lint.of}`);
    assert.ok(b.lint.pass >= minLint && b.lint.of === 43, `规则通过率 ${b.lint.pass}/${b.lint.of}`);
    assert.ok(b.lint.noBeauty.pass >= minLint59 && b.lint.noBeauty.of === 40, `不含 WL-RTE-016/017/018 通过率 ${b.lint.noBeauty.pass}/${b.lint.noBeauty.of}`);
    assert.ok(b.lint.no15.pass >= minLint - 1 && b.lint.no15.of === 42, `不含 WL-RTE-015 通过率 ${b.lint.no15.pass}/${b.lint.no15.of}`);
    assert.ok(b.lint.no14.pass >= minLint - 1 && b.lint.no14.of === 42, `不含 WL-RTE-014 通过率 ${b.lint.no14.pass}/${b.lint.no14.of}`);
    assert.ok(b.lint.noNew.pass >= minLint - 3 && b.lint.noNew.of === 40, `不含 WL-PART-005～007 通过率 ${b.lint.noNew.pass}/${b.lint.noNew.of}`);
    for (const id of ['WL-PART-005', 'WL-PART-006', 'WL-PART-007', 'WL-MECH-008', 'WL-RTE-014', 'WL-RTE-017', 'WL-RTE-018', ...(name === 'B2' ? ['WL-RTE-015', 'WL-RTE-016'] : [])]) {
      assert.equal(b.lint.status[id], 'pass', `${name} ${id}`);
    }
    if (name === 'B1' && b.vias.route === 2) {
      assert.equal(b.lint.status['WL-RTE-015'], 'pass', '04d2 改按进底层固定代价后消除 70 mil 短跳线，WL-RTE-015 通过');
      assert.equal(b.lint.status['WL-RTE-005'], 'pass', 'WL-RTE-005 改为按底层地平面完整性判定后，B1 底层地平面 100 % 完整无死铜，通过');
    }
    assert.ok(b.vias.route <= maxRouteVias, `${name} 自动换层过孔 ${b.vias.route} > ${maxRouteVias}`);
    assert.ok(b.vias.nonGndTotal <= maxNonGndVias, `${name} 整板非地过孔 ${b.vias.nonGndTotal} > ${maxNonGndVias}`);
    assert.ok(b.elapsed_ms <= 10000, `布线耗时 ${b.elapsed_ms} ms`);
    assert.equal(b.corners_90, 0);
    assert.equal(b.diagonals.non45, 0);
    assert.equal(b.diagonals.over_diagMax, b.diagonals.exceptions.length);
    assert.equal(b.diagonals.over_diagMax, 0);
  });
}

// 基准 B3（基线从头重布）：全部布通、drc-lite 0、没有 90° 拐角、无超 diagMax 斜线；
// 导热过孔两边都保留、声明了地铜就补缝合过孔；非地过孔降至 0（优化前 8）、WL-MECH-004 与 WL-RTE-014～017 均通过；布线含优化 ≤ 10 s。
test('基准 B3：全部布通、drc-lite 0、没有 90° 拐角、无超 diagMax 斜线、非地过孔降至 0（优化前 8）、WL-RTE-016/017 通过、耗时 ≤ 10 s', async () => {
  const b = benchB3();
  assert.deepEqual(b.nets.failed, []);
  assert.equal(b.nets.routed, b.nets.need);
  assert.deepEqual(b.nets.unconnected, []);
  assert.equal(b.drc_errors, 0);
  assert.equal(b.corners_90, 0);
  assert.equal(b.diagonals.non45, 0);
  assert.equal(b.diagonals.over_diagMax, b.diagonals.exceptions.length);
  assert.equal(b.diagonals.over_diagMax, 0);
  assert.equal(b.vias.route, 0, `B3 非地过孔应为 0（优化前 8），实际 ${b.vias.route}`);
  assert.equal(b.vias.nonGndTotal, 0, `B3 整板非地过孔应为 0，实际 ${b.vias.nonGndTotal}`);
  assert.ok(b.elapsed_ms <= 10000, `B3 布线耗时 ${b.elapsed_ms} ms`);
  assert.equal(b.lint.status['WL-MECH-004'], 'pass');
  assert.equal(b.lint.status['WL-RTE-014'], 'pass');
  assert.equal(b.lint.status['WL-RTE-015'], 'pass');
  assert.equal(b.lint.status['WL-RTE-016'], 'pass');
  assert.equal(b.lint.status['WL-RTE-017'], 'pass');
  assert.equal(b.tees.missing, 0, 'B3 所有剩余 T 形接头都应声明泪滴');
  assert.ok(b.lint.pass >= 23, `B3 含 WL-RTE-016/017 通过数：${b.lint.pass}/${b.lint.of}`);
  assert.ok(b.lint.noBeauty.pass >= 21, `B3 不含 WL-RTE-016/017/018 通过数：${b.lint.noBeauty.pass}/${b.lint.noBeauty.of}`);
  assert.ok(b.lint.no15.pass >= 22, `B3 不含 WL-RTE-015 通过数：${b.lint.no15.pass}/${b.lint.no15.of}`);
  assert.ok(b.vias.stitch > 0, '声明了地铜，应补缝合过孔');
  assert.match(b.note, /导热过孔两边都保留（工具 4 个、基线 4 个）/);
  for (const id of ['WL-RTE-009', 'WL-THM-001']) assert.ok(!b.diff.some((d) => d.id === id && d.auto !== 'pass'), `${id}：${JSON.stringify(b.diff)}`);
  assert.ok(b.cmp.length_all_mil > b.cmp.length_mil, '对比一栏的线长不含地网络，全部线长写在脚注里');
});

// ---------------------------------------------------------------- 12. 回归测试（任务 03f 第 6 节 + 人工反馈：VBAT 与 U2–R7 间 DW_OD 均全程顶层不换层）
test('回归 T1（人工反馈草图与短跳线排查）：VBAT（C2→J2）沿 Q1 上方全程顶层 0 过孔，DW_OD（U2–Q1）全程顶层 0 过孔，整板非地过孔 0（优化前 8），布线 ≤ 10 s', () => {
  const b = benchT1();
  assert.deepEqual(b.nets.failed, []);
  assert.equal(b.nets.routed, b.nets.need);
  assert.deepEqual(b.nets.unconnected, []);
  assert.equal(b.drc_errors, 0);
  assert.equal(b.corners_90, 0);
  assert.equal(b.diagonals.non45, 0);
  assert.equal(b.diagonals.over_diagMax, 0);
  assert.ok(b.elapsed_ms <= 10000, `T1 布线（含优化）耗时 ${b.elapsed_ms} ms > 10 s`);

  // 1. C2 → J2 的网络 VBAT 全程顶层、0 换层过孔，并沿 Q1 上方（y ≥ 850）通向 J2.1
  const vbatTracks = b.design.pcb.tracks.filter((t) => t.net === 'VBAT');
  const vbatVias = b.design.pcb.vias.filter((v) => v.net === 'VBAT');
  assert.equal(vbatVias.length, 0, `VBAT 不应换层，实际过孔：${JSON.stringify(vbatVias)}`);
  assert.ok(vbatTracks.length >= 1 && vbatTracks.every((t) => t.layer === 1), 'VBAT 应全部在顶层');
  assert.ok(
    vbatTracks.some((t) => t.points.some((p) => p[0] >= 1000 && p[0] <= 1450 && p[1] >= 850)),
    `VBAT 应沿 Q1 上方通向 J2.1，实际轨迹：${JSON.stringify(vbatTracks.map((t) => t.points))}`
  );

  // 2. U2.1 ↔ Q1.5（U2 与 R7 之间）的 DW_OD 全程顶层、0 换层过孔（BAT_N 从 Q1 右侧绕行让出通道）
  const dwOdTracks = b.design.pcb.tracks.filter((t) => t.net === 'DW_OD');
  const dwOdVias = b.design.pcb.vias.filter((v) => v.net === 'DW_OD');
  assert.equal(dwOdVias.length, 0, `DW_OD 不应换层，实际过孔：${JSON.stringify(dwOdVias)}`);
  assert.ok(dwOdTracks.length >= 1 && dwOdTracks.every((t) => t.layer === 1), 'DW_OD 应全部在顶层');

  // 3. 整板非地过孔降为 0（优化前为 8），WL-MECH-004 与 WL-RTE-014～017 均通过
  assert.equal(b.vias.route, 0, `T1 非地过孔应为 0（优化前 8），实际 ${b.vias.route}`);
  assert.equal(b.vias.nonGndTotal, 0, `T1 整板非地过孔应为 0，实际 ${b.vias.nonGndTotal}`);
  assert.equal(b.lint.status['WL-MECH-004'], 'pass');
  assert.equal(b.lint.status['WL-RTE-014'], 'pass');
  assert.equal(b.lint.status['WL-RTE-015'], 'pass');
  assert.equal(b.lint.status['WL-RTE-016'], 'pass');
  assert.equal(b.lint.status['WL-RTE-017'], 'pass');
  assert.equal(b.tees.missing, 0, 'T1 所有剩余 T 形接头都应声明泪滴');
  assert.ok(b.lint.pass >= 25, `T1 含 WL-RTE-016/017 应 ≥ 25/39，实际 ${b.lint.pass}/${b.lint.of}`);
  assert.ok(b.lint.noBeauty.pass >= 23, `T1 不含 WL-RTE-016/017/018 应 ≥ 23/37，实际 ${b.lint.noBeauty.pass}/${b.lint.noBeauty.of}`);
  assert.ok(b.lint.no15.pass >= 24, `T1 不含 WL-RTE-015 应 ≥ 24/38，实际 ${b.lint.no15.pass}/${b.lint.no15.of}`);
});

test('04e2：L2 第 5 步通过和不通过都出图，只画块间飞线，不改变校验结果', async () => {
  const work = await copyOfL2();
  const file = path.join(work, 'floorplan.json');
  const svg = () => fs.readFileSync(path.join(work, 'reports', 'placement.svg'), 'utf8');
  const w = composeWork({ work, level: 'L2' });
  const fp = readJson(file);
  const verdict = () => checkFloorplan({ ...w, floorplan: fp, hints: false }).issues.filter(i => i.level === 'error');
  assert.deepEqual(verdict(), []);
  assert.match(svg(), /合法/);
  assert.equal(svg().match(/data-block=/g).length, 6);
  const refs = new Map();
  for (const x of w.composed.ordered) for (const p of x.inst.parts) refs.set(x.mapRef(p.id), x.id);
  const edges = [...svg().matchAll(/<title>\S+ (\w+)\.\S+ ↔ (\w+)\.\S+ .*?<\/title>/g)];
  assert.ok(edges.length >= 5);
  for (const [, a, b] of edges) assert.notEqual(refs.get(a), refs.get(b));
  delete fp.blocks.osc;
  fp.blocks.chg = fp.blocks.usb;
  fs.writeFileSync(file, JSON.stringify(fp));
  const r = await runCheck(work, { step: 'floorplan' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.result.issues.filter(i => i.level === 'error'), verdict());
  assert.match(r.result.placement, /错误 \d+ 项/);
  assert.match(r.result.placement, /已摆器件不同，不比较/);
  assert.match(svg(), /未摆：/);
  for (const id of ['usb', 'chg']) assert.match(svg(), new RegExp(`data-block="${id}"[^>]+stroke="#dc172e"`));
  assert.doesNotMatch(svg(), /data-block="osc"/);
  fp.keepouts = [null];
  fs.writeFileSync(file, JSON.stringify(fp));
  const malformed = await runCheck(work, { step: 'floorplan' });
  assert.equal(malformed.ok, false);
  assert.deepEqual(malformed.result.issues, verdict());
  assert.match(malformed.result.placement, /reports\/placement.svg/);
  assert.match(malformed.result.placement, /非地 [\d.]+（0）/);
  assert.match(svg(), /data-block="usb"/);
  fs.writeFileSync(file, '{');
  const broken = await runCheck(work, { step: 'floorplan' });
  assert.equal(broken.ok, false);
  assert.match(svg(), /板框尺寸无效或未知/);
  assert.doesNotMatch(svg(), /data-block=/);
});

test('看板流水线：采用、完成、复查，再次发消息自动打开，以最后一次为准', async () => {
  const work = await copyOfL2(), dir = path.join(work,'review');
  await reviewStart({ work, keep:true, reset:true, level:'L2' });
  const ctx = { workDir:work, reviewDir:dir, dir:path.join(work,'ui') }, q = queue(ctx.dir);
  fs.mkdirSync(ctx.dir, { recursive:true });
  for (let i=1; i<=2; i++) {
    const board = current(dir);
    const { id } = await submitRequest(ctx, () => q.send({ board, issues:[{ text:'减少一个接地过孔' }] }, Buffer.from('png')));
    assert.equal(loadReviewState(dir).done,false);
    await q.take(id);
    const opts = { work, request:id, issue:1, noPng:true };
    await assert.rejects(reviewTry({ ...opts, moves:{} }), /流水线管理，需要回到第 5 步/);
    const count = readJson(path.join(dir,board.version,'design.json')).pcb.vias.length;
    const out = await reviewTry({ ...opts, release:['GND'], edits:{ version:1, routesHash:board.routesHash,
      edits:[{ op:'rip', targets:['v'+count], reason:'去掉多余的接地过孔' }] } });
    assert.equal(out.version,'v'+i, JSON.stringify(out.failures));
    await respond(ctx,'reply',id,{ message:'已调整', issues:[{ no:1, version:out.version, message:'少了一个过孔' }] });
    await decide(ctx,{ id, token:q.list().at(-1).response.token, action:'adopt', no:1 });
    await reviewDone({ work, webVersion:out.version, reason:'用户看过图' });
    const check = await runCheck(work,{ step:'route' });
    assert.ok(check.ok,JSON.stringify(check.issues));
    assert.equal(loadReviewState(dir).finalVersion,out.version);
    assert.deepEqual(fs.readFileSync(path.join(work,'design.json')),fs.readFileSync(path.join(dir,out.version,'design.json')));
  }
});
