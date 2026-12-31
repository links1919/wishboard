// 第 10 步 export（工具步骤，需要客户端）：导出 Gerber、钻孔、BOM、坐标文件到 outputs/，自动核对（src/client/stage.js 的 runExport）。
// 通过、并且 verified 记录的文件哈希没有变化，state.done 才置为 true（state.js 的 recordResult）。
import { sanitizeRun } from '../../../tools/sanitize-run.js';
import path from 'node:path';
import { connect, clientUnavailable } from '../../client/index.js';
import { runExport } from '../../client/stage.js';

export function blocked() {
  return clientUnavailable();
}

export async function run(ctx) {
  const client = ctx.client || connect({ logDir: path.join(ctx.work, 'logs'), full: true });
  const result = await runExport({ work: ctx.work, client });
  if (result.ok) {
    const { replacements, skipped } = sanitizeRun(ctx.work);
    result.notes.push(`路径清理：替换 ${replacements} 处；跳过含路径的哈希文件：${skipped.join('、') || '无'}`);
  }
  return result;
}
