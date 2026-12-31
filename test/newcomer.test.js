// 第一次来的人会走到的路：双击入口、自查、找客户端、连 AI、记住选择、出错重试。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT } from './helpers.js';
import { findClient } from '../src/client/find.js';
import { connect, modeOf, SILENT_TEXT } from '../src/client/index.js';
import { bridgeSkill, BUNDLED } from '../src/verify/official.js';
import { doctor } from '../src/doctor.js';
import { lines } from '../src/cli/commands/doctor.js';
import { AI, program } from '../src/ui/ai-process.js';
import { home, library, newSheet } from '../src/ui/library.js';
import { listen } from '../src/ui/server.js';
import { read, save } from '../src/util/atomic.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-new-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
function setEnv(t, values) {
  const old = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  const put = v => { for (const [k, s] of Object.entries(v)) if (s == null) delete process.env[k]; else process.env[k] = s; };
  put(values);
  t.after(() => put(old));
}

test('双击入口：cmd 全是 CRLF，中文前先切编码重跑，不用 goto；command 是 LF', () => {
  const cmd = fs.readFileSync(path.join(REPO_ROOT, '打开看板.cmd'), 'utf8');
  assert.doesNotMatch(cmd, /[^\r]\n/);
  assert.doesNotMatch(cmd, /^\s*goto/m);
  assert.doesNotMatch(cmd.slice(0, cmd.indexOf('exit /b')), /[^\x00-\x7f]/); // 切编码重跑之前只能有英文，否则 cmd 读错位
  assert.match(cmd, /chcp 65001[^]*cmd \/d \/s \/c \^""%~f0" %\*\^"/);
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, '打开看板.command'), 'utf8'), /\r/);
  assert.match(fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8'), /^\*\.cmd text eol=crlf\r?\n\*\.command text eol=lf/m);
});

test('仓库就放在用户目录的 WishBoard 里：板子自动另放一处', t => {
  const user = temp(t), repo = path.join(user, 'WishBoard');
  fs.mkdirSync(path.join(user, '别处'));
  setEnv(t, { WISHBOARD_HOME: null, USERPROFILE: user, HOME: user });
  assert.equal(home(path.join(user, '别处')), repo); // 平时就放这里
  fs.writeFileSync(path.join(repo, 'package.json'), '{}');
  assert.equal(home(repo), repo + '-data');
  process.env.WISHBOARD_HOME = path.join(repo, 'x');
  assert.throws(() => home(repo), /仓库外/);
});

test('找嘉立创EDA：先看指定的，再看 PATH、默认目录，最后问注册表', t => {
  const dir = temp(t), put = (...p) => { const f = path.join(dir, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
  const other = put('别处', 'lceda-pro.exe'), usual = put('Programs', 'lceda-pro', 'lceda-pro.exe'), own = put('own.exe');
  const find = (env, registry = () => []) => findClient(env, { platform: 'win32', home: dir, registry });
  assert.equal(find({ PATH: '' }), null);
  assert.equal(find({ PATH: '' }, () => [path.dirname(other)]), other);
  assert.equal(find({ PATH: '', LOCALAPPDATA: dir }, () => assert.fail('不用问注册表')), usual);
  assert.equal(find({ PATH: path.dirname(other), LOCALAPPDATA: dir }), other);
  assert.equal(find({ PATH: path.dirname(other), LCEDA_PRO_CLI: own }), own);
  assert.deepEqual(['ONLINE', 'half_offline', 'OFFLINE', undefined].map(mode => modeOf({ value: { mode } })), ['online', 'half', 'offline', null]);
});

test('嘉立创EDA 装了但没回应：叫人打开它，不叫人重新下载', async t => {
  setEnv(t, { WISH_NO_CLIENT: null, WISH_EPRJ3_DIR: null, LCEDA_PRO_CLI: process.execPath }); // 有程序，但不会按客户端回话
  assert.equal(connect({ logDir: temp(t) }).reason, SILENT_TEXT);
  const { items: [client] } = await doctor('client');
  assert.match([client.text, client.fix].join('。'), /没有回应。把它打开/);
  assert.ok(!client.url);
});

test('自带的官方脚本齐全，只有指定了完整目录才换掉', t => {
  assert.equal(bridgeSkill({}).dir, BUNDLED);
  assert.equal(bridgeSkill({ WISH_EPRJ3_DIR: temp(t) }).dir, BUNDLED);
  assert.match(fs.readFileSync(path.join(BUNDLED, 'LICENSE'), 'utf8'), /MIT/);
  const notice = fs.readFileSync(path.join(REPO_ROOT, 'NOTICE'), 'utf8');
  assert.ok(notice.includes(bridgeSkill({}).version));
  for (const f of fs.readdirSync(path.join(BUNDLED, 'scripts'), { recursive: true }).filter(f => f.endsWith('.js'))) assert.ok(notice.includes(path.basename(f)), f);
});

test('自查说人话：缺哪个、去哪装；有一个 AI 就够；缺客户端不算失败', () => {
  const item = (id, ok, more) => ({ id, ok, text: id, ...more });
  const items = [item('node', true), item('data', true), item('codex', false, { text: '没找到 Codex', fix: '去安装', url: AI.codex.url }), item('claude', true),
    item('client', false, { text: '没找到嘉立创EDA', fix: '去下载安装', url: 'https://lceda.cn/page/download', lost: 'AI 取不到器件' }), item('net', true)];
  const text = lines({ ok: true, items }).join('\n');
  assert.match(text, /不用管\] 没找到 Codex[^]*缺\] 没找到嘉立创EDA。去下载安装：https:\/\/lceda[^\n]*取不到器件[^]*看板能打开，AI 能用/);
  items[3] = item('claude', false, { text: 'Claude Code 还没登录', fix: '登录后重新检查' });
  assert.match(lines({ ok: true, items }).join('\n'), /缺\] 没找到 Codex。去安装：https:\/\/openai[^]*先装好并登录/);
});

