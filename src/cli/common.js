// 各子命令共用的小工具：版本号、写文件、显示给模型看的命令前缀。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, InputError } from '../lint/load.js';

export function version() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

export function writeOut(file, text) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** 步骤卡和提示里使用的命令前缀：在仓库根目录运行时是 `node bin/wish.js`，否则给出 wish.js 的绝对路径。 */
export function wishCmd() {
  const bin = path.join(PACKAGE_ROOT, 'bin', 'wish.js');
  const rel = path.relative(process.cwd(), bin);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : bin;
  const p = shown.split(path.sep).join('/');
  return `node ${/\s/.test(p) ? `"${p}"` : p}`;
}

/** 命令里显示的路径：有空格时加引号，统一正斜杠。 */
export function quotePath(p) {
  const s = String(p).split(path.sep).join('/');
  return /\s/.test(s) ? `"${s}"` : s;
}

export function requireWork(a) {
  if (!a.work) throw new InputError('需要 --work <工作目录>');
  return path.resolve(a.work);
}
