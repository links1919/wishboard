// 找嘉立创EDA 专业版的程序。只看文件在不在，不启动它。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const names = ['lceda-pro', 'easyeda-pro'];

// 安装时可以改目录，默认位置和 PATH 都找不到时问注册表。
function registered() {
  const dirs = [];
  for (const root of ['HKCU', 'HKLM']) {
    try {
      const out = execFileSync('reg.exe', ['query', `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, '/s', '/v', 'InstallLocation'],
        { windowsHide: true, encoding: 'latin1', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
      // 目录里可能有中文，控制台编码不定，所以只取出子键，再用 PowerShell 读准确的值。
      for (const block of out.split(/\r?\n\r?\n/)) if (names.some((n) => block.toLowerCase().includes(n))) dirs.push(block.split(/\r?\n/).find((l) => l.startsWith('HKEY')));
    } catch { /* 没有这个键 */ }
  }
  return dirs.filter(Boolean).flatMap((key) => {
    try {
      const code = `[Console]::OutputEncoding=[Text.Encoding]::UTF8;(Get-ItemProperty -LiteralPath 'Registry::${key.trim().replaceAll("'", "''")}').InstallLocation`;
      return [execFileSync('powershell.exe', ['-NoProfile', '-Command', code], { windowsHide: true, encoding: 'utf8', timeout: 20000 }).trim()];
    } catch { return []; }
  });
}

/** @returns {string|null} 可执行文件的完整路径 */
export function findClient(env = process.env, { platform = process.platform, home = os.homedir(), registry = registered } = {}) {
  const win = platform === 'win32', isFile = (f) => { try { return path.isAbsolute(f) && fs.statSync(f).isFile(); } catch { return false; } };
  const files = [env.LCEDA_PRO_CLI, env.EASYEDA_PRO_CLI];
  const dirs = (env.PATH || env.Path || '').split(path.delimiter);
  if (win) {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean)) dirs.push(...names.map((n) => path.join(base, n)));
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', path.join(home, '.local/bin'), ...names.map((n) => `/opt/${n}`));
    for (const base of ['/Applications', path.join(home, 'Applications')]) dirs.push(...names.map((n) => path.join(base, `${n}.app/Contents/MacOS`)));
  }
  const inDirs = (list) => list.filter(Boolean).flatMap((d) => names.map((n) => path.join(d, n + (win ? '.exe' : ''))));
  return [...files.filter(Boolean), ...inDirs(dirs)].find(isFile) ?? (win ? inDirs(registry()).find(isFile) : null) ?? null;
}
