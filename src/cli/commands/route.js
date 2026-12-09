// wish route：给任意 design.json 布线（基准测试、调试用）。流水线第 7 步由 wish check 调用同样的函数。
// 输出新文件，不修改输入；工具走线在 meta.wishboard.routing.auto 里记了范围，重新运行时只替换这部分。
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, displayPath } from '../../lint/load.js';
import { writeOut } from '../common.js';
import { formatJson } from '../../util/json.js';

function num(v, name, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new InputError(`--${name} 要是 ${min}～${max} 之间的数，收到 ${v}`);
  return n;
}

async function routeCmd(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'out', 'nets', 'grid', 'max-ripup', 'report', 'explain', 'sketch'], flags: ['strip-tracks', 'json', 'no-fanout', 'no-stitch'] });
  if (!a.design || !a.geometry) throw new InputError('wish route 需要 --design <design.json> 和 --geometry <geometry.json>');
  if (a.sketch && !a.explain) throw new InputError('--sketch 需要配合 --explain <网络名> 使用');
  for (const k of ['out', 'report']) {
    if (a[k] && [a.design, a.geometry].some((f) => path.resolve(f) === path.resolve(a[k]))) throw new InputError(`--${k} 不能和输入文件相同（wish route 不修改输入）`);
  }
  const params = {};
  if (a.grid !== undefined) params.grid = num(a.grid, 'grid', 1, 50);
  if (a['max-ripup'] !== undefined) params.maxRipup = Math.round(num(a['max-ripup'], 'max-ripup', 0, 1000));
  const nets = a.nets ? a.nets.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  const { routeDesign, formatRoute, formatExplain } = await import('../../route/index.js');
  const wb = design.meta && design.meta.wishboard;
  const r = routeDesign(design, geometry, {
    stripTracks: !!a['strip-tracks'], nets, params, fanout: !a['no-fanout'], stitch: !a['no-stitch'],
    explain: a.explain || null, sketch: a.sketch || null,
    floorplan: wb && wb.floorplan && wb.floorplan.blocks ? wb.floorplan : null, context: 'standalone'
  });
  if (a.out) writeOut(a.out, formatJson(r.design));
  if (a.report) writeOut(a.report, formatJson(r.report));
  if (a.json) io.stdout(JSON.stringify(r.report, null, 2));
  else {
    const out = [formatRoute(r.report, { wrote: a.out ? displayPath(a.out) : null, reportPath: a.report ? displayPath(a.report) : null }) + (a.out ? '' : '\n（没有 --out：只报告，不写文件）')];
    if (r.report.explain) out.push('', formatExplain(r.report.explain));
    io.stdout(out.join('\n'));
  }
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'route',
  order: 8,
  summary: '离线、懂规则的网格布线器：补齐没连通的网络（A*、45° 拐角、拆线重布、GND 扇出），输出新文件',
  usage: [
    'node bin/wish.js route --design <design.json> --geometry <geometry.json> [--out <routed.json>]',
    '    [--strip-tracks] [--nets VBAT,VSYS] [--grid 5] [--max-ripup 20] [--explain VBAT [--sketch "x1,y1;..."]] [--report <r.json>] [--json]'
  ],
  options: [
    '--out 文件          布好的 design.json（不给就只报告）；不能和输入相同',
    '--strip-tracks      先删掉全部走线和过孔（焊盘内导热过孔保留），从头布',
    '--nets A,B          只布这些网络（默认：全部没连通的网络；地网络不走线）',
    '--grid mil          网格，默认 5；--max-ripup N 拆线重布上限，默认 20',
    '--no-fanout         不打 GND 扇出过孔；--no-stitch 不补 GND 缝合过孔',
    '--explain 网络      打印该网络最终路线的代价明细；配 --sketch "x1,y1;..." 生成草图路线并排对比与合法性检查',
    '--report 文件       完整报告（JSON）；--json 把报告打印到标准输出'
  ],
  examples: ['node bin/wish.js route --design runs/2026-12-06_opus-5.5_555/design/design.json --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json'],
  notes: [
    '模型写的走线、块模板里的走线是固定障碍，不拆；工具走线在 meta.wishboard.routing.auto 记了范围，重新运行只替换它们。',
    '布不通时输出失败报告：卡在哪里、通道需要多宽实际多宽、2～4 个可以照做的修改。算法和参数见 docs/route.md。'
  ],
  exit: '0 全部布通；1 有网络布不通（同时输出失败报告）；2 输入错误',
  run: routeCmd
};
