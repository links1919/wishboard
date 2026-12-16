import path from 'node:path';
import { ensureDir, plain, read, save } from './util/atomic.js';

// 读取不建目录、不迁移；第一次显式设置才写新文件，旧值不再覆盖它。
export function assist(uiDir, enabled) {
  const file = path.join(uiDir, 'assist.json');
  if (enabled !== undefined) {
    ensureDir(uiDir);
    save(file, { enabled });
    return enabled;
  }
  return read(plain(file) ? file : path.join(uiDir, 'ai-arrange.json'))?.enabled === true;
}

export const routeHint = '辅助：route review try 可用 --plan 与 --only；单独运行 wish route 可用 --explain（可配 --sketch）或 --variants。';
export const placeHint = '辅助：布局做法见 skills/wishboard-layout/references/；如需自动整理，可在 design.json 副本上用 wish tidy。';
