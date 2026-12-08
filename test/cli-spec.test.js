// 命令行冒烟：check 的 spec、confirm、architecture 三步，以及 schema、blocks 两个子命令的退出码 0、1、2。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';
import { baseSpec, workWith, readSpecFile, BLOCKS_FIXTURE } from './spec-helpers.js';
import { blocked as archBlocked } from '../src/pipeline/impl/architecture.js';
import { renderNext } from '../src/pipeline/cards.js';
import { loadState } from '../src/pipeline/state.js';

const run = (args, env = {}) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, ...env } });
const withBlocks = { WISH_BLOCKS_PATH: BLOCKS_FIXTURE };

test('check spec：通过为 0；矛盾为 1 并写回问题；spec.json 不是合法 JSON 为 1（报行列）；不是工作目录为 2', async () => {
  const work = await workWith(baseSpec());
  const ok = run(['check', '--work', work]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /结论：通过/);
  assert.match(ok.stdout, /下一步：第 2 步 confirm。运行 node .*next --work/);

  const bad = baseSpec({ constraints: [{ id: 'C1', kind: 'no-boost', text: '不许升压', locked: true }] });
  bad.power.rails.push({ name: 'V12', v_min: 11.4, v_max: 12.6, source: 'VBUS', via: 'direct' });
  const w2 = await workWith(bad);
  const r = run(['check', '--work', w2]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /✗ E1 \[SPEC-C01\]/);
  assert.ok(readSpecFile(w2).questions.some((q) => q.id === 'Q-C01-V12'));

  const w3 = await workWith(null);
  fs.writeFileSync(path.join(w3, 'spec.json'), '{\n  "version": 1,\n  "wish": "x"\n  "product": {}\n}');
  const p = run(['check', '--work', w3]);
  assert.equal(p.status, 1);
  assert.match(p.stdout, /SPEC-F02/);
  assert.match(p.stdout, /第 4 行/);
  assert.equal(run(['check', '--work', path.join(w3, 'none')]).status, 2);
});

test('check confirm：未回答为 1；--assume-defaults 为 0；--step 指向后面的步骤为 2', async () => {
  const s = baseSpec({ questions: [{ id: 'Q1', q: '颜色？', default: '白色' }] });
  const work = await workWith(s);
  assert.equal(run(['check', '--work', work]).status, 0);
  const r1 = run(['check', '--work', work]);
  assert.equal(r1.status, 1);
  assert.match(r1.stdout, /CONF-001/);
  assert.match(r1.stdout, /--assume-defaults/);
  assert.equal(run(['check', '--work', work, '--step', 'architecture']).status, 2);
  const r2 = run(['check', '--work', work, '--assume-defaults']);
  assert.equal(r2.status, 0, r2.stdout);
  assert.equal(readSpecFile(work).assumptions[0].id, 'A-Q1');
});

test('check architecture：WISH_BLOCKS_PATH 指向测试块时可以通过（0）；指标不达标为 1；通过后进入第 4 步 compose', async () => {
  const work = await workWith(baseSpec());
  run(['check', '--work', work]);
  run(['check', '--work', work]);
  const inst = (rb) => ({ version: 1, instances: [
    { id: 'usb', block: 'test-usb5v-in', ports: { VBUS: 'VBUS', GND: 'GND' } },
    { id: 'osc', block: 'test-555-astable', params: { rb }, ports: { VCC: 'VBUS', OUT: 'NC', GND: 'GND' } }
  ] });
  fs.writeFileSync(path.join(work, 'blocks.json'), JSON.stringify(inst('100k')));
  const r1 = run(['check', '--work', work], withBlocks);
  assert.equal(r1.status, 1);
  assert.match(r1.stdout, /ARCH-M01/);
  fs.writeFileSync(path.join(work, 'blocks.json'), JSON.stringify(inst('330k')));
  const r2 = run(['check', '--work', work], withBlocks);
  assert.equal(r2.status, 0, r2.stdout);
  const nx = run(['next', '--work', work]);
  assert.equal(nx.status, 0);
  assert.match(nx.stdout, /第 4\/10 步：compose/);
});

test('schema：spec、blocks、block 的字段表与 --json 退出码 0；未知格式名、缺参数为 2', () => {
  const t = run(['schema', 'spec']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /power\.rails\[\]\.v_max/);
  assert.equal(JSON.parse(run(['schema', 'blocks', '--json']).stdout).properties.version.const, 1);
  assert.equal(run(['schema', 'block']).status, 0);
  assert.equal(run(['schema', 'specs']).status, 2);
  assert.equal(run(['schema']).status, 2);
});

test('blocks：list、show、--json 退出码 0；块不存在、未知子命令为 2；仓库自带 7 个功能块', () => {
  const l = run(['blocks', 'list'], withBlocks);
  assert.equal(l.status, 0, l.stderr);
  assert.match(l.stdout, /test-555-astable　.*（仅测试用）/);
  const s = run(['blocks', 'show', 'test-555-astable'], withBlocks);
  assert.equal(s.status, 0);
  assert.match(s.stdout, /实例模板/);
  const tmpl = JSON.parse(s.stdout.split('\n').find((x) => x.startsWith('{"id"')));
  assert.deepEqual(tmpl, { id: 'osc', block: 'test-555-astable', params: {}, ports: { VCC: 'VCC', OUT: 'OUT', GND: 'GND' } });
  assert.equal(JSON.parse(run(['blocks', 'show', 'test-usb5v-in', '--json'], withBlocks).stdout).id, 'test-usb5v-in');
  const miss = run(['blocks', 'show', '555'], withBlocks);
  assert.equal(miss.status, 2);
  assert.match(miss.stderr, /是不是想写 test-555-astable/);
  assert.equal(run(['blocks', 'remove'], withBlocks).status, 2);
  const repo = run(['blocks', 'list'], { WISH_BLOCKS_PATH: '' });
  assert.equal(repo.status, 0);
  assert.match(repo.stdout, /功能块 7 个/);
  for (const id of ['usbc-sink-5v', 'tp4056-charger', 'li-ion-protect-dw01a', 'slide-switch-power', 'astable-555-cmos', 'led-breathing-driver', 'mounting-holes']) assert.match(repo.stdout, new RegExp(`- ${id}　`));
});

test('next：第 3 步时功能块库是空的，步骤卡让模型停下；有块时不停', async () => {
  const work = await workWith(baseSpec());
  run(['check', '--work', work]);
  run(['check', '--work', work]);
  // 仓库自带块目录总在查找路径里，库为空只能在实现层面构造：blocked() 只看给定的目录
  const why = archBlocked({ work, blockDirs: [fs.mkdtempSync(path.join(os.tmpdir(), 'wish-empty-'))] });
  assert.match(why, /功能块库是空的/);
  assert.match(renderNext(work, loadState(work), { implemented: () => true, blocked: why }), /现在停下：功能块库是空的/);
  const ok = run(['next', '--work', work], withBlocks);
  assert.doesNotMatch(ok.stdout, /现在停下/);
  assert.match(ok.stdout, /做完后运行：node .*check --work/);
});
