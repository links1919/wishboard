// 每个子命令（以及 calc 的每一种计算）都支持 --help 和 -h：退出码 0，≤ 30 行，有用法和例子；
// 帮助里的例子真的能运行（退出码不是 2）。例子里的 work/… 换成临时目录，test/… 换成仓库里的绝对路径。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { main, loadCommands } from '../src/cli/main.js';
import { HELP_MAX_LINES } from '../src/cli/help.js';

function capture() {
  const out = [];
  const err = [];
  return { io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, out: () => out.join('\n'), err: () => err.join('\n') };
}

async function wish(argv) {
  const c = capture();
  const code = await main(argv, c.io);
  return { code, stdout: c.out(), stderr: c.err() };
}

/** 把一行例子拆成参数（支持双引号）。 */
function split(line) {
  const parts = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) parts.push(m[1] !== undefined ? m[1] : m[2]);
  return parts;
}

function examplesOf(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith('例子'));
  if (i < 0) return [];
  const ex = [];
  for (const l of lines.slice(i + 1)) {
    if (!l.startsWith('  ')) break;
    ex.push(l.trim());
  }
  return ex;
}

/** 全部帮助入口：[子命令, --help]，以及带 helpTopics 的命令的 [子命令, 种类, --help]。 */
async function helpTargets() {
  const targets = [];
  for (const c of await loadCommands()) {
    targets.push([c.name]);
    for (const t of c.helpTopics || []) targets.push([c.name, t]);
  }
  return targets;
}

test('每个子命令的 --help 和 -h：退出码 0，≤ 30 行，有用法和可以直接运行的例子', async () => {
  const targets = await helpTargets();
  assert.ok(targets.length >= 7, `至少有 init、status、next、check、level、schema、lint-pcb…，实际 ${targets.length}`);
  for (const t of targets) {
    for (const flag of ['--help', '-h']) {
      const r = await wish([...t, flag]);
      const label = `${t.join(' ')} ${flag}`;
      assert.equal(r.code, 0, `${label}\n${r.stderr}`);
      const lines = r.stdout.split('\n');
      assert.ok(lines.length <= HELP_MAX_LINES, `${label}：${lines.length} 行`);
      assert.match(r.stdout, /^用法：$/m, label);
      const ex = examplesOf(r.stdout);
      assert.ok(ex.length >= 1, `${label} 没有例子`);
      for (const e of ex) assert.ok(e.startsWith(`node bin/wish.js ${t.join(' ')} `), `${label} 的例子要从 node bin/wish.js ${t.join(' ')} 开始：${e}`);
    }
  }
  // 帮助参数放在其他参数后面也认（模型常这样写），wish help <子命令> 同样可用。
  assert.equal((await wish(['check', '--work', 'x', '--help'])).code, 0);
  const viaHelp = await wish(['help', 'check']);
  assert.equal(viaHelp.code, 0);
  assert.equal(viaHelp.stdout, (await wish(['check', '--help'])).stdout);
  assert.equal((await wish(['help', 'nope'])).code, 2);
});

test('帮助里的例子都能运行（退出码 0 或 1；2 只允许是“步骤尚未实现”，不能是参数错误）',async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-help-'));
  const fix = (tok) => (tok.startsWith('work/') ? path.join(dir, tok.slice(5)) : tok.startsWith('test/') ? path.join(REPO_ROOT, tok) : tok);
  for (const t of await helpTargets()) {
    const r = await wish([...t, '--help']);
    for (const e of examplesOf(r.stdout)) {
      const argv = split(e).slice(2).map(fix);
      const res = await wish(argv);
      // 参数都对时，退出码只能是 0、1，或者 2 且原因是步骤或格式文件还没有（“尚未实现”“还不存在”），不是参数错误
      const ok = res.code === 0 || res.code === 1 || (res.code === 2 && /尚未实现|还不存在/.test(res.stderr));
      assert.ok(ok, `${e}\n退出码 ${res.code}\n${res.stderr}`);
    }
  }
});
