// 任务 03g 审核意见 F2 + 审核意见二：平面布局阶段提示“差一点没对齐”（FP-A01，只是提示，不阻断），先试布验证再提示。
//   1. B1 的 golden 平面布局（真试布）：sw / prot 的 VBAT 锚点在 x 方向差 10 mil，试布确认有 1 个小台阶，两种挪法的选项带试布数字（小台阶 1→0）；
//   2. L1 模板（led y = 40）：sw.OUT 与 led.VCC 的 VSYS 锚点差 25 mil，但试布没有小台阶，不产生提示（专门防止误报）；
//   3. 挪法验收条件（用假试布逐条验证）：该网络小台阶减少、整板总弯不增加、非地过孔不增加、drc-lite 0、线长增加 ≤ 2 %、checkFloorplan 无新错误；
//   4. 没有候选时不试布；没有提供试布函数时不提示；当前布局试布不通不提示；
//   5. 阈值读 routeBeauty 覆盖值；差值为 0 或超过 stepMax 不提示；提示不阻断（level = info）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, makeBoard } from './helpers.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard } from '../src/boards/index.js';
import { compose } from '../src/compose/index.js';
import { checkFloorplan, nearMisses, stepMaxOf } from '../src/floorplan/check.js';
import { makeTrial } from '../src/pipeline/impl/trial.js';
import { buildContext } from '../src/lint/context.js';

const library = loadLibrary();
const caseDir = path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(caseDir, f), 'utf8'));
const spec = readJson('spec.json');
const goldenBlocks = readJson('blocks.json');
const goldenFp = readJson('floorplan.json');
const l1 = loadBoard('555-breathing-typec');
const clone = (o) => JSON.parse(JSON.stringify(o));
const composedB1 = compose({ spec, blocksDoc: goldenBlocks, library });
const composedL1 = compose({ spec, blocksDoc: l1.blocks, library });
const a01 = (r) => r.issues.filter((i) => i.code === 'FP-A01');

// ---------- 假试布：不真布线，按挪的是哪个块返回指定的指标 ----------
const M = (o = {}) => ({ ok: true, unconnected: 0, bends: 56, vias: 0, drc: 0, length: 3327.9, steps: { VBAT: 1 }, simplifiable: {}, ...o });
const GOOD = M({ steps: { VBAT: 0 }, bends: 55, length: 3320.1 });
/** base：原布局；a：sw 挪到 x=1335；b：prot 挪到 x=1350。fn.calls 记录被试布的布局。 */
function stub({ base = M(), a = GOOD, b = GOOD } = {}) {
  const calls = [];
  const fn = (fp) => {
    calls.push(fp);
    if (fp.blocks.sw.x === 1335) return a;
    if (fp.blocks.prot.x === 1350) return b;
    return base;
  };
  fn.calls = calls;
  return fn;
}
const checkB1 = (fp, extra = {}) => checkFloorplan({ floorplan: fp, composed: composedB1, library, spec, ...extra });

test('B1 的 golden 平面布局（真试布）：试布确认 VBAT 有 1 个小台阶，给出 sw 向 x+ 移 10 mil 或 prot 向 x− 移 10 mil，选项带试布数字（小台阶 1→0）', () => {
  const real = makeTrial({ composed: composedB1, library, spec });
  const results = [];
  const trial = (fp) => { const r = real(fp); results.push(r); return r; };
  const r = checkB1(goldenFp, { trial });
  const hints = a01(r);
  assert.equal(hints.length, 1, JSON.stringify(r.issues));
  const h = hints[0];
  assert.equal(h.level, 'info', '只是提示，不阻断');
  assert.equal(results.length, 3, '当前布局 1 次 + 两个挪法各 1 次');
  const base = results[0];
  assert.deepEqual([base.ok, base.bends, base.vias, base.drc, base.length], [true, 52, 2, 0, 3166.1], '当前布局的试布与 wish route 实测（bench:route B1）一致');
  assert.deepEqual(base.steps, { VBAT: 1 });
  assert.match(h.msg, /试布显示 VBAT 有 1 个小台阶/);
  assert.match(h.msg, /sw 与 prot|prot 与 sw/);
  assert.match(h.msg, /VBAT 锚点在 x 方向只差 10 mil/);
  assert.match(h.fix, /A\. sw 的 x 由 1325 改为 1335（试布：小台阶 1→0，总弯 52→\d+，线长 3166\.1→[\d.]+，过孔不变）/);
  assert.match(h.fix, /B\. prot 的 x 由 1360 改为 1350（试布：小台阶 1→0，总弯 52→\d+，线长 3166\.1→[\d.]+，过孔不变）/);
  assert.match(h.fix, /C\. 不改/);
  assert.equal(r.issues.filter((i) => i.level === 'error').length, 0, '提示不阻断：没有任何错误');
  assert.ok(r.notes.some((n) => /FP-A01：1 处.*试布 3 次/.test(n)));
  // 选项里写的数字就是副本的试布结果
  const [, a, b] = results;
  assert.match(h.fix, new RegExp(`线长 3166\\.1→${a.length}`));
  assert.match(h.fix, new RegExp(`线长 3166\\.1→${b.length}`));
});

