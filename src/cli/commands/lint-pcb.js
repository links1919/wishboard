// wish lint-pcb：按 rules.json 检查布局质量。
import path from 'node:path';
import { applyRoles } from '../../stages/current.js';
import { parseArgs } from '../args.js';
import { confirmedGroups } from '../../placement/confirmed.js';
import { InputError, readJson, loadDesign, loadGeometry, loadRules, DEFAULT_RULES, displayPath } from '../../lint/load.js';
import { runLint, exitCodeFor } from '../../lint/index.js';
import { toJson, toText, toMarkdown } from '../../lint/report.js';
import { version, writeOut } from '../common.js';

function lintPcb(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'groups', 'rules', 'format', 'out', 'only', 'fail-on'], flags: ['assist'], positional: 1 });
  if (a.design && a._.length) throw new InputError('设计文件只能指定一次');
  a.design ??= a._[0];
  if (!a.design) throw new InputError('lint-pcb 需要 --design <design.json>');
  const format = a.format || 'text';
  if (!['text', 'json', 'md'].includes(format)) throw new InputError(`--format 只能是 text、json 或 md，收到 ${format}`);
  const failOn = a['fail-on'] || 'must';
  if (!['must', 'should', 'none'].includes(failOn)) throw new InputError(`--fail-on 只能是 must、should 或 none，收到 ${failOn}`);
  const only = a.only ? a.only.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const rulesFile = a.rules || DEFAULT_RULES;
  const design = loadDesign(a.design);
  const dir = path.dirname(path.resolve(a.design));
  const localPower = applyRoles(/^(v\d+|alt[12])$/.test(path.basename(dir)) && path.basename(path.dirname(dir)) === 'review' ? path.resolve(dir,'../..') : dir,design);
  const geometry = a.geometry ? loadGeometry(a.geometry) : null;
  const rulesDoc = loadRules(rulesFile);
  let groups;
  if (a.groups) {
    const data = readJson(a.groups, '分组');
    try { groups = confirmedGroups(data); }
    catch { throw new InputError('分组文件格式错误，请使用 place group 生成的分组.json'); }
  }
  const report = runLint({ design, geometry, localPower, rulesDoc, only, groups, assist: a.assist });
  if (!geometry) report.notes.unshift('没有提供 --geometry：需要焊盘和器件外框的规则给出“无法判断”');
  for (const w of report.warnings) io.stderr(`警告：${w}`);
  const cmd = ['node bin/wish.js lint-pcb', `--design ${displayPath(a.design)}`]
    .concat(a.geometry ? [`--geometry ${displayPath(a.geometry)}`] : [])
    .concat(a.groups ? [`--groups ${displayPath(a.groups)}`] : [])
    .concat(a.assist ? ['--assist'] : [])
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
      ...(a.groups ? { groups: displayPath(a.groups) } : {}),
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
    'node bin/wish.js lint-pcb [--design] <design.json> [--assist] [--geometry <geometry.json>]',
    '                          [--groups <分组.json>] [--rules <rules.json>] [--format text|json|md] [--out <file>]',
    '                          [--only WL-MECH-002,WL-RTE-003] [--fail-on must|should|none]'
  ],
  options: [
    '--design <file>     官方格式的 design.json（必填）',
    '--groups <file>     没有功能块时，用分组.json 中确定的成员检查朝向和整齐度',
    '--assist            仅本次附加辅助工具改法提示',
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
