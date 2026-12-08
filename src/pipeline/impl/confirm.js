// 第 2 步 confirm 的实现：问题全部有回答，或使用 --assume-defaults（src/spec/confirm.js）。
import { checkConfirmFile } from '../../spec/confirm.js';
import { readWish } from '../state.js';

export function check(ctx) {
  return checkConfirmFile(ctx.work, { assumeDefaults: !!ctx.assumeDefaults, wishText: readWish(ctx.work) });
}
