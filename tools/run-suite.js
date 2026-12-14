// --import 在各测试进程里执行；由外层统一创建和回收本次 npm test 的临时目录。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-test-'));
try {
  const result = spawnSync(process.execPath, ['--import', './test/setup.js', '--test', ...process.argv.slice(2)], {
    stdio: 'inherit', windowsHide: true,
    env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir }
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
