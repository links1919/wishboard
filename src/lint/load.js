// 读取 lint 的输入文件。只读，不修改任何输入。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 输入错误：文件缺失、JSON 解析失败、参数不合法。命令行以退出码 2 结束。 */
export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_RULES = path.join(PACKAGE_ROOT, 'skills', 'wishboard-layout', 'rules.json');

export function readJson(file, what) {
  if (!file) throw new InputError(`缺少 ${what} 文件路径`);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new InputError(`无法读取 ${what}：${file}（${e.code || e.message}）`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new InputError(`${what} 不是合法的 JSON：${file}（${e.message}）`);
  }
}

export function loadDesign(file) {
  const d = readJson(file, 'design.json');
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new InputError(`design.json 顶层必须是对象：${file}`);
  if (!Array.isArray(d.parts)) throw new InputError(`design.json 缺少 parts 数组：${file}`);
  return d;
}

export function loadGeometry(file) {
  const g = readJson(file, 'geometry');
  if (!g || typeof g !== 'object' || !Array.isArray(g.footprints)) {
    throw new InputError(`geometry 文件缺少 footprints 数组（应为 build.js --geometry 的输出）：${file}`);
  }
  if (g.units && g.units.pcb && g.units.pcb !== 'mil') {
    throw new InputError(`geometry 的 PCB 单位是 ${g.units.pcb}，lint 只支持 mil：${file}`);
  }
  return g;
}

export function loadRules(file) {
  const r = readJson(file, 'rules.json');
  if (!r || !Array.isArray(r.rules)) throw new InputError(`rules.json 缺少 rules 数组：${file}`);
  const seen = new Set();
  for (const rule of r.rules) {
    if (!rule || !rule.id) throw new InputError(`rules.json 中有规则缺少 id：${file}`);
    if (seen.has(rule.id)) throw new InputError(`rules.json 中规则 ID 重复：${rule.id}`);
    seen.add(rule.id);
  }
  return r;
}

/** 报告中显示的路径：统一用正斜杠，尽量相对当前目录，保证在 Windows 和 Linux 上输出一致。 */
export function displayPath(file) {
  if (!file) return null;
  const rel = path.relative(process.cwd(), path.resolve(file));
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.resolve(file);
  return shown.split(path.sep).join('/');
}
