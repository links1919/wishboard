// 官方 validate.js 的已知误报：只精确识别这一种，不提供通用的忽略开关。
//
// 现象：validate 报“<文件>: POUR|FILL|REGION <id> path must be an array of polygon arrays”，
// 而这条 id 在文件里的记录体是空的（`{"type":"POUR","ticket":N,"id":"…"}|||`）。这是客户端重新铺铜等操作留下的删除记录；
// 官方 scripts/lib/eprj3.js 第 9 行的记录格式说明写明空记录体（`...}|||`）是合法写法，但 lib/checks.js 的 path 检查没有跳过它。
//
// 判定（只读临时副本里的工程文件）：
//   - 找到该文件里 type 和 id 都相同的记录；
//   - 至少一条记录体为空，并且其余记录体不为空的记录 path 都正确 → 降为“已识别的误报”（警告），附文件名和行号；
//   - 其他情况（找不到文件或记录、记录体不为空但 path 不对、文件不在副本里）一律仍算错误。
import fs from 'node:fs';
import path from 'node:path';

export const FP_CODE = 'WISH-VALIDATE-EMPTY-RECORD';
export const FP_NOTE = '官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）';
const PATH_MSG = /^(.*?):\s*(POUR|FILL|REGION) (\S+) path must be an array of polygon arrays\s*$/;

/** 一行记录 → { type, id, body }，body 是记录体原文（空记录体为 ''）。不是记录时返回 null。 */
export function parseRecordLine(line) {
  const k = line.indexOf('}||');
  if (k < 0) return null;
  let head;
  try { head = JSON.parse(line.slice(0, k + 1)); } catch { return null; }
  if (!head || typeof head.type !== 'string') return null;
  let rest = line.slice(k + 3).replace(/\r$/, '');
  if (rest.endsWith('|')) rest = rest.slice(0, -1);
  return { type: head.type, id: head.id ?? null, body: rest };
}

/** 与官方 checks.js 相同的 path 判定：非空数组，且每一项都是数组。 */
export function pathOk(body) {
  return !!body && Array.isArray(body.path) && body.path.length > 0 && body.path.every((p) => Array.isArray(p));
}

/** 文件里 type、id 相同的全部记录：{ line（从 1 开始）, empty, pathOk }。 */
export function findRecords(file, type, id) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  const needle = `"id":"${id}"`;
  lines.forEach((l, i) => {
    if (!l.includes(needle)) return;
    const r = parseRecordLine(l);
    if (!r || r.type !== type || r.id !== id) return;
    const empty = r.body.trim() === '';
    let ok = false;
    if (!empty) {
      try { ok = pathOk(JSON.parse(r.body)); } catch { ok = false; }
    }
    out.push({ line: i + 1, empty, pathOk: ok });
  });
  return out;
}

const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * 把 validate 的错误分成“仍是错误”和“已识别的误报”。
 * @param {Array<{msg: string}>} errors  validate 归一后的错误（msg 里还是副本的真实路径）
 * @param {{root: string}} o  临时副本的根目录；只读这里面的文件
 * @returns {{errors: object[], knownFalse: object[]}}
 */
export function classifyValidateErrors(errors, { root }) {
  const keep = [];
  const knownFalse = [];
  for (const e of errors) {
    const m = PATH_MSG.exec(e.msg || '');
    if (!m) { keep.push(e); continue; }
    const [, fileText, type, id] = m;
    const file = path.resolve(root, fileText.trim());
    if (!inside(root, file) || !fs.existsSync(file)) { keep.push(e); continue; }
    const recs = findRecords(file, type, id);
    const empties = recs.filter((r) => r.empty);
    const bad = recs.filter((r) => !r.empty && !r.pathOk);
    if (!empties.length || bad.length) { keep.push(e); continue; }
    const rel = path.relative(root, file).split(path.sep).join('/');
    const lines = empties.map((r) => r.line);
    knownFalse.push({
      level: 'warning', code: FP_CODE, knownFalse: true, type, id, file: rel, lines,
      msg: `${FP_NOTE}：${path.basename(file)} 第 ${lines.join('、')} 行，${type} ${id}（${rel}）`,
      original: e.msg
    });
  }
  return { errors: keep, knownFalse };
}
