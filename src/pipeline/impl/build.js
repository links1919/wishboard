// 第 8 步 build（工具步骤，需要嘉立创EDA专业版客户端）：流程在 src/client/stage.js 的 runBuild。
// 找不到客户端或版本不对时停下（不算失败），提示 CLIENT_MISSING_TEXT。
import path from 'node:path';
import { connect, clientUnavailable } from '../../client/index.js';
import { runBuild } from '../../client/stage.js';

/** wish next 用：不启动客户端，只做便宜的检查（WISH_NO_CLIENT、官方 Skill 是否在）。 */
export function blocked() {
  return clientUnavailable();
}

export async function run(ctx) {
  const client = ctx.client || connect({ logDir: path.join(ctx.work, 'logs'), full: true });
  return runBuild({ work: ctx.work, client });
}