test('没装 AI：说清是哪个、去哪装，填错路径另说', t => {
  const dir = temp(t);
  setEnv(t, { PATH: '', APPDATA: dir, LOCALAPPDATA: dir, USERPROFILE: dir, HOME: dir });
  assert.throws(() => program({ provider: 'claude' }), /找不到 Claude Code。先到 https:\/\/claude\.com/);
  assert.throws(() => program({ provider: 'claude', executable: path.join(dir, '没有.exe') }), /填的路径/);
  // 只装了编辑器扩展也能用，取最新一版。
  const exe = 'claude' + (process.platform === 'win32' ? '.exe' : ''), at = v => path.join(dir, '.vscode/extensions/anthropic.claude-code-' + v, 'resources/native-binary', exe);
  for (const v of ['2.1.9', '2.1.20']) { fs.mkdirSync(path.dirname(at(v)), { recursive: true }); fs.writeFileSync(at(v), ''); }
  assert.equal(program({ provider: 'claude' }).file, at('2.1.20'));
});

async function serve(t, ctx, runner) {
  fs.mkdirSync(ctx.dir, { recursive: true });
  const { server, info } = await listen(ctx, { runner }), origin = 'http://127.0.0.1:' + info.port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { url } = await (await fetch(origin + '/open', { method: 'POST', headers: { Origin: origin, Authorization: 'Bearer ' + info.admin } })).json();
  const base = origin + (await fetch(url, { redirect: 'manual' })).headers.get('location');
  return async (route, body) => {
    const res = await fetch(base + route, body && { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data;
  };
}
test('看板正读着文件时，AI 那边存盘会等一下再换，不报错', t => {
  const file = path.join(temp(t), 'a.json'), real = fs.renameSync;
  let busy = 3;
  t.mock.method(fs, 'renameSync', (a, b) => { if (busy-- > 0) throw Object.assign(Error('占用'), { code: 'EPERM' }); return real(a, b); });
  save(file, { a: 1 });
  assert.deepEqual([read(file), fs.readdirSync(path.dirname(file))], [{ a: 1 }, ['a.json']]);
});
test('第一次选了用谁，以后新建直接开工；首页能换；出错点重试从断的地方接着做', async t => {
  setEnv(t, { WISHBOARD_HOME: path.join(temp(t), 'home') });
  const asked = [];
  let broken = true;
  const runner = async (config, dir, prompt) => {
    asked.push([config.provider, prompt]);
    if (broken) throw Error('AI 未能完成');
    return { answer: '好了' };
  };
  const call = await serve(t, newSheet('小板', '亮灯'), runner);
  assert.equal(library().ai, undefined);
  assert.equal((await call('live', { action: 'again' })).first, true); // 还没选过，页面弹窗口
  const settled = async () => { for (let i = 0; i < 100; i++) { const { live } = await call('state'); if (!live.busy && !live.queued) return live; await sleep(30); } assert.fail('没停下'); };
  await call('live', { action: 'connect', provider: 'claude', executable: process.execPath, mode: 'key' });
  assert.match((await settled()).error, /未能完成/);
  assert.equal(library().ai, 'claude');
  broken = false;
  await call('live', { action: 'again' });
  assert.ok(!(await settled()).error);
  assert.equal(asked.length, 2);
  assert.match(asked[1][1], /按需求画原理图/);
  // 新的一块板：不用再选。
  const next = await serve(t, newSheet('第二块', '亮两个灯'), runner);
  const s = await next('live', { action: 'again' });
  assert.deepEqual([s.first, s.provider, s.mode], [undefined, 'claude', 'key']);
  const main = await serve(t, { home: true, dir: home() }, runner);
  await main('ai', { provider: 'codex' });
  assert.equal((await main('list')).ai, 'codex');
  await assert.rejects(main('ai', { provider: 'x' }), /未知/);
});
