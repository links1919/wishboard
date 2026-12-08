// 命令行冒烟：verify 和 case 的退出码 0、1、2（calc 的冒烟在 metrics-calc.test.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';

const run = (args, env = {}) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, ...env } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cli-ver-'));
const MINI = path.join('test', 'fixtures', 'verify-mini', 'design.json');
const MINI_GEO = path.join('test', 'fixtures', 'verify-mini', 'geometry.json');
const BASE = path.join('test', 'fixtures', '555-baseline');
const SPEC01 = path.join('cases', '01-555-breathing-typec', 'golden', 'spec.json');
const noSkill = { WISH_EPRJ3_DIR: path.join(os.tmpdir(), 'wish-no-such-skill'), HOME: os.tmpdir(), USERPROFILE: os.tmpdir() };

test('verify：通过为 0，写出两个报告；不通过为 1 并列出前 5 项；参数错误为 2', () => {
  const out = tmp();
  const ok = run(['verify', '--design', MINI, '--geometry', MINI_GEO, '--out', out]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^WishBoard 校验：通过/);
  assert.ok(fs.existsSync(path.join(out, 'verify.md')) && fs.existsSync(path.join(out, 'verify.json')));
  assert.equal(JSON.parse(run(['verify', '--design', MINI, '--geometry', MINI_GEO, '--out', out, '--json']).stdout).verdict, 'pass');
  const noGeo = run(['verify', '--design', MINI, '--out', tmp()]);
  assert.equal(noGeo.status, 1, '没有 geometry 时布局关卡不通过');
  assert.match(noGeo.stdout, /修改：缺少 geometry\.json，先运行 compose，或用官方 `build\.js --geometry` 导出/);

  const bad = run(['verify', '--spec', SPEC01, '--design', path.join(BASE, 'design.json'), '--geometry', path.join(BASE, 'geometry-v2.json'), '--out', tmp()]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /✓ 通过　　  规格达标：2 项达标/);
  assert.match(bad.stdout, /最需要先修的 5 项/);

  assert.equal(run(['verify', '--design', MINI]).status, 2, '没有 --work 也没有 --out');
  assert.equal(run(['verify', '--out', tmp()]).status, 2, '没有 design');
  assert.equal(run(['verify', '--design', 'none.json', '--out', tmp()]).status, 2);
  assert.equal(run(['verify', '--design', MINI, '--out', tmp(), '--project', tmp()]).status, 2, '目录里没有 .eprj3');
  assert.equal(run(['verify', '--work', path.join(tmp(), 'none')]).status, 2);
});

test('verify：--require-official 且找不到官方 Skill 时为 1；不加时只记“跳过”', () => {
  const proj = path.join('runs', '2026-12-06_opus-5.5_555', 'project');
  const skip = run(['verify', '--design', MINI, '--geometry', MINI_GEO, '--project', proj, '--out', tmp()], noSkill);
  assert.equal(skip.status, 0, skip.stdout + skip.stderr);
  assert.match(skip.stdout, /官方检查：跳过（未找到官方 Skill）/);
  const req = run(['verify', '--design', MINI, '--geometry', MINI_GEO, '--project', proj, '--out', tmp(), '--require-official'], noSkill);
  assert.equal(req.status, 1);
});

test('verify --work：工作目录还没有 design.json 时为 2；流水线没走到第 9 步时只出报告（1），不改 state.json', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', '做一块呼吸灯']);
  const r = run(['verify', '--work', work]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /第 4 步 compose 尚未实现/);
  fs.copyFileSync(path.join(REPO_ROOT, MINI), path.join(work, 'design.json'));
  const r2 = run(['verify', '--work', work]);
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /流水线当前在第 1 步 spec，这次 verify 只出报告/);
  assert.ok(fs.existsSync(path.join(work, 'reports', 'verify.md')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8')).done, false);
});

test('case：list、回放与预期一致为 0；与预期不一致为 1；未知用例、缺 --replay 为 2', () => {
  const list = run(['case', 'list']);
  assert.equal(list.status, 0);
  assert.match(list.stdout, /- 01-555-breathing-typec/);
  assert.match(list.stdout, /- 04-conflict-boost/);
  const r = run(['case', 'run', '04', '--replay']);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /结论：与预期一致/);
  assert.equal(JSON.parse(run(['case', 'run', '01', '--replay', '--json']).stdout).stopped.step, 'architecture');

  const dir = tmp();
  fs.cpSync(path.join(REPO_ROOT, 'cases', '04-conflict-boost'), path.join(dir, '04-conflict-boost'), { recursive: true });
  const exp = path.join(dir, '04-conflict-boost', 'expected.json');
  const e = JSON.parse(fs.readFileSync(exp, 'utf8'));
  e.replay.stop_at = 'confirm';
  fs.writeFileSync(exp, JSON.stringify(e));
  const only04 = run(['case', 'list'], { WISH_CASES_DIR: dir });
  assert.match(only04.stdout, /用例 1 个：\n- 04-conflict-boost/, 'WISH_CASES_DIR 换掉用例目录');
  const mis = run(['case', 'run', '04', '--replay'], { WISH_CASES_DIR: dir });
  assert.equal(mis.status, 1);
  assert.match(mis.stdout, /✗ 停在哪一步：预期 confirm，实际 spec/);

  assert.equal(run(['case', 'run', '99', '--replay']).status, 2);
  assert.equal(run(['case', 'run', '01']).status, 2);
  assert.equal(run(['case', 'run', '01', '--replay', '--level', 'L9']).status, 2);
  assert.equal(run(['case', 'delete']).status, 2);
});
