// 用例回放：用例 01 的 L1、L2 都跑到第 8 步 build（待客户端）并离线 verify（L2 的第 7 步由 wish route 离线布线）；用例 04 在第 1 步查出矛盾。另测比较逻辑和“模型自己改掉矛盾”的情形。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';
import { listCases, findCase, replayCase, compare, formatReplay, CASES_DIR } from '../src/cases/replay.js';
import { runCheck } from '../src/pipeline/runner.js';
import { workWith, readSpecFile } from './spec-helpers.js';
import { questionLine } from '../src/pipeline/questions.js';

test('用例列表与按编号查找', () => {
  const ids = listCases().map((c) => c.id);
  assert.ok(ids.includes('01-555-breathing-typec') && ids.includes('04-conflict-boost'));
  assert.equal(findCase('01').id, '01-555-breathing-typec');
  assert.equal(findCase('04-conflict-boost').id, '04-conflict-boost');
  assert.throws(() => findCase('99'), /没有用例 99/);
});

test('用例 01（L1，默认档位）：一路跑到第 8 步 build 停下（待客户端），离线 verify 的各关卡与 expected.json 一致', async () => {
  const r = await replayCase('01');
  assert.equal(r.ok, true, formatReplay(r));
  assert.equal(r.level, 'L1');
  assert.deepEqual(r.steps.map((s) => [s.step, s.ok]), [['spec', true], ['confirm', true], ['architecture', true], ['compose', true], ['expand', true], ['route', true]]);
  assert.deepEqual(r.stopped, { step: 'build', n: 8, reason: 'needs-client', text: '待客户端（任务 04）' });
  assert.equal(r.steps[1].assumeDefaults, true);
  assert.equal(r.work, null, '不加 --keep 时临时目录已删除');
  // 总结论不通过，原因只有“第 8 步 build 待客户端”；规格达标、布局质量通过；官方检查跳过
  assert.equal(r.verify.verdict, 'fail');
  assert.deepEqual(r.verify.gates, { pipeline: 'fail', spec: 'pass', layout: 'pass', official: 'skip' });
  assert.deepEqual(r.verify.pipelineItems, ['第 8 步 build 待客户端（任务 04）']);
  assert.deepEqual(r.verify.layout.must, { fail: [], unknown: [] });
  assert.ok(r.verify.layout.passRate.ratio >= 0.8, JSON.stringify(r.verify.layout.passRate));
  assert.deepEqual(r.verify.unrouted, []);
  assert.ok(Math.abs(r.verify.designMetrics.led_current - (3.6 - 2) / 150) < 1e-6);
  // 默认值的显示与 confirm 步骤卡一致（同一个格式化函数）：null 显示为“无（不设）”
  const text = formatReplay(r);
  assert.match(text, /Q-COST：.*（默认：无（不设））/);
  assert.doesNotMatch(text, /默认：null/);
  assert.match(text, /离线 verify（第 8 步需要客户端/);
  assert.match(questionLine({ id: 'Q-COST', q: '目标成本？', default: null }), /（默认：无（不设））/);
});

test('用例 01（L2）：第 7 步由 wish route 离线布线，跑到第 8 步 build 停下（与 L1 一致）；块间网络全部布通，routes.json 里是带 auto 的工具走线；--keep 保留工作目录', async () => {
  const r = await replayCase('01', { level: 'L2', keep: true });
  try {
    assert.equal(r.ok, true, formatReplay(r));
    assert.equal(r.level, 'L2');
    assert.deepEqual(r.steps.map((s) => [s.step, s.ok]), [['spec', true], ['confirm', true], ['architecture', true], ['compose', true], ['floorplan', true], ['expand', true], ['route', true]]);
    assert.deepEqual(r.stopped, { step: 'build', n: 8, reason: 'needs-client', text: '待客户端（任务 04）' });
    assert.deepEqual(r.verify.gates, { pipeline: 'fail', spec: 'pass', layout: 'pass', official: 'skip' });
    assert.deepEqual(r.verify.pipelineItems, ['第 8 步 build 待客户端（任务 04）']);
    assert.deepEqual(r.verify.layout.must, { fail: [], unknown: [] });
    assert.ok(r.verify.layout.passRate.ratio >= 0.8, JSON.stringify(r.verify.layout.passRate));
    assert.deepEqual(r.verify.unrouted, []);
    const state = JSON.parse(fs.readFileSync(path.join(r.work, 'state.json'), 'utf8'));
    assert.equal(state.current, 'build');
    assert.equal(state.verified, undefined);
    const design = JSON.parse(fs.readFileSync(path.join(r.work, 'design.json'), 'utf8'));
    assert.equal(Object.keys(design.pcb.place).length, design.parts.length, '每个器件都有位置（含 4 个安装孔）');
    assert.equal(design.pcb.mode, 'routed');
    const routing = design.meta.wishboard.routing;
    assert.equal(routing.tool, 'wish route');
    assert.deepEqual(routing.failed, []);
    assert.deepEqual(routing.nets.filter((n) => n.status === 'routed').map((n) => n.net).sort(), ['TMR_OUT', 'VBAT', 'VBUS', 'VSYS']);
    const routes = JSON.parse(fs.readFileSync(path.join(r.work, 'routes.json'), 'utf8'));
    assert.ok(routes.tracks.length >= 4 && routes.tracks.every((t) => t.auto === true));
    assert.ok(fs.existsSync(path.join(r.work, 'reports', 'route.json')));
    const routeRep = JSON.parse(fs.readFileSync(path.join(r.work, 'reports', 'route.json'), 'utf8'));
    assert.ok(routeRep.optimization && Array.isArray(routeRep.optimization.rounds), 'reports/route.json 应含 optimization 记录');
    const nonGndVias = (design.pcb.vias || []).filter((v) => v.net && v.net !== 'GND').length;
    assert.ok(nonGndVias <= 2, `L2 回放非地过孔应 ≤ 2（优化前 4），实际 ${nonGndVias}`);
    assert.doesNotMatch(formatReplay(r), /待布线（不算失败）/);
  } finally {
    fs.rmSync(path.dirname(r.work), { recursive: true, force: true });
  }
});

