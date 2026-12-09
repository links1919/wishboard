// wish tidy：自动整理功能块内无源件的摆放（对齐、等间距、朝向与极性统一、丝印同侧），受影响网络交给 wish route 重布。
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, displayPath } from '../../lint/load.js';
import { writeOut } from '../common.js';
import { formatJson } from '../../util/json.js';
import { tidyDesign, tidyBlockTemplate, formatTidy } from '../../tidy/index.js';

async function tidyCmd(argv, io) {
  const a = parseArgs(argv, {
    values: ['design', 'geometry', 'out', 'block', 'block-template'],
    flags: ['write', 'json', 'no-route']
  });
  if (a['block-template']) {
    if (a.design || a.geometry || a.out) throw new InputError('--block-template 模式不能同时传 --design / --geometry / --out');
    const r = tidyBlockTemplate(a['block-template'], { write: !!a.write });
    if (a.json) io.stdout(JSON.stringify(r.report, null, 2));
    else io.stdout(formatTidy(r.report, { wrote: r.wrote ? displayPath(r.file) : null }) + (r.wrote ? '' : '\n（未加 --write：只预览报告，不写回 block.json）'));
    return r.ok ? 0 : 1;
  }
  if (!a.design || !a.geometry) throw new InputError('wish tidy 需要 --design <design.json> --geometry <geometry.json>（或 --block-template <block-id>）');
  if (a.out && [a.design, a.geometry].some((f) => path.resolve(f) === path.resolve(a.out))) {
    throw new InputError('--out 不能和输入文件相同（wish tidy 不修改输入）');
  }
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  const r = tidyDesign(design, geometry, { block: a.block || null, route: !a['no-route'] });
  if (a.out) writeOut(a.out, formatJson(r.design));
  if (a.json) io.stdout(JSON.stringify(r.report, null, 2));
  else io.stdout(formatTidy(r.report, { wrote: a.out ? displayPath(a.out) : null }) + (a.out ? '' : '\n（没有 --out：只报告，不写文件）'));
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'tidy',
  order: 9,
  summary: '自动整理无源件摆放（成排对齐、等间距、统一朝向与极性、丝印同侧），并用 wish route 重布受影响走线',
  usage: [
    'node bin/wish.js tidy --design <design.json> --geometry <geometry.json> [--out <新文件>] [--block <实例或块名>] [--json]',
    'node bin/wish.js tidy --block-template <block-id> [--write] [--json]'
  ],
  options: [
    '--design / --geometry   整板模式的输入文件；--out 写入新文件（不能与输入相同）',
    '--block 名字            只整理匹配该实例、块名或标题的功能块',
    '--no-route              只整理摆放和丝印，不调用 wish route 重布走线',
    '--block-template id     整理功能块模板本身，在检查板上重布走线；加 --write 才写回 block.json',
    '--json                  以 JSON 格式输出整理报告'
  ],
  examples: [
    'node bin/wish.js tidy --block-template astable-555-cmos',
    'node bin/wish.js tidy --design test/fixtures/555-baseline/design.json --geometry test/fixtures/555-baseline/geometry-v2.json --block "POWER SWITCH" --out work/tidy.json'
  ],
  notes: ['不满足接受条件（drc-lite 0 错误、连通、不含新规则通过率不降、3 条新规则不变差）时放弃该组改动。'],
  exit: '0 完成且满足接受条件；1 存在未通过项；2 输入错误',
  run: tidyCmd
};
