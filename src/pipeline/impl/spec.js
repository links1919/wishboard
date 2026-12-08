// 第 1 步 spec 的实现：格式校验 + 一致性规则（src/spec/check.js）。
import { checkSpecFile } from '../../spec/check.js';
import { readWish } from '../state.js';

export function check(ctx) {
  return checkSpecFile(ctx.work, { wishText: readWish(ctx.work) });
}
