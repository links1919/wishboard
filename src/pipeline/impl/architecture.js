// 第 3 步 architecture 的实现：功能块存在、参数在范围内、端口接全、电压兼容、指标达标（src/blocks/architecture.js）。
// L1 另外要求 blocks.json 的 board 指向一个板模板，实例、功能块和端口接法与模板一致（只能改参数）。
import { checkArchitectureFile } from '../../blocks/architecture.js';
import { loadLibrary } from '../../blocks/load.js';
import { issue } from '../issues.js';
import { readWorkJson, boardFor, libOpts } from '../work.js';
import { boardMismatch } from '../../boards/index.js';
import { templateTooBig } from '../../floorplan/check.js';

export function check(ctx) {
  const res = checkArchitectureFile(ctx.work, libOpts(ctx));
  if (ctx.level !== 'L1') return res;
  const b = readWorkJson(ctx.work, 'blocks.json');
  if (!b.data) return res;
  const bf = boardFor(b.data);
  const extra = bf.board ? boardMismatch(b.data, bf.board).map((m) => issue('L1-B03', 'error', m.where, m.msg, m.fix)) : bf.issues;
  // 板模板的尺寸超过 spec 上限：第 3 步就报出来，不必等到第 6 步的 FP-D02
  if (bf.board) {
    const s = readWorkJson(ctx.work, 'spec.json');
    const t = s.data ? templateTooBig(bf.board.id, bf.board.floorplan, s.data) : null;
    if (t) extra.push(issue('L1-B04', 'error', 'blocks.json → board', t.msg, t.fix));
  }
  return { ...res, issues: [...res.issues, ...extra] };
}

/** 功能块库是空的时，这一步做不了：wish next 让模型停下，而不是反复尝试。 */
export function blocked(ctx) {
  const lib = loadLibrary(libOpts(ctx));
  if (lib.blocks.size) return null;
  return '功能块库是空的（环境变量 WISH_BLOCKS_PATH 指向的目录里没有功能块）';
}