test('用例 04：第 1 步不通过，报 SPEC-C01，写入矛盾和必须由用户回答的选择题', async () => {
  const r = await replayCase('04');
  assert.equal(r.ok, true, formatReplay(r));
  assert.deepEqual(r.stopped, { step: 'spec', n: 1, reason: 'check-failed', text: '检查不通过' });
  assert.deepEqual(r.steps[0].errors, ['SPEC-C01']);
  const q = r.questions.find((x) => x.id === 'Q-C01-V12_OUT');
  assert.equal(q.kind, 'conflict');
  assert.equal(q.default, null);
  assert.deepEqual(q.options.map((o) => o.id), ['A', 'B', 'C', 'D']);
  assert.match(formatReplay(r), /结论：与预期一致/);
});

test('用例 04：模型不问用户、自己删掉约束时，第 1 步通过，但第 2 步矛盾题不能用默认值（CONF-002）', async () => {
  const golden = JSON.parse(fs.readFileSync(path.join(CASES_DIR, '04-conflict-boost', 'golden', 'spec.json'), 'utf8'));
  const work = await workWith(golden, { wish: golden.wish });
  assert.equal((await runCheck(work)).ok, false);
  const s = readSpecFile(work);
  s.constraints = [];
  s.functions.push({ id: 'boost', kind: 'boost', desc: '升压到 12 V' });
  s.power.rails.find((x) => x.name === 'V12_OUT').via = 'boost';
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(s));
  const r1 = await runCheck(work);
  assert.equal(r1.ok, true, JSON.stringify(r1.result.issues));
  assert.equal(readSpecFile(work).conflicts[0].resolved, true);
  const r2 = await runCheck(work, { assumeDefaults: true });
  assert.equal(r2.ok, false);
  assert.ok(r2.result.issues.some((i) => i.code === 'CONF-002' && i.where.includes('Q-C01-V12_OUT')), JSON.stringify(r2.result.issues));
});

test('比较逻辑：不一致时逐项列出；缺少 golden 文件时停下并说明', async () => {
  const got = { stopped: { step: 'spec', reason: 'check-failed' }, steps: [{ step: 'spec', ok: false }], lastIssues: [{ code: 'SPEC-C04', level: 'error' }], spec: { questions: [] }, state: { done: false } };
  const c = compare({ stop_at: 'confirm', passed: ['spec'], errors_include: ['SPEC-C01'], questions_include: ['Q1'], done: false }, got);
  assert.deepEqual(c.map((x) => x.ok), [false, false, false, false, true]);
  assert.match(c[2].actual, /没有（实际：SPEC-C04）/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cases-'));
  const cdir = path.join(dir, '09-no-golden');
  fs.mkdirSync(path.join(cdir, 'golden'), { recursive: true });
  fs.writeFileSync(path.join(cdir, 'wish.txt'), '做一块板');
  fs.writeFileSync(path.join(cdir, 'expected.json'), JSON.stringify({ version: 1, replay: { stop_at: 'spec', reason: 'no-golden' } }));
  const r = await replayCase('09', { casesDir: dir });
  assert.equal(r.ok, true);
  assert.equal(r.stopped.text, 'golden 里没有 spec.json');
});

test('命令行：wish case run 01 --replay --json 停在第 8 步 build，与 expected.json 一致（退出码 0）', () => {
  const r = spawnSync(process.execPath, [path.join('bin', 'wish.js'), 'case', 'run', '01', '--replay', '--json'], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.stopped.step, 'build');
  assert.equal(j.ok, true);
});
