// 命令行冒烟：init、status、next、check、level、schema 的退出码，以及 wish next 输出的每张步骤卡 ≤ 60 行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';
import { baseSpec, workWith, BLOCKS_FIXTURE } from './spec-helpers.js';
import { STEPS } from '../src/pipeline/steps.js';
import { isImplemented } from '../src/pipeline/runner.js';
import { cardPath, MAX_LINES } from '../src/pipeline/cards.js';

const run = (args, env = {}) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, ...env } });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wish-cli-pipe-'));
const readState = (work) => JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8'));
const writeState = (work, s) => fs.writeFileSync(path.join(work, 'state.json'), JSON.stringify(s, null, 2));

/** 把 work 的状态改成“当前在 stepId”。 */
function moveTo(work, stepId, patch = {}, top = {}) {
  const s = readState(work);
  let before = true;
  for (const st of STEPS) {
    if (st.id === stepId) before = false;
    if (s.steps[st.id].status === 'skipped') continue;
    s.steps[st.id].status = before ? 'passed' : 'pending';
  }
  Object.assign(s.steps[stepId], patch);
  Object.assign(s, top);
  s.files = {};
  writeState(work, s);
}

test('init：退出码 0；重复初始化、缺少愿望、未知档位、未知参数为 2', () => {
  const dir = tmp();
  const work = path.join(dir, 'w');
  const r = run(['init', '--work', work, '--wish', '做一块锂电池供电的 555 呼吸灯板']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已创建工作目录/);
  assert.match(r.stdout, /下一步：node .*next --work/);
  assert.equal(run(['init', '--work', work, '--wish', 'x']).status, 2);
  assert.equal(run(['init', '--work', path.join(dir, 'w2')]).status, 2);
  assert.equal(run(['init', '--work', path.join(dir, 'w3'), '--wish', 'x', '--level', 'L5']).status, 2);
  assert.equal(run(['init', '--work', path.join(dir, 'w4'), '--wish', 'x', '--bogus', '1']).status, 2);
  assert.equal(run(['init', '--wish', 'x']).status, 2);
  const wf = path.join(dir, 'wish.txt');
  fs.writeFileSync(wf, '﻿从文件读入的愿望\n');
  assert.equal(run(['init', '--work', path.join(dir, 'w5'), '--wish-file', wf, '--level', 'L1']).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'w5', 'wish.txt'), 'utf8'), '从文件读入的愿望\n');
  assert.equal(readState(path.join(dir, 'w5')).level, 'L1');
  assert.equal(run(['init', '--work', path.join(dir, 'w6'), '--wish-file', path.join(dir, 'none.txt')]).status, 2);
});

test('status：文本和 --json 退出码 0；不是工作目录时为 2', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', 'x']);
  const t = run(['status', '--work', work]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /当前：第 1 步 spec/);
  assert.match(t.stdout, /compose .*已实现/);
  assert.match(t.stdout, /build .*已实现（需要客户端）/);
  const j = JSON.parse(run(['status', '--work', work, '--json']).stdout);
  assert.equal(j.current, 'spec');
  assert.equal(j.steps.length, 10);
  assert.deepEqual([j.steps.find((s) => s.id === 'build').implemented, j.steps.find((s) => s.id === 'build').needsClient], [true, true]);
  assert.equal(run(['status', '--work', tmp()]).status, 2);
  assert.equal(run(['status']).status, 2);
});

test('status 只读：没有变化时 state.json 一个字节都不动；文件被改过只显示，提示用 check 记录', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', 'x']);
  const f = path.join(work, 'state.json');
  const orig = fs.readFileSync(f);
  // 把 updated_at 改成一个过去的时间：status 要是又写了一遍，时间会变
  const s0 = readState(work);
  s0.updated_at = '2020-01-01T00:00:00.000Z';
  writeState(work, s0);
  const before = fs.readFileSync(f);
  assert.notDeepEqual(before, orig);
  const t = run(['status', '--work', work]);
  assert.equal(t.status, 0, t.stderr);
  assert.doesNotMatch(t.stdout, /还没有写进 state.json/);
  const j = JSON.parse(run(['status', '--work', work, '--json']).stdout);
  assert.equal(j.pendingChanges, false);
  assert.deepEqual(fs.readFileSync(f), before);
  // spec 通过后 spec.json 被改过：reconcile 有变化，status 照样不写，并提示 check
  fs.writeFileSync(path.join(work, 'spec.json'), '{"a":1}');
  const s1 = readState(work);
  s1.steps.spec.status = 'passed';
  s1.steps.confirm.status = 'passed';
  s1.files = { 'spec.json': { hash: 'sha-old', by: 'spec', at: s1.updated_at } };
  writeState(work, s1);
  const dirty = fs.readFileSync(f);
  const t2 = run(['status', '--work', work]);
  assert.equal(t2.status, 0, t2.stderr);
  assert.match(t2.stdout, /spec.json 在通过检查后被改过/);
  assert.match(t2.stdout, /还没有写进 state.json.*check/);
  assert.equal(JSON.parse(run(['status', '--work', work, '--json']).stdout).pendingChanges, true);
  assert.deepEqual(fs.readFileSync(f), dirty);
  fs.rmSync(path.dirname(work), { recursive: true, force: true });
});

