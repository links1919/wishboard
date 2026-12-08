// wish trace-width：IPC-2221 线宽计算（单次计算，或为整个设计生成 netClasses 和 nets）。
// 实现在用到时才加载：lint-pcb 不依赖它。`wish calc trace-width` 复用这里的单次计算。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, displayPath } from '../../lint/load.js';
import { writeOut } from '../common.js';

function num(v, name) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new InputError(`--${name} 必须是数字，收到 ${v}`);
  return n;
}

function detectIndent(text) {
  const m = /\n([ \t]+)"/.exec(text);
  if (!m) return 2;
  return m[1].includes('\t') ? '\t' : m[1].length;
}

/** 解析并检查 --dt、--oz、--layer。 */
export function widthOptions(a) {
  const dt = a.dt !== undefined ? num(a.dt, 'dt') : 10;
  const oz = a.oz !== undefined ? num(a.oz, 'oz') : 1;
  const layer = a.layer || 'outer';
  if (!['outer', 'inner'].includes(layer)) throw new InputError(`--layer 只能是 outer 或 inner，收到 ${layer}`);
  if (!(dt > 0) || !(oz > 0)) throw new InputError('--dt 和 --oz 必须大于 0');
  return { dt, oz, layer };
}

/** 单次计算：--current <A>。供 trace-width 和 calc trace-width 共用。 */
export async function singleWidth(a, io) {
  const { computeSingle, formatSingle } = await import('../../metrics/trace-width.js');
  const { dt, oz, layer } = widthOptions(a);
  const current = num(a.current, 'current');
  if (!(current > 0)) throw new InputError('--current 必须大于 0（单位 A）');
  const r = computeSingle({ current, dt, layer, oz });
  io.stdout(a.json ? JSON.stringify(r, null, 2) : formatSingle(r));
  return 0;
}

async function traceWidth(argv, io) {
  const a = parseArgs(argv, { values: ['current', 'dt', 'layer', 'oz', 'design', 'out'], flags: ['force', 'json'] });
  const { dt, oz, layer } = widthOptions(a);
  if (a.current !== undefined) {
    if (a.design) throw new InputError('--current 和 --design 不能同时使用');
    return singleWidth(a, io);
  }
  if (!a.design) throw new InputError('trace-width 需要 --current <A> 或 --design <design.json>');
  const { planNetWidths, applyPlan, formatPlan } = await import('../../metrics/trace-width.js');
  const design = loadDesign(a.design);
  const rawText = fs.readFileSync(a.design, 'utf8');
  const plan = planNetWidths(design, { dt, layer, oz, force: !!a.force });
  if (!plan.ok) throw new InputError(plan.error);
  if (a.out) {
    const same = path.resolve(a.out) === path.resolve(a.design);
    if (same && !a.force) throw new InputError('--out 与 --design 是同一个文件；默认不覆盖输入文件，确实要覆盖请加 --force');
    const next = applyPlan(design, plan);
    writeOut(a.out, `${JSON.stringify(next, null, detectIndent(rawText))}\n`);
    io.stdout(formatPlan(plan, { wrote: displayPath(a.out) }));
  } else {
    io.stdout(formatPlan(plan, { dryRun: true }));
  }
  if (a.force && plan.changes.length) io.stderr(`--force：已覆盖 ${plan.changes.length} 处声明，见上面的改动清单`);
  return 0;
}

export const command = {
  name: 'trace-width',
  order: 81,
  summary: 'IPC-2221 线宽：单次计算，或为整个 design.json 生成 netClasses 和 nets 线宽',
  usage: [
    'node bin/wish.js trace-width --current <A> [--dt 10] [--layer outer|inner] [--oz 1] [--json]',
    'node bin/wish.js trace-width --design <design.json> [--out <new.json>] [--force]',
    '                             [--dt 10] [--layer outer|inner] [--oz 1]'
  ],
  options: [
    '--current <A>       电流，单位 A（只写数字，例如 0.31）',
    '--dt <°C>           允许温升，默认 10',
    '--layer outer|inner 外层或内层，默认 outer；--oz <oz> 铜厚，默认 1',
    '--design <file>     为整个设计生成线宽（不写 --out 时只预览改动）',
    '--out <file>        写到新文件；与 --design 相同时要加 --force'
  ],
  examples: ['node bin/wish.js trace-width --current 0.31'],
  exit: '0；2 输入错误',
  run: traceWidth
};
