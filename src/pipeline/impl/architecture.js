// 第 3 步 architecture 的实现：功能块存在、参数在范围内、端口接全、电压兼容、指标达标（src/blocks/architecture.js）。
import { checkArchitectureFile } from '../../blocks/architecture.js';
import { loadLibrary } from '../../blocks/load.js';

const libOpts = (ctx) => (ctx.blockDirs ? { dirs: ctx.blockDirs } : {});

export function check(ctx) {
  return checkArchitectureFile(ctx.work, libOpts(ctx));
}

/** 功能块库是空的时，这一步做不了：wish next 让模型停下，而不是反复尝试。 */
export function blocked(ctx) {
  const lib = loadLibrary(libOpts(ctx));
  if (lib.blocks.size) return null;
  return '功能块库是空的（真正的功能块由任务 03b 编写；环境变量 WISH_BLOCKS_PATH 可以指向别的块目录）';
}
