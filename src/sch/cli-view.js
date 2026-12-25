// wish sch view / check。
import { parseArgs } from '../cli/args.js';
import { InputError } from '../lint/load.js';
import { writePreviewFiles } from '../route/preview.js';
import { readSheet } from './sheet.js';
import { renderSheet } from './render.js';
import { checkSheet, compareSheets } from './check.js';

/** 改前改后要在图上标色的位号和网络名。 */
export function marksOf(before, after) {
  const d = compareSheets(before, after);
  const has = (sheet, net) => Object.hasOwn(sheet.nets, net) || sheet.wires.some((w) => w.net === net);
  const mark = { added: [...d.parts.added], changed: [...d.parts.changed], removed: [...d.parts.removed] };
  for (const { net } of d.nets) mark[!has(before, net) ? 'added' : !has(after, net) ? 'removed' : 'changed'].push(net);
  return { mark, diff: d };
}

export async function run(op, args, io) {
  const a = parseArgs(args, { values: ['before', 'out', 'page'], flags: ['json'], positional: 1 });
  const file = a._[0];
  if (!file) throw new InputError(`用法：wish sch ${op} <工程.epro2>`);
  const after = readSheet(file, { page: a.page });
  const change = a.before ? marksOf(readSheet(a.before, { page: a.page }), after) : null;

  if (op === 'view') {
    if (!a.out) throw new InputError('view 需要 --out <图片名>');
    const image = renderSheet(file, { page: a.page, mark: change?.mark, before: a.before });
    const r = writePreviewFiles(image, a.out.replace(/\.(png|svg)$/i, ''));
    if (a.json) io.stdout(JSON.stringify({ ...r, mark: change?.mark ?? null }, null, 2));
    else {
      io.stdout(`图：${r.pngPath || r.svgPath}${r.pngPath ? '' : `（${r.pngNote}）`}`);
      if (change) io.stdout(`绿=新增 橙=改动 红虚线=删除\n${change.diff.text}`);
    }
    return 0;
  }

  const result = checkSheet(after);
  if (a.json) io.stdout(JSON.stringify({ ...result, diff: change?.diff ?? null }, null, 2));
  else {
    if (change) io.stdout(`${change.diff.text}\n`);
    io.stdout(`错误 ${result.errors.length} 条，提醒 ${result.advice.length} 条`);
    for (const e of result.errors) io.stdout(`[错] ${e.text}`);
    for (const e of result.advice) io.stdout(`[提醒] ${e.text}`);
  }
  return result.errors.length ? 1 : 0;
}