test('next：退出码 0，输出当前步骤卡；不是工作目录时为 2', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', '做一块呼吸灯']);
  const r = run(['next', '--work', work]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^WishBoard 第 1\/10 步：spec/);
  assert.match(r.stdout, /用户原话：做一块呼吸灯/);
  assert.doesNotMatch(r.stdout, /\{\{/, '占位符都要替换掉');
  assert.equal(run(['next', '--work', tmp()]).status, 2);
});

test('每个步骤都有步骤卡；wish next 输出的每张卡 ≤ 60 行（含最坏情况的头部）', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', '做一块呼吸灯']);
  // confirm 卡会列出问题：放 40 个问题，检验截断
  const questions = Array.from({ length: 40 }, (_, i) => ({ id: `Q${i + 1}`, q: `问题 ${i + 1}？`, default: i }));
  fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify({ questions, answers: {}, assumptions: [] }));
  for (const st of STEPS) {
    assert.ok(fs.existsSync(cardPath(st.id)), `缺少步骤卡 ${st.id}.md`);
    const raw = fs.readFileSync(cardPath(st.id), 'utf8').split('\n').length;
    assert.ok(raw <= MAX_LINES, `${st.id}.md 有 ${raw} 行`);
    const worst = { failures: 3, attempts: 5, last: { ok: false, errors: 9, warnings: 1, codes: ['A-1', 'B-2'] }, stale_reason: 'spec.json 在通过检查后被改过' };
    const stale = { verify_stale: { at: '2026-12-07T00:00:00.000Z', files: ['spec.json', 'design.json', 'geometry.json', 'project/'] } };
    for (const [patch, top] of [[{}, {}], [worst, stale]]) {
      moveTo(work, st.id, patch, top);
      const r = run(['next', '--work', work]);
      assert.equal(r.status, 0, r.stderr);
      const lines = r.stdout.replace(/\n$/, '').split('\n');
      assert.ok(lines.length <= MAX_LINES, `${st.id} 的步骤卡有 ${lines.length} 行：\n${r.stdout}`);
      assert.match(lines[0], new RegExp(`第 ${st.n}/10 步：${st.id}`));
      if (st.id === 'confirm') assert.match(r.stdout, /待问用户的问题共 40 条/);
    }
  }
});

test('check：尚未实现的步骤退出码 2；不能跳到后面的步骤（2）；未知步骤（2）', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', 'x']);

  const todo = STEPS.find((s) => !isImplemented(s.id));
  if (todo) {
    moveTo(work, todo.id);
    const r = run(['check', '--work', work]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(`第 ${todo.n} 步 ${todo.id} 尚未实现`));
  } else assert.deepEqual(STEPS.filter((s) => !isImplemented(s.id)), []);
  assert.equal(run(['check', '--work', work, '--step', 'export']).status, 2);
  assert.equal(run(['check', '--work', work, '--step', 'nope']).status, 2);
});

test('level：退出码 0 并跳过 floorplan，--reason 记进历史；非法档位为 2', () => {
  const work = path.join(tmp(), 'w');
  run(['init', '--work', work, '--wish', 'x']);
  const r = run(['level', '--work', work, 'L1', '--reason', '连续写错 JSON']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /L2 → L1/);
  assert.equal(readState(work).steps.floorplan.status, 'skipped');
  const h = readState(work).history.at(-1);
  assert.deepEqual([h.event, h.from, h.to, h.reason], ['level', 'L2', 'L1', '连续写错 JSON']);
  assert.ok(!Number.isNaN(Date.parse(h.at)));
  assert.equal(run(['level', '--work', work, 'L7']).status, 2);
  assert.equal(run(['level', '--work', work]).status, 2);
});

test('schema：floorplan、routes 定稿格式退出码 0；未知格式或缺参数为 2', () => {
  const r = run(['schema', 'floorplan']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\* blocks\.<名字>\.x/);
  assert.match(r.stdout, /mounting\.screw/);
  assert.doesNotMatch(r.stdout, /草案/);
  const j = JSON.parse(run(['schema', 'routes', '--json']).stdout);
  assert.equal(j.properties.version.const, 1);
  assert.equal(run(['schema', 'nope']).status, 2);
  assert.equal(run(['schema']).status, 2);
});

test('compose（第 4 步）：已实现，步骤卡不再说“尚未实现”；测试块没有原理图和 PCB 模板，compose 不通过（1）并说明原因（COMP-B01）', async () => {
  const withBlocks = { WISH_BLOCKS_PATH: BLOCKS_FIXTURE };
  const work = await workWith(baseSpec());
  run(['check', '--work', work]);
  run(['check', '--work', work]);
  fs.writeFileSync(path.join(work, 'blocks.json'), JSON.stringify({ version: 1, instances: [
    { id: 'usb', block: 'test-usb5v-in', ports: { VBUS: 'VBUS', GND: 'GND' } },
    { id: 'osc', block: 'test-555-astable', params: { rb: '330k' }, ports: { VCC: 'VBUS', OUT: 'NC', GND: 'GND' } }
  ] }));
  const a = run(['check', '--work', work], withBlocks);
  assert.equal(a.status, 0, a.stdout);
  const nx = run(['next', '--work', work]);
  assert.match(nx.stdout, /第 4\/10 步：compose/);
  assert.doesNotMatch(nx.stdout, /尚未实现/);
  const c = run(['check', '--work', work], withBlocks);
  assert.equal(c.status, 1, c.stdout + c.stderr);
  assert.match(c.stdout, /COMP-B01/);
  assert.match(c.stdout, /仅测试用的块/);
});