test('L1 模板（led y=40）：VSYS 锚点差 25 mil，但试布没有小台阶，不提示（防止误报）；只试布 1 次', () => {
  assert.equal(l1.floorplan.blocks.led.y, 40, 'L1 的 led 保持 03e 整理后的位置');
  const real = makeTrial({ composed: composedL1, library, spec, intent: l1.intent });
  const results = [];
  const trial = (fp) => { const r = real(fp); results.push(r); return r; };
  const r = checkFloorplan({ floorplan: l1.floorplan, composed: composedL1, library, spec, boardId: '555-breathing-typec', routeBeauty: l1.intent, trial });
  const misses = nearMisses(r.placed, 30);
  assert.equal(misses.length, 1, '锚点确实差一点：sw.OUT 与 led.VCC');
  assert.deepEqual([misses[0].net, misses[0].axis, misses[0].d], ['VSYS', 'y', 25]);
  assert.equal(results.length, 1, '只试布当前布局 1 次：没有小台阶就不再试挪法');
  assert.deepEqual(results[0].steps, {}, 'VSYS 没有小台阶');
  assert.equal(results[0].bends, 50, 'L1 总弯 50（0 小台阶 / 0 锯齿 / 0 可简化）');
  assert.deepEqual(a01(r), []);
  assert.deepEqual(r.issues, []);
  assert.ok(r.notes.some((n) => /FP-A01：有 1 处.*试布验证没有好处.*试布 1 次/.test(n)));
});

test('没有提供试布函数时不提示（不能验证）；当前布局试布不通不提示', () => {
  assert.deepEqual(a01(checkB1(goldenFp)), [], '没有 trial：不提示');
  const t = stub({ base: { ok: false, why: '布不通' } });
  assert.deepEqual(a01(checkB1(goldenFp, { trial: t })), []);
  assert.equal(t.calls.length, 1);
});

test('试布里该网络没有小台阶：不提示，也不再试两个挪法', () => {
  const t = stub({ base: M({ steps: {}, simplifiable: { VBAT: 1 } }) });
  assert.deepEqual(a01(checkB1(goldenFp, { trial: t })), []);
  assert.equal(t.calls.length, 1, '只试了当前布局');
});

test('验收条件逐条：小台阶不减少、总弯增加、非地过孔增加、drc-lite 有错、没连通、线长增加超过 2 %、挪完布不通的挪法都不列', () => {
  const only = (a, b) => {
    const t = stub({ a, b });
    const hints = a01(checkB1(goldenFp, { trial: t }));
    return hints.length ? hints[0].fix : null;
  };
  // 两个都满足：A、B 都列
  assert.match(only(GOOD, GOOD), /A\. sw .*B\. prot /);
  // 逐条把 A 搞坏，只剩 B（B 变成 A. 编号）
  for (const [why, bad] of [
    ['小台阶不减少', M({ steps: { VBAT: 1 }, bends: 55 })],
    ['总弯增加', M({ steps: { VBAT: 0 }, bends: 57 })],
    ['非地过孔增加', M({ steps: { VBAT: 0 }, vias: 2 })],
    ['drc-lite 有错', M({ steps: { VBAT: 0 }, drc: 1 })],
    ['没有全部连通', M({ steps: { VBAT: 0 }, unconnected: 1 })],
    ['线长增加 2.5 %', M({ steps: { VBAT: 0 }, length: 3327.9 * 1.025 })],
    ['挪完布不通', { ok: false }]
  ]) {
    const fix = only(bad, GOOD);
    assert.ok(fix, why);
    assert.match(fix, /A\. prot 的 x 由 1360 改为 1350/, why);
    assert.doesNotMatch(fix, /sw 的 x/, why);
    assert.match(fix, /B\. 不改/, why);
  }
  // 边界：线长增加刚好 2 %、总弯相等、小台阶 1→0 仍算有效
  const edge = only(M({ steps: { VBAT: 0 }, bends: 56, length: 3394.4 }), M({ steps: { VBAT: 1 } }));
  assert.match(edge, /A\. sw 的 x 由 1325 改为 1335（试布：小台阶 1→0，总弯 56→56，线长 3327\.9→3394\.4，过孔不变）/);
  // 两个都不满足：不提示
  assert.equal(only(M({ steps: { VBAT: 1 } }), M({ bends: 60, steps: { VBAT: 0 } })), null);
  // 当前布局本来有过孔时，过孔减少要写出数字
  const t2 = stub({ base: M({ vias: 2 }), a: M({ steps: { VBAT: 0 }, vias: 0 }), b: M({ steps: { VBAT: 0 }, vias: 2 }) });
  assert.match(a01(checkB1(goldenFp, { trial: t2 }))[0].fix, /过孔 2→0.*过孔不变/);
});

