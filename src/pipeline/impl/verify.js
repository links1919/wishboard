// 第 9 步 verify（工具步骤）：运行 wish verify 的全部关卡，报告写到 <work>/reports/。
// 通过时 state.json 记 verified = { at, hashes }；done 要等第 10 步 export 通过、且文件与校验时一致（见 state.js）。
import path from 'node:path';
import { issue } from '../issues.js';
import { runVerify } from '../../verify/index.js';
import { writeReports } from '../../verify/report.js';
import { displayPath } from '../../lint/load.js';

const CODE = { pipeline: 'VER-PIPE', spec: 'VER-SPEC', layout: 'VER-LAYOUT', official: 'VER-OFFICIAL', client: 'VER-CLIENT' };

export function run(ctx) {
  const opts = ctx.verify || {};
  const report = runVerify({ ...opts, work: ctx.work, now: ctx.now });
  const files = writeReports(report, opts.out || path.join(ctx.work, 'reports'));
  const issues = report.top.map((t) => issue(CODE[t.gate], t.level, t.code || t.gate, t.text, t.fix || '见 reports/verify.md'));
  for (const g of report.gates) {
    if (g.verdict === 'fail' && !report.top.some((t) => t.gate === g.id)) issues.push(issue(CODE[g.id], 'error', g.id, g.summary, '见 reports/verify.md'));
  }
  const notes = report.gates.map((g) => `${g.id}：${g.verdict}，${g.summary}`);
  notes.push(`报告已写入 ${displayPath(files.md)}、${displayPath(files.json)}`);
  return { ok: report.verdict === 'pass', issues, notes, report, files };
}
