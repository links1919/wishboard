// node tools/sanitize-run.js <work>。只处理运行记录；不跟随符号链接，不改哈希输入。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { VERIFIED_FILES } from '../src/pipeline/state.js';

const script = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(script));
function prefix(dir) {
  const parts = dir.split(/[\\/]/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // 普通路径、命令日志的 /、JSON 字符串内的双反斜杠。
  return new RegExp(parts.join(String.raw`[\\/]+`) + String.raw`(?![\w.-])`, process.platform === 'win32' ? 'gi' : 'g');
}

export function sanitizeRun(work, { repo = root, home = os.homedir() } = {}) {
  work = fs.realpathSync(work);
  if (path.basename(work) === '2026-12-06_opus-5.5_555') throw new Error('不修改基线记录');
  const state = JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8'));
  const hashed = new Set([...VERIFIED_FILES, ...Object.keys(state.files || {}), ...Object.keys(state.verified?.hashes || {})]);
  const patterns = [[prefix(repo), '<repo>'], [prefix(home), '<home>']];
  const result = { replacements: 0, skipped: [] };
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.isFile() || !/\.(json|txt|md|csv|eprj3|epcb2|esch2)$/i.test(file)) continue;
      const rel = path.relative(work, file).split(path.sep).join('/');
      const buf = fs.readFileSync(file);
      let text = buf.toString('utf8');
      if (text.includes('\0') || !Buffer.from(text).equals(buf)) continue;
      let count = 0;
      for (const [re, token] of patterns) text = text.replace(re, () => { count++; return token; });
      if (!count) continue;
      if ([...hashed].some((h) => h.endsWith('/') ? rel.startsWith(h) : rel === h)) {
        result.skipped.push(rel);
        continue;
      }
      fs.writeFileSync(file, text);
      result.replacements += count;
    }
  }
  visit(work);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  if (!process.argv[2]) throw new Error('用法：node tools/sanitize-run.js <work>');
  console.log(JSON.stringify(sanitizeRun(process.argv[2])));
}
