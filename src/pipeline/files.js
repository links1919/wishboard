// 工作目录里的文件读写：JSON 解析错误给出行列号，写入统一用 UTF-8、两格缩进、末尾换行。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 由字符位置算出行列号（从 1 数）。 */
function lineCol(text, pos) {
  const before = text.slice(0, pos);
  const line = before.split('\n').length;
  const col = pos - before.lastIndexOf('\n');
  return { line, col };
}

/**
 * 读 JSON 文件。
 * @returns {{ok: true, data: any} | {ok: false, missing: true} | {ok: false, parse: {line, col, msg}}}
 */
export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ok: false, missing: true };
    return { ok: false, parse: { line: 0, col: 0, msg: `无法读取（${e.code || e.message}）` } };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (e) {
    const m = /position (\d+)/.exec(e.message);
    const lc = /line (\d+) column (\d+)/.exec(e.message);
    let where = { line: 0, col: 0 };
    if (lc) where = { line: Number(lc[1]), col: Number(lc[2]) };
    else if (m) where = lineCol(text, Number(m[1]));
    return { ok: false, parse: { ...where, msg: e.message } };
  }
}

export function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function readText(file) {
  let t = fs.readFileSync(file, 'utf8');
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  return t;
}

/** 文件内容的 SHA-256（前 16 位）；文件不存在时返回 null。 */
export function fileHash(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}