test('先过 checkFloorplan 的筛选：osc 挪到 x=925 后 prot 向左移 10 mil 会与 osc 间隙 < 50 mil（FP-G01），只剩 A 一种；被筛掉的挪法不试布', () => {
  const fp = clone(goldenFp);
  fp.blocks.osc.x = 925; // osc 右边缘 1305，与 prot（x=1360）间隙 55 mil；prot 再左移 10 mil 就只剩 45 mil
  assert.deepEqual(checkB1(fp, { hints: false }).issues, [], '挪动前没有任何问题');
  const t = stub();
  const hints = a01(checkB1(fp, { trial: t }));
  assert.equal(hints.length, 1);
  assert.match(hints[0].fix, /A\. sw 的 x 由 1325 改为 1335/);
  assert.doesNotMatch(hints[0].fix, /prot 的 x/);
  assert.match(hints[0].fix, /B\. 不改/);
  assert.equal(t.calls.length, 2, '当前布局 + A，B 在检查阶段就被筛掉，没有试布');
});

test('两种挪法都会引出别的问题：不提示（sw 右侧放禁布区挡住 sw 向右移，osc 贴近 prot 挡住 prot 向左移）；只试布当前布局', () => {
  const fp = clone(goldenFp);
  fp.blocks.osc.x = 925;
  fp.keepouts = [{ rect: [1816, 0, 1900, 470], reason: '测试：sw 右侧禁布' }]; // sw 外框右边缘 1815，再右移 10 mil 就压进去
  const r = checkB1(fp, { hints: false });
  assert.deepEqual(r.issues, [], '挪动前没有任何问题');
  const t = stub();
  assert.deepEqual(a01(checkB1(fp, { trial: t })), []);
  assert.equal(t.calls.length, 1, '只试了当前布局');
});

test('阈值：默认 stepMax = 30 mil，读 routeBeauty 覆盖值；差值超过阈值或已对齐时不提示、不试布', () => {
  assert.equal(stepMaxOf(null), 30);
  assert.equal(stepMaxOf({ routeBeauty: { stepMax_mil: 8 } }), 8);
  assert.equal(stepMaxOf({ stepMax: 12 }), 12);
  const t8 = stub();
  assert.equal(a01(checkB1(goldenFp, { trial: t8, routeBeauty: { routeBeauty: { stepMax_mil: 8 } } })).length, 0, '10 mil > 8 mil：不提示');
  assert.equal(t8.calls.length, 0, '没有候选不试布');
  assert.equal(a01(checkB1(goldenFp, { trial: stub(), routeBeauty: { routeBeauty: { stepMax_mil: 10 } } })).length, 1, '10 mil ≤ 10 mil：提示');
  const far = clone(goldenFp);
  far.blocks.prot.x = 1385; // 差 60 mil > 30
  const tf = stub();
  assert.equal(a01(checkB1(far, { trial: tf })).length, 0);
  assert.equal(tf.calls.length, 0);
  const aligned = clone(goldenFp);
  aligned.blocks.prot.x = 1350; // 差 0：已对齐
  const ta = stub();
  assert.equal(a01(checkB1(aligned, { trial: ta })).length, 0);
  assert.equal(ta.calls.length, 0);
});

test('有错误时不提示、不试布（先改错误）；hints: false 时不提示；FP-A01 不影响 check 的结论', () => {
  const bad = clone(goldenFp);
  bad.blocks.prot.x = 2000; // prot 出板框（FP-O01）
  const t = stub();
  const r = checkB1(bad, { trial: t });
  assert.ok(r.issues.some((i) => i.level === 'error'));
  assert.deepEqual(a01(r), []);
  assert.equal(t.calls.length, 0);
  const t2 = stub();
  assert.deepEqual(a01(checkB1(goldenFp, { hints: false, trial: t2 })), []);
  assert.equal(t2.calls.length, 0);
});

test('nearMisses：同网络、不同块的锚点，一个方向差 0 < d ≤ stepMax 且另一方向更远；同块的、已对齐的、差得多的都不算', () => {
  const r = checkB1(goldenFp, { hints: false });
  const m = nearMisses(r.placed, 30);
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].net, m[0].axis, m[0].d], ['VBAT', 'x', 10]);
  assert.deepEqual(nearMisses(r.placed, 5), [], '阈值小于差值：没有');
  // 与 buildContext 的 routeBeauty.stepMax 同一个默认值
  assert.equal(buildContext(makeBoard({ geometry: false })).layout.routeBeauty.stepMax.v, 30);
});

test('FP：只允许操作端伸出，不能缩回本体或让铜靠近板边', () => {
  const ordered = composedB1.ordered.map((x) => x.id !== 'sw' ? x : { ...x, inst: { ...x.inst, pcb: clone(x.inst.pcb) } });
  const pcb = ordered.find((x) => x.id === 'sw').inst.pcb;
  const errors = () => checkB1(goldenFp, { composed: { ...composedB1, ordered } }).issues.filter((i) => i.level === 'error').map((i) => i.code);
  assert.deepEqual(errors(), []);
  pcb.place.SW1[1] += 10;
  assert.ok(errors().includes('FP-E02'));
  pcb.place.SW1[1] -= 10;
  pcb.tracks[0].points[1][1] = 5;
  assert.ok(errors().includes('FP-E03'));
});
