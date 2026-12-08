// wish lint-pcb：按 rules.json 检查布局质量。
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, loadRules, DEFAULT_RULES, displayPath } from '../../lint/load.js';
import { runLint, exitCodeFor } from '../../lint/index.js';
import { toJson, toText, toMarkdown } from '../../lint/report.js';
import { version, writeOut } from '../common.js';

function lintPcb(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'rules', 'format', 'out', 'only', 'fail-on'], flags: [] });
  if (!a.design) throw new InputError('lint-pcb 需要 --design <design.json>');
  const format = a.format || 'text';
  if (!['text', 'json', 'md'].includes(format)) throw new InputError(`--format 只能是 text、json 或 md，收到 ${format}`);
  const failOn = a['fail-on'] || 'must';
  if (!['must', 'should', 'none'].includes(failOn)) throw new InputError(`--fail-on 只能是 must、should 或 none，收到 ${failOn}`);
  const only = a.only ? a.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const rulesFile = a.rules || DEFAULT_RULES;
  const design = loadDesign(a.design);
  const geometry = a.geometry ? loadGeometry(a.geometry) : null;
  const rulesDoc = loadRules(rulesFile);
  const report = runLint({ design, geometry, rulesDoc, only });
  if (!geometry) report.notes.unshift('没有提供 --geometry：需要焊盘和器件外框的规则给出“无法判断”');
  for (const w of report.warnings) io.stderr(`警告：${w}`);
  const cmd = ['node bin/wish.js lint-pcb', `--design ${displayPath(a.design)}`]
    .concat(a.geometry ? [`--geometry ${displayPath(a.geometry)}`] : [])
    .concat(a.rules ? [`--rules ${displayPath(a.rules)}`] : [])
    .concat([`--format ${format}`])
    .concat(only ? [`--only ${only.join(',')}`] : [])
    .concat(a['fail-on'] ? [`--fail-on ${failOn}`] : []);
  const meta = {
    version: version(),
    command: cmd.join(' '),
    inputs: {
      design: displayPath(a.design),
      geometry: a.geometry ? displayPath(a.geometry) : null,
      rules: displayPath(rulesFile),
      rulesUpdated: rulesDoc.updated || null,
      rulesCount: rulesDoc.rules.length
    }
  };
  const text = format === 'json' ? toJson(report, meta) : format === 'md' ? toMarkdown(report, meta) : toText(report, meta);
  if (a.out) {
    writeOut(a.out, text);
    const c = report.summary.counts;
    io.stdout(`已写入 ${displayPath(a.out)}：通过 ${c.pass}，不通过 ${c.fail}，无法判断 ${c.unknown}，不适用 ${c.na}，人工检查 ${c.manual}`);
  } else {
    io.stdout(text.replace(/\n$/, ''));
  }
  return exitCodeFor(report.results, failOn);
}

export const command = {
  name: 'lint-pcb',
  order: 80,
  summary: '按 rules.json 检查布局质量（单独运行时如实报告“无法判断”）',
  usage: [
    'node bin/wish.js lint-pcb --design <design.json> [--geometry <geometry.json>]',
    '                          [--rules <rules.json>] [--format text|json|md] [--out <file>]',
    '                          [--only WL-MECH-002,WL-RTE-003] [--fail-on must|should|none]'
  ],
  options: [
    '--design <file>     官方格式的 design.json（必填）',
    '--geometry <file>   焊盘、外框、钻孔几何（官方 build.js --geometry 导出）；没有时相关规则“无法判断”',
    '--rules <file>      规则文件，默认 skills/wishboard-layout/rules.json',
    '--format text|json|md  输出格式，默认 text；--out <file> 写到文件',
    '--only <ids>        只跑这几条规则，逗号分隔',
    '--fail-on must|should|none  哪一级不通过时退出码为 1，默认 must'
  ],
  examples: ['node bin/wish.js lint-pcb --design test/fixtures/555-baseline/design.json --geometry test/fixtures/555-baseline/geometry-v2.json'],
  exit: '0 没有达到 --fail-on 级别的不通过；1 有；2 输入错误',
  run: lintPcb
};
