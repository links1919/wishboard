// 线宽工具：复现 routing.md §1.1 的表格（误差 ≤ 0.01 mil）；单次计算；写入设计时不覆盖已有声明、列出 D002 线段。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ipcWidthMil, ipcCurrentA, computeSingle, formatSingle, planNetWidths, applyPlan, formatPlan } from '../src/metrics/trace-width.js';
import { REPO_ROOT, TEST_DIR } from './helpers.js';

// routing.md §1.1 的表格（手工抄录，下面另有一个用例直接解析文档，保证文档与代码同步）
const TABLE = [
  // 电流 A, 外层 ΔT10, 外层 ΔT20, 内层 ΔT10
  [0.1, 0.49, 0.32, 1.28],
  [0.3, 2.25, 1.48, 5.85],
  [0.5, 4.55, 2.98, 11.83],
  [1.0, 11.83, 7.77, 30.76],
  [1.5, 20.69, 13.58, 53.82],
  [2.0, 30.76, 20.20, 80.03],
  [3.0, 53.82, 35.34, 140.01]
];

test('IPC-2221 复现 routing.md §1.1 表格的每一项（误差 ≤ 0.01 mil）', () => {
  for (const [I, o10, o20, i10] of TABLE) {
    for (const [got, want, label] of [
      [ipcWidthMil(I), o10, '外层 ΔT10'],
      [ipcWidthMil(I, { dt: 20 }), o20, '外层 ΔT20'],
      [ipcWidthMil(I, { layer: 'inner' }), i10, '内层 ΔT10']
    ]) {
      assert.ok(Math.abs(got - want) <= 0.01, `${I} A ${label}：计算 ${got.toFixed(4)}，表格 ${want}`);
    }
  }
});

test('routing.md §1.1 表格与代码一致（直接解析文档）', () => {
  const md = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'wishboard-layout', 'references', 'routing.md'), 'utf8');
  const sec = md.slice(md.indexOf('### 1.1'), md.indexOf('### 1.2'));
  const rows = sec.split('\n').filter((l) => /^\| \d+(\.\d+)? A \|/.test(l));
  assert.equal(rows.length, TABLE.length);
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    const I = parseFloat(cells[0]);
    const nums = cells.slice(1).map((c) => parseFloat(c));
    assert.ok(Math.abs(ipcWidthMil(I) - nums[0]) <= 0.01, row);
    assert.ok(Math.abs(ipcWidthMil(I, { dt: 20 }) - nums[1]) <= 0.01, row);
    assert.ok(Math.abs(ipcWidthMil(I, { layer: 'inner' }) - nums[2]) <= 0.01, row);
  }
});

test('反算载流与 routing.md 中“常用线宽的载流”一致（误差 ≤ 0.005 A）', () => {
  for (const [w, a] of [[8, 0.75], [10, 0.89], [12, 1.01], [16, 1.25], [20, 1.46], [30, 1.96], [40, 2.42]]) {
    assert.ok(Math.abs(ipcCurrentA(w) - a) <= 0.005, `${w} mil：${ipcCurrentA(w).toFixed(4)} A`);
  }
});

test('单次计算：0.31 A → IPC 2.35 mil，干线 20 mil，地 12 mil；2 A → 干线 31 mil', () => {
  const r = computeSingle({ current: 0.31 });
  assert.equal(r.ipc2221.width_mil, 2.35);
  assert.equal(r.recommended.powerTrunk_mil, 20);
  assert.equal(r.recommended.ground_mil, 12);
  const text = formatSingle(r);
  assert.match(text, /最小线宽 2\.35 mil（0\.060 mm）/);
  assert.match(text, /电源干线 ≥ max\(20 mil, 2\.35 mil\) → 20 mil/);
  const r2 = computeSingle({ current: 2 });
  assert.equal(r2.ipc2221.width_mil, 30.76);
  assert.equal(r2.recommended.powerTrunk_mil, 31);
  assert.equal(r2.recommended.ground_mil, 31);
});

const mini = (extra = {}) => ({
  name: 'tw',
  board: { width: 1000, height: 800, layers: 2 },
  parts: [{ id: 'R1', ic: 'R', pins: { 1: 'VBUS', 2: 'GND' } }, { id: 'R2', ic: 'R', pins: { 1: 'VBAT', 2: 'GND' } }],
  powers: { VBUS: 'up', VBAT: 'up', GND: 'down' },
  pcb: { place: {}, tracks: [{ net: 'VBUS', layer: 1, width: 10, points: [[0, 0], [100, 0]] }, { net: 'GND', layer: 2, width: 20, points: [[0, 0], [100, 0]] }] },
  meta: { current_mA: 300 },
  ...extra
});

