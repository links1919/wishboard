import { parseJson } from '../util/json.js';
import { openSheet } from '../sch/workspace.js';
import { home, recentBoards, remember, importBoard, uploadLimit, placeCtx } from './library.js';
import { checkPlaceDir, readPlacement } from './place.js';
import fs from 'node:fs';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { loadReviewState, resolveReviewDir, reviewStart } from '../route/review.js';
import { alive, ensureDir, locked, queue, read, save, boardFlag, formatMessage } from './events.js';

async function control(info, action) {
  if (!info || !alive(info.pid) || !Number.isInteger(info.port) || !/^[a-f0-9]{48}$/.test(info.admin)) return null;
  const origin = `http://127.0.0.1:${info.port}`;
  try {
    const response = await fetch(`${origin}/${action}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { Origin: origin, Authorization: `Bearer ${info.admin}` } });
    if (response.status === 410) return false; // 原理图改过，旧看板作废
    if (!response.ok) return null;
    const { url } = await response.json();
    return /^\/open\/[a-f0-9]{48}$/.test(url.slice(origin.length)) && url.startsWith(origin) ? url : null;
  } catch { return null; }
}

function launch(ctx) {
  return new Promise((resolve, reject) => {
    const fail = e => reject(/^(EPERM|EACCES)$/.test(e.code) ? Error('看板服务被沙箱或安全软件拦住了，没能启动。AI 请申请在沙箱外运行这条命令；也可以请用户双击“打开看板”') : e);
    let child;
    try { child = fork(new URL('./daemon.js', import.meta.url), [], { detached: true, stdio: 'ignore', windowsHide: true, execArgv: [] }); } catch (e) { return fail(e); }
    child.once('error', fail);
    child.once('exit', () => reject(Error('本机服务未能启动')));
    child.once('message', message => {
      child.unref();
      if (message.error) reject(Error(message.error));
      else resolve(message);
    });
    child.send(ctx);
  });
}

async function prepare({ workDir, reviewDir, placeDir, schDir }) {
  if (schDir) return;
  if (placeDir) {
    checkPlaceDir(placeDir);
    readPlacement(placeDir);
    return;
  }
  if (fs.existsSync(reviewDir) && !fs.lstatSync(reviewDir).isDirectory()) throw Error('不能使用复查目录链接');
  if (workDir && !fs.existsSync(path.join(reviewDir, 'review.json'))) {
    const design = read(path.join(workDir, 'design.json'));
    if (!design?.meta?.wishboard?.routing || !fs.existsSync(path.join(workDir, 'geometry.json'))) throw Error('请先完成第 7 步布线，再打开看板');
    await reviewStart({ work: workDir, keep: true });
  }
  loadReviewState(reviewDir);
}

export async function runUi(action, options, io) {
  let ctx;
  if (action === 'import') {
    const [source] = options._;
    if (!source || !fs.statSync(source).isFile()) throw Error('请指定 .epro2 文件');
    if (fs.statSync(source).size > uploadLimit) throw Error('工程文件不能超过 50 MB');
    ctx = importBoard(path.basename(source), fs.readFileSync(source), options.name, undefined, source);
  } else if (options.place) {
    if (options.work || options.dir) throw Error('--place 不能和 --work、--dir 同时使用');
    ctx = placeCtx(options.place);
    if (action === 'start') checkPlaceDir(ctx.placeDir);
  } else if (options.work || options.dir) {
    const { reviewDir, workDir } = resolveReviewDir(options);
    ctx = { dir: path.join(workDir || reviewDir, 'ui'), workDir, reviewDir };
  } else ctx = { home: true, dir: home() };
  const { dir, reviewDir, workDir } = ctx;
  const file = path.join(dir, 'server.json');
  if (action === 'reply' || action === 'ask') {
    if (ctx.home || !options.request || !options.file) throw Error('请指定 --dir、--work 或 --place、--request 和 --file');
    if (fs.statSync(options.file).size > 65536) throw Error('回复文件过大');
    const { respond } = await import('./responses.js');
    await respond(ctx, action, options.request, parseJson(fs.readFileSync(options.file, 'utf8')));
    io.stdout(options.request + ' 已送回看板，请等待用户决定');
    return 0;
  }
  if (ctx.home && action === 'status') {
    const pending = recentBoards().filter(b => b.pending);
    io.stdout(pending.map(b => `${b.name} · 未回复 ${b.pending} 条 · ${boardFlag(b.ctx)}`).join('\n') || '所有板子都没有未回复的消息');
    return 0;
  }
  if (action === 'status' || action === 'stop') {
    if (!fs.existsSync(dir)) { io.stdout('服务未运行，暂无消息'); return 0; }
    ensureDir(dir);
    const online = await locked(file, async () => {
      const url = await control(read(file), action === 'stop' ? 'stop' : 'ping');
      if (action === 'stop' && url) fs.unlinkSync(file);
      return !!url;
    });
    if (action === 'stop') io.stdout(online ? '服务已停止，消息已保留' : '服务未运行');
    else {
      const pending = queue(dir).list().filter(m => ['request', 'taken'].includes(m.status));
      io.stdout([`服务${online ? '运行中' : '未运行'}，未回复 ${pending.length} 条`, ...pending.map(m => `${m.id} ${m.status === 'taken' ? 'AI 已收到' : '等待领取'}：${m.issues.map(i => i.text).join('；')}`)].join('\n'));
    }
    return 0;
  }
  if (!ctx.home && !fs.existsSync(ctx.placeDir || workDir || reviewDir)) throw Error('工作目录、复查目录或摆放目录不存在');
  if (action === 'wait') {
    const seconds = Number(options.timeout ?? 100);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 540) throw Error('--timeout 应为 0～540 秒');
    if (ctx.placeDir) checkPlaceDir(ctx.placeDir);
    else if (!fs.existsSync(dir)) loadReviewState(reviewDir);
    ensureDir(dir);
    const result = await queue(dir, home()).wait(seconds, ctx.home ? recentBoards : undefined);
    const sheet = result.board?.ctx.schDir;
    io.stdout(sheet ? [result.request, ...result.more].map(r => r.summary).join('\n') + `\n${result.board.name} · 原理图 · --board "${sheet}"\n用法见 docs/schematic.md：sch status 看现状，sch propose 交一版` : formatMessage(result, ctx));
    return 0;
  }
  const url = await startService(ctx);
  io.stdout(url);
  if (!options['no-open']) {
    const [cmd, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
    const browser = spawn(cmd, [...args, url], { stdio: 'ignore', detached: true, windowsHide: true });
    browser.on('error', () => io.stderr('请用浏览器打开上面的网址'));
    browser.unref();
  }
  return 0;
}

export async function startService(ctx) {
  const { dir } = ctx;
  const file = path.join(dir, 'server.json');
  if (ctx.schDir) openSheet(ctx.schDir);
  ensureDir(dir);
  const url = await locked(file, async () => {
    const previous = read(file);
    if (previous && alive(previous.pid)) {
      const existing = await control(previous, 'open');
      if (existing) return existing;
      if (existing === null) throw Error('原服务暂时没有响应，请稍后重试');
    }
    if (!ctx.home) await prepare(ctx);
    const info = await launch(ctx);
    save(file, info);
    return control(info, 'open');
  });
  if (!url) throw Error('无法连接本机服务');
  if (!ctx.home) remember(ctx);
  return url;
}
