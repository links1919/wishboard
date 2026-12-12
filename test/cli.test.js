// 命令行冒烟测试：lint-pcb 的三种退出码（0、1、2）、输出格式、--out、缺少 --geometry。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';

const BASE = path.join('test', 'fixtures', '555-baseline');
const DESIGN = path.join(BASE, 'design.json');
const GEOMETRY = path.join(BASE, 'geometry-v2.json');
const run = (args) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT });

test('退出码 1：基线有 must 级别的不通过（默认 --fail-on must）', () => {
  const r = run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /\[不通过\] WL-MECH-002/);
  assert.match(r.stdout, /通过率（不计不适用和人工检查）：13 \/ 39/);
  assert.equal(r.stderr, '', '规则与实现一一对应时不应有警告');
});

test('退出码 0：--fail-on none，或只检查通过的规则', () => {
  assert.equal(run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--fail-on', 'none']).status, 0);
  const only = run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--only', 'WL-RTE-004,WL-DFM-004']);
  assert.equal(only.status, 0, only.stdout);
  assert.match(only.stdout, /共 2 条；通过 2/);
});

test('退出码 1 与 0：--fail-on should 把 should 级别的不通过也算进去', () => {
  assert.equal(run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--only', 'WL-RTE-010', '--fail-on', 'must']).status, 0);
  assert.equal(run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--only', 'WL-RTE-010', '--fail-on', 'should']).status, 1);
});

test('退出码 2：输入错误（文件缺失、JSON 解析失败、未知参数、非法取值、缺少 --design）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cli-'));
  try {
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, '{ "parts": [ ');
    const cases = [
      ['lint-pcb', '--design', path.join(tmp, 'missing.json')],
      ['lint-pcb', '--design', bad],
      ['lint-pcb', '--design', DESIGN, '--geometry', bad],
      ['lint-pcb', '--design', DESIGN, '--bogus', 'x'],
      ['lint-pcb', '--design', DESIGN, '--format', 'html'],
      ['lint-pcb', '--design', DESIGN, '--fail-on', 'always'],
      ['lint-pcb', '--design', DESIGN, '--only', 'WL-NOPE-001'],
      ['lint-pcb'],
      ['no-such-command']
    ];
    for (const args of cases) {
      const r = run(args);
      assert.equal(r.status, 2, `${args.join(' ')} → ${r.status}\n${r.stderr}`);
      assert.match(r.stderr, /错误：/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--format json 可解析；--format md --out 写文件并只在终端打印一行摘要', () => {
  const j = run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--format', 'json', '--fail-on', 'none']);
  const data = JSON.parse(j.stdout);
  assert.equal(data.results.length, 63);
  assert.equal(data.summary.counts.pass, 13);
  assert.equal(data.inputs.design, 'test/fixtures/555-baseline/design.json', '报告中的路径统一用正斜杠');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-md-'));
  try {
    const out = path.join(tmp, 'sub', 'report.md');
    const r = run(['lint-pcb', '--design', DESIGN, '--geometry', GEOMETRY, '--format', 'md', '--out', out]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^已写入 .*通过 13，不通过 23，无法判断 3，不适用 11，人工检查 13\s*$/);
    const md = fs.readFileSync(out, 'utf8');
    assert.match(md, /^# wish lint-pcb 布局检查报告/);
    assert.match(md, /通过率（不计“不适用”和“人工检查”）：13 \/ 39/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('缺少 --geometry 也能运行，需要焊盘的规则给出“无法判断”', () => {
  const r = run(['lint-pcb', '--design', DESIGN, '--format', 'json', '--fail-on', 'none']);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  const byId = Object.fromEntries(data.results.map((x) => [x.id, x]));
  assert.equal(byId['WL-PWR-001'].status, 'unknown');
  assert.match(byId['WL-PWR-001'].evidence[0], /缺少 --geometry/);
  assert.ok(data.notes.some((n) => n.includes('没有提供 --geometry')));
});

test('help：无参数时打印用法并以 2 结束，help 子命令以 0 结束', () => {
  const none = run([]);
  assert.equal(none.status, 2);
  assert.match(none.stdout, /用法/);
  assert.equal(run(['help']).status, 0);
});
