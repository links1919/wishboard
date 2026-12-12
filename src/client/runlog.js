// 命令日志（任务 04）：每条客户端命令记一份 logs/NNN-<标签>.txt，并在 logs/index.md 里追加一行。
// 思路来自基线 runs/2026-12-06_opus-5.5_555/tools/rl.sh，用 Node 重写，跨平台（Windows、Linux、macOS 一样）。
//
// 日志文件格式（与 rl.sh 相同的头尾，多记了耗时和 stderr 分段）：
//   $ <命令行>
//   # cwd: <工作目录>
//   # start: <本地时间>
//   <标准输出>
//   # stderr:            ← 只有 stderr 非空时才有这一段
//   <标准错误>
//   # exit: <退出码>  end: <本地时间>  elapsed: <秒> s
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pad2 = (n) => String(n).padStart(2, '0');
/** 本地时间 YYYY-MM-DD HH:MM:SS（与 rl.sh 的 date '+%Y-%m-%d %H:%M:%S' 一致）。 */
export function localTime(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 命令行里的参数：含空格或特殊字符时加单引号，路径统一正斜杠，方便复制。 */
export function quoteArg(a) {
  const s = String(a);
  if (/^[\w@%+=:,./\\-]+$/u.test(s)) return s.split('\\').join('/');
  return `'${s.split('\\').join('/').replace(/'/g, `'\\''`)}'`;
}

export function commandLine(cmd, args) {
  return [cmd, ...args].map(quoteArg).join(' ');
}

const safeTag = (t) => String(t || 'cmd').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'cmd';

/** 下一个编号：已有 NNN-*.txt 的最大编号 + 1。 */
export function nextNumber(dir) {
  if (!fs.existsSync(dir)) return 1;
  let max = 0;
  for (const f of fs.readdirSync(dir)) {
    const m = /^(\d{3,})-/.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

const INDEX_HEAD = '| # | 标签 | 退出码 | 开始 | 耗时 | 日志 |\n|---|---|---|---|---|---|\n';

/**
 * 一个日志目录。`run()` 运行命令并记录；`note()` 只记一条说明（例如“找不到客户端，跳过”）。
 * @param {string} dir logs 目录
 * @param {{spawn?: Function, clock?: () => Date}} [o] 测试用：替换 spawnSync 和时钟
 */
export function createRunLog(dir, { spawn = spawnSync, clock = () => new Date() } = {}) {
  const ensure = () => {
    fs.mkdirSync(dir, { recursive: true });
    const idx = path.join(dir, 'index.md');
    if (!fs.existsSync(idx)) fs.writeFileSync(idx, `# 命令日志\n\n${INDEX_HEAD}`, 'utf8');
    return idx;
  };
  const append = (row) => fs.appendFileSync(ensure(), row, 'utf8');

  /**
   * @param {string} tag 标签，例如 build、pour-gnd
   * @param {string} cmd 可执行文件（通常是 process.execPath）
   * @param {string[]} args
   * @param {{cwd?: string, timeout?: number, shown?: string}} [o] shown：日志里显示的命令名（默认 node）
   * @returns {{n: string, file: string, exit: number|null, stdout: string, stderr: string, elapsed: number, timedOut: boolean, error: string|null}}
   */
  const run = (tag, cmd, args, { cwd = process.cwd(), timeout = 900000, shown = null } = {}) => {
    ensure();
    const n = String(nextNumber(dir)).padStart(3, '0');
    const t = safeTag(tag);
    const file = path.join(dir, `${n}-${t}.txt`);
    const t0 = clock();
    const head = `$ ${commandLine(shown || (cmd === process.execPath ? 'node' : cmd), args)}\n# cwd: ${cwd.split(path.sep).join('/')}\n# start: ${localTime(t0)}\n`;
    fs.writeFileSync(file, head, 'utf8');
    const r = spawn(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    const t1 = clock();
    const stdout = r.stdout || '';
    const stderr = r.stderr || '';
    const timedOut = !!(r.error && /ETIMEDOUT/.test(String(r.error.code || r.error.message)));
    const exit = typeof r.status === 'number' ? r.status : null;
    const elapsed = Math.round((t1 - t0) / 100) / 10;
    let body = stdout;
    if (body && !body.endsWith('\n')) body += '\n';
    if (stderr.trim()) body += `# stderr:\n${stderr}${stderr.endsWith('\n') ? '' : '\n'}`;
    if (r.error) body += `# error: ${r.error.message}${timedOut ? `（超时 ${timeout} ms）` : ''}\n`;
    body += `# exit: ${exit === null ? 'null' : exit}  end: ${localTime(t1)}  elapsed: ${elapsed} s\n`;
    fs.appendFileSync(file, body, 'utf8');
    append(`| ${n} | ${t} | ${exit === null ? '—' : exit} | ${localTime(t0)} | ${elapsed} s | logs/${n}-${t}.txt |\n`);
    return { n, file, exit, stdout, stderr, elapsed, timedOut, error: r.error ? r.error.message : null };
  };

  /** 不运行命令，只记一条说明（编号照样递增）。 */
  const note = (tag, text) => {
    ensure();
    const n = String(nextNumber(dir)).padStart(3, '0');
    const t = safeTag(tag);
    const file = path.join(dir, `${n}-${t}.txt`);
    const at = localTime(clock());
    fs.writeFileSync(file, `# note\n# start: ${at}\n${text}\n# exit: —  end: ${at}  elapsed: 0 s\n`, 'utf8');
    append(`| ${n} | ${t} | — | ${at} | 0 s | logs/${n}-${t}.txt |\n`);
    return { n, file };
  };

  return { dir, run, note };
}

/** 读日志文件，去掉头尾的 # 行，取其中第一个完整 JSON（eda.js 输出的 { ok, value, error }）。 */
export function jsonFromOutput(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  // eda.js 只打印一个 JSON；在它前面可能有提示行。从第一个 { 开始，按括号配对找结尾（跳过字符串）
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = i; k < s.length; k += 1) {
    const ch = s[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(s.slice(i, k + 1)); } catch { return null; }
      }
    }
  }
  return null;
}
