import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeRun } from '../tools/sanitize-run.js';

test('清理日志：先匹配仓库，再匹配用户目录，兼容 JSON 转义；保留哈希文件并可重复执行', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-sanitize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { repo: 'C:/Users/demo/my repo', home: 'C:/Users/demo' };
  const put = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  put('state.json', { files: { 'wish.txt': {} } });
  fs.mkdirSync(path.join(dir, 'project'));
  for (const file of ['wish.txt', 'project/a.epcb2', 'design.json']) put(file, opts.repo);
  put('log.json', [opts.repo, 'C:\\Users\\demo\\my repo\\test', opts.home, 'C:/Users/demo2']);
  const result = sanitizeRun(dir, opts);
  assert.equal(result.replacements, 3);
  assert.deepEqual(result.skipped.sort(), ['design.json', 'project/a.epcb2', 'wish.txt']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'log.json'))), ['<repo>', '<repo>\\test', '<home>', 'C:/Users/demo2']);
  assert.equal(sanitizeRun(dir, opts).replacements, 0);
});
