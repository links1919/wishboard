// wish 命令行：子命令分发。退出码：0 正常；1 lint 发现违反 --fail-on 级别的规则；2 输入错误。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './args.js';
import { InputError, loadDesign, loadGeometry, loadRules, DEFAULT_RULES, PACKAGE_ROOT, displayPath } from '../lint/load.js';
import { runLint, exitCodeFor } from '../lint/index.js';
import { toJson, toText, toMarkdown } from '../lint/report.js';

function version() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

const HELP = `用法：
  node bin/wish.js lint-pcb --design <design.json> [--geometry <geometry.json>]
                            [--rules <rules.json>] [--format text|json|md] [--out <file>]
                            [--only WL-MECH-002,WL-RTE-003] [--fail-on must|should|none]
  node bin/wish.js trace-width --current <A> [--dt 10] [--layer outer|inner] [--oz 1] [--json]
  node bin/wish.js trace-width --design <design.json> [--out <new.json>] [--force]
                               [--dt 10] [--layer outer|inner] [--oz 1]

退出码：0 正常；1 lint 发现违反 --fail-on 级别（默认 must）的规则；2 输入错误。`;

function writeOut(file, text) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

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

// trace-width 的实现在用到时才加载：lint-pcb 不依赖它。
async function traceWidth(argv, io) {
  const { computeSingle, formatSingle, planNetWidths, applyPlan, formatPlan } = await import('../metrics/trace-width.js');
  const a = parseArgs(argv, { values: ['current', 'dt', 'layer', 'oz', 'design', 'out'], flags: ['force', 'json'] });
  const dt = a.dt !== undefined ? num(a.dt, 'dt') : 10;
  const oz = a.oz !== undefined ? num(a.oz, 'oz') : 1;
  const layer = a.layer || 'outer';
  if (!['outer', 'inner'].includes(layer)) throw new InputError(`--layer 只能是 outer 或 inner，收到 ${layer}`);
  if (!(dt > 0) || !(oz > 0)) throw new InputError('--dt 和 --oz 必须大于 0');
  if (a.current !== undefined) {
    if (a.design) throw new InputError('--current 和 --design 不能同时使用');
    const current = num(a.current, 'current');
    if (!(current > 0)) throw new InputError('--current 必须大于 0（单位 A）');
    const r = computeSingle({ current, dt, layer, oz });
    io.stdout(a.json ? JSON.stringify(r, null, 2) : formatSingle(r));
    return 0;
  }
  if (!a.design) throw new InputError('trace-width 需要 --current <A> 或 --design <design.json>');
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

export async function main(argv, io = { stdout: (s) => process.stdout.write(`${s}\n`), stderr: (s) => process.stderr.write(`${s}\n`) }) {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { io.stdout(HELP); return cmd ? 0 : 2; }
    if (cmd === 'lint-pcb') return lintPcb(rest, io);
    if (cmd === 'trace-width') return await traceWidth(rest, io);
    throw new InputError(`未知子命令：${cmd}`);
  } catch (e) {
    if (e instanceof InputError) {
      io.stderr(`错误：${e.message}`);
      if (!cmd || !['lint-pcb', 'trace-width'].includes(cmd)) io.stderr(HELP);
      return 2;
    }
    throw e;
  }
}