test('写入设计：按 meta.current_mA 生成 POWER 类和 GND 宽度，并列出会触发 D002 的线段', () => {
  const plan = planNetWidths(mini());
  assert.ok(plan.ok);
  assert.deepEqual(plan.netClasses, { POWER: { width: 20 } });
  assert.deepEqual(plan.nets, { GND: { width: 12 }, VBAT: { class: 'POWER' }, VBUS: { class: 'POWER' } });
  assert.deepEqual(plan.d002, [{ track: 0, net: 'VBUS', layer: 1, width: 10, floor: 20 }]);
  assert.equal(plan.inferred, true);
  const text = formatPlan(plan, { dryRun: true });
  assert.match(text, /电流来源：按整板电流推断/);
  assert.match(text, /必做：在 meta\.layout\.powerPaths 中声明/);
});

test('写入设计：powerPaths 的电流优先，同一网络取最大值', () => {
  const d = mini({ meta: { current_mA: 100, layout: { powerPaths: [{ net: 'VBUS', from: 'R1.1', to: 'R2.1', current_mA: 1500 }, { net: 'VBUS', from: 'R1.1', to: 'R2.1', current_mA: 2000 }] } } });
  const plan = planNetWidths(d);
  assert.equal(plan.targets.length, 1);
  assert.equal(plan.targets[0].current_mA, 2000);
  assert.equal(plan.targets[0].floor_mil, 31);
  assert.deepEqual(plan.nets.VBUS, { class: 'POWER_31MIL' });
  assert.equal(plan.inferred, false);
  assert.doesNotMatch(formatPlan(plan, { dryRun: true }), /按整板电流推断|必做/);
});

test('写入设计：默认不覆盖用户已经声明的线宽；加 force 才覆盖，并给出改动清单', () => {
  const d = mini({ nets: { VBUS: { width: 15 } } });
  const plan = planNetWidths(d);
  assert.deepEqual(plan.nets.VBUS, { width: 15 });
  assert.ok(plan.kept.some((k) => k.net === 'VBUS' && k.declared === 15 && k.wanted === 20));
  assert.ok(!plan.changes.some((c) => c.target === 'nets.VBUS'));
  const forced = planNetWidths(d, { force: true });
  assert.deepEqual(forced.nets.VBUS, { class: 'POWER' });
  assert.ok(forced.changes.some((c) => c.target === 'nets.VBUS' && c.from.width === 15));
});

test('写入设计：没有 powerPaths 时与 lint WL-PWR-002 用同一套推断（基线多出 BAT_N 和 FET_D）', () => {
  const base = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'fixtures', '555-baseline', 'design.json'), 'utf8'));
  const plan = planNetWidths(base);
  assert.deepEqual(plan.targets.map((t) => t.net), ['BAT_N', 'FET_D', 'GND', 'VBAT', 'VBUS', 'VSYS']);
  assert.equal(plan.d002.length, 17);
  const next = applyPlan(base, plan);
  assert.deepEqual(Object.keys(next).slice(Object.keys(next).indexOf('powers'), Object.keys(next).indexOf('powers') + 3), ['powers', 'netClasses', 'nets']);
});

test('写入设计：没有电流数据时报错', () => {
  const plan = planNetWidths(mini({ meta: {} }));
  assert.equal(plan.ok, false);
});

// ---------------------------------------------------------------- 命令行
const run = (args) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT });

test('命令行 trace-width --design --out：写新文件，不改输入；--out 指向输入文件时拒绝（退出码 2）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-tw-'));
  try {
    const input = path.join(tmp, 'design.json');
    const text = `${JSON.stringify(mini(), null, 1)}\n`;
    fs.writeFileSync(input, text);
    const out = path.join(tmp, 'out', 'design.widths.json');
    const r = run(['trace-width', '--design', input, '--out', out]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /写入后官方 DRC 会报 D002/);
    assert.equal(fs.readFileSync(input, 'utf8'), text, '输入文件不能被修改');
    const written = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(written.netClasses, { POWER: { width: 20 } });
    const same = run(['trace-width', '--design', input, '--out', input]);
    assert.equal(same.status, 2);
    assert.match(same.stderr, /默认不覆盖输入文件/);
    assert.equal(fs.readFileSync(input, 'utf8'), text);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('命令行 trace-width --current：正常输出；参数错误退出码 2', () => {
  const r = run(['trace-width', '--current', '0.31']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /最小线宽 2\.35 mil/);
  const j = run(['trace-width', '--current', '1', '--layer', 'inner', '--json']);
  assert.equal(JSON.parse(j.stdout).ipc2221.width_mil, 30.76);
  assert.equal(run(['trace-width', '--current', 'abc']).status, 2);
  assert.equal(run(['trace-width', '--current', '1', '--layer', 'middle']).status, 2);
});
