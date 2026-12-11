// 任务 03g 审核意见 F2：平面布局阶段提示“差一点没对齐”（FP-A01，只是提示，不阻断）。
//   1. B1 的 golden 平面布局：sw / prot 的 VBAT 锚点在 x 方向差 10 mil，给出两种挪法的具体数值；
//   2. L1 模板不产生任何 FP-A01 提示；
//   3. 每种挪法先在副本上跑 checkFloorplan，只列不会引出其他 FP 问题的挪法；两种都不行就不提示；
//   4. 阈值读 routeBeauty 覆盖值；差值为 0 或超过 stepMax 不提示；
//   5. 提示不阻断（level = info），check 的结论仍是通过；wish check 在“下一步”之前把挪法列成选择题。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, makeBoard } from './helpers.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard } from '../src/boards/index.js';
import { compose } from '../src/compose/index.js';
import { checkFloorplan, nearMisses, stepMaxOf } from '../src/floorplan/check.js';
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
const checkB1 = (fp, extra = {}) => checkFloorplan({ floorplan: fp, composed: composedB1, library, spec, ...extra });
const a01 = (r) => r.issues.filter((i) => i.code === 'FP-A01');

test('B1 的 golden 平面布局（sw x=1325、prot x=1360）：VBAT 锚点差 10 mil，给出 sw 向 x+ 移 10 mil 或 prot 向 x− 移 10 mil 两种挪法', () => {
  const r = checkB1(goldenFp);
  const hints = a01(r);
  assert.equal(hints.length, 1, JSON.stringify(r.issues));
  const h = hints[0];
  assert.equal(h.level, 'info', '只是提示，不阻断');
  assert.match(h.msg, /sw 与 prot|prot 与 sw/);
  assert.match(h.msg, /VBAT 锚点在 x 方向只差 10 mil/);
  assert.match(h.fix, /A\. sw 向 x\+ 移 10 mil（x 1325 → 1335）/);
  assert.match(h.fix, /B\. prot 向 x− 移 10 mil（x 1360 → 1350）/);
  assert.match(h.fix, /VBAT 两端锚点即可对齐，省掉一个小台阶/);
  assert.match(h.fix, /C\. 不改/);
  assert.equal(r.issues.filter((i) => i.level === 'error').length, 0, '提示不阻断：没有任何错误');
  assert.ok(r.notes.some((n) => /FP-A01：1 处/.test(n)));
});

test('选哪种挪法，改完重新检查就不再有提示，也不引出别的 FP 问题', () => {
  for (const [id, to] of [['sw', 1335], ['prot', 1350]]) {
    const fp = clone(goldenFp);
    fp.blocks[id].x = to;
    const r = checkB1(fp);
    assert.deepEqual(r.issues, [], `${id} 挪到 x=${to} 后：${JSON.stringify(r.issues)}`);
  }
});

test('L1 模板不产生任何 FP-A01 提示（L1 的 led 块已按提示上移 25 mil，VSYS 锚点与 sw 对齐）', () => {
  const r = checkFloorplan({ floorplan: l1.floorplan, composed: composedL1, library, spec, boardId: '555-breathing-typec', routeBeauty: l1.intent });
  assert.deepEqual(a01(r), []);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(nearMisses(r.placed, 30), []);
});

test('只列不会引出其他 FP 问题的挪法：osc 挪到 x=925 后 prot 向左移 10 mil 会与 osc 间隙 < 50 mil（FP-G01），只剩 A 一种', () => {
  const fp = clone(goldenFp);
  fp.blocks.osc.x = 925; // osc 右边缘 1305，与 prot（x=1360）间隙 55 mil；prot 再左移 10 mil 就只剩 45 mil
  assert.deepEqual(checkB1(fp, { hints: false }).issues, [], '挪动前没有任何问题');
  const hints = a01(checkB1(fp));
  assert.equal(hints.length, 1);
  assert.match(hints[0].fix, /A\. sw 向 x\+ 移 10 mil/);
  assert.doesNotMatch(hints[0].fix, /prot 向 x−/);
  assert.match(hints[0].fix, /B\. 不改/);
});

test('两种挪法都会引出别的问题：不提示（sw 右侧放禁布区挡住 sw 向右移，osc 贴近 prot 挡住 prot 向左移）', () => {
  const fp = clone(goldenFp);
  fp.blocks.osc.x = 925;
  fp.keepouts = [{ rect: [1816, 0, 1900, 470], reason: '测试：sw 右侧禁布' }]; // sw 外框右边缘 1815，再右移 10 mil 就压进去
  const r = checkB1(fp, { hints: false });
  assert.deepEqual(r.issues, [], '挪动前没有任何问题');
  assert.deepEqual(a01(checkB1(fp)), []);
});

test('阈值：默认 stepMax = 30 mil，读 routeBeauty 覆盖值；差值超过阈值或另一方向更近时不提示', () => {
  assert.equal(stepMaxOf(null), 30);
  assert.equal(stepMaxOf({ routeBeauty: { stepMax_mil: 8 } }), 8);
  assert.equal(stepMaxOf({ stepMax: 12 }), 12);
  assert.equal(a01(checkB1(goldenFp, { routeBeauty: { routeBeauty: { stepMax_mil: 8 } } })).length, 0, '10 mil > 8 mil：不提示');
  assert.equal(a01(checkB1(goldenFp, { routeBeauty: { routeBeauty: { stepMax_mil: 10 } } })).length, 1, '10 mil ≤ 10 mil：提示');
  const far = clone(goldenFp);
  far.blocks.prot.x = 1385; // 差 60 mil > 30
  assert.equal(a01(checkB1(far)).length, 0);
  const aligned = clone(goldenFp);
  aligned.blocks.prot.x = 1350; // 差 0：已对齐
  assert.equal(a01(checkB1(aligned)).length, 0);
});

test('有错误时不提示（先改错误）；hints: false 时不提示；FP-A01 不影响 check 的结论', () => {
  const bad = clone(goldenFp);
  bad.blocks.prot.x = 2000; // prot 出板框（FP-O01）
  const r = checkB1(bad);
  assert.ok(r.issues.some((i) => i.level === 'error'));
  assert.deepEqual(a01(r), []);
  assert.deepEqual(a01(checkB1(goldenFp, { hints: false })), []);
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
