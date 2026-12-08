// 第 4～7 步共用：从工作目录读 spec.json、blocks.json，重新合成（确定性），并找到 L1 用的板模板。
// expand 总是从 compose 的结果重新展开，所以这里每次都重新合成，而不是读已被 expand 改写过的 design.json；
// 已有 design.json 里的 refMap 一定沿用（任务 05 的增量修订要求位号稳定）。
import fs from 'node:fs';
import path from 'node:path';
import { issue } from './issues.js';
import { readJsonFile } from './files.js';
import { loadLibrary } from '../blocks/load.js';
import { compose } from '../compose/index.js';
import { loadBoard } from '../boards/index.js';
import { formatJson } from '../util/json.js';

export const libOpts = (ctx) => (ctx.blockDirs ? { dirs: ctx.blockDirs } : {});

/** 读工作目录里的 JSON；缺失或格式错误时返回 issue。 */
export function readWorkJson(work, name, { required = true, code = 'WORK-F01', fix = '' } = {}) {
  const r = readJsonFile(path.join(work, name));
  if (r.ok) return { data: r.data, issues: [] };
  if (r.missing) return { data: null, issues: required ? [issue(code, 'error', name, '文件不存在', fix || '先完成前面的步骤')] : [] };
  return { data: null, issues: [issue(code, 'error', `${name} 第 ${r.parse.line} 行第 ${r.parse.col} 列`, `不是合法的 JSON：${r.parse.msg}`, '检查这一行附近的逗号、括号和引号')] };
}

/** 已有 design.json 里的 refMap（没有则 null）。 */
export function existingRefMap(work) {
  const r = readJsonFile(path.join(work, 'design.json'));
  const m = r.ok && r.data && r.data.meta && r.data.meta.wishboard && r.data.meta.wishboard.refMap;
  return m && typeof m === 'object' ? m : null;
}

/**
 * 读 spec.json、blocks.json，重新合成。
 * @returns {{issues, spec, blocksDoc, library, composed}}
 */
export function composeWork(ctx) {
  const issues = [];
  const s = readWorkJson(ctx.work, 'spec.json', { fix: '回到第 1 步' });
  const b = readWorkJson(ctx.work, 'blocks.json', { fix: '回到第 3 步' });
  issues.push(...s.issues, ...b.issues);
  if (issues.length) return { issues, composed: null };
  const library = loadLibrary(libOpts(ctx));
  const composed = compose({ spec: s.data, blocksDoc: b.data, library, prevRefMap: existingRefMap(ctx.work) });
  return { issues: [...issues, ...composed.issues], spec: s.data, blocksDoc: b.data, library, composed: composed.design ? composed : null, notes: composed.notes || [] };
}

/** L1：blocks.json 的 board 字段指定的板模板。 */
export function boardFor(blocksDoc) {
  const id = blocksDoc && blocksDoc.board;
  if (!id) return { board: null, issues: [issue('L1-B01', 'error', 'blocks.json → board', 'L1 档位要用整板模板，但 blocks.json 没有写 board', '运行 wish boards list 选一个板模板，把它的 blocks.json 复制过来（只改 params）')] };
  try {
    return { board: loadBoard(id), issues: [] };
  } catch (e) {
    return { board: null, issues: [issue('L1-B02', 'error', 'blocks.json → board', e.message, '运行 wish boards list 看有哪些板模板')] };
  }
}

/** 写 JSON（紧凑排版，适合人读和 diff）。 */
export function writeWorkJson(work, name, data) {
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, name), formatJson(data), 'utf8');
}
