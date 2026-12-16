// wish verify：校验汇总。只有它能让工作目录进入“已校验”（state.verified）；done 还要等第 10 步 export 通过。
// 带 --work 且流水线正停在第 9 步时，经由状态机检查（记录结果、通过时写 verified）；其他情况只出报告，不改 state.json。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';
import { STATE_FILE, loadState } from '../../pipeline/state.js';
import { runCheck } from '../../pipeline/runner.js';
import { runVerify } from '../../verify/index.js';
import { writeReports, toText } from '../../verify/report.js';
import { getStep } from '../../pipeline/steps.js';

async function verify(argv, io) {
  const a = parseArgs(argv, { values: ['work', 'spec', 'design', 'geometry', 'project', 'out'], flags: ['require-official', 'json', 'assist'] });
  const work = a.work ? path.resolve(a.work) : null;
  if (work && !fs.existsSync(work)) throw new InputError(`找不到工作目录：${a.work}`);
  if (!work && !a.out) throw new InputError('没有 --work 时需要 --out <报告目录>（报告写成 verify.json 和 verify.md）');
  const opts = { assist: a.assist, spec: a.spec, design: a.design, geometry: a.geometry, project: a.project, requireOfficial: !!a['require-official'], out: a.out ? path.resolve(a.out) : null };
  let report;
  let files;
  const notes = [];
  const state = work && fs.existsSync(path.join(work, STATE_FILE)) ? loadState(work) : null;
  if (state && state.current === 'verify') {
    const r = await runCheck(work, { step: 'verify', extra: { verify: opts } });
    ({ report, files } = r.result);
    notes.push(r.ok
      ? `state.json：第 9 步 verify 通过，已校验（记下 ${Object.keys(r.state.verified.hashes).join('、')} 的哈希）；完成（done）还要等第 10 步 export 通过`
      : `state.json：第 9 步 verify 不通过（已连续 ${r.state.steps.verify.failures} 次）`);
  } else {
    report = runVerify({ ...opts, work });
    files = writeReports(report, opts.out || path.join(work, 'reports'));
    if (state) {
      const cur = state.current ? getStep(state.current) : null;
      notes.push(cur ? `流水线当前在第 ${cur.n} 步 ${cur.id}，这次 verify 只出报告，不改变 state.json` : '流水线已全部完成；这次 verify 只出报告');
    }
  }
  if (a.json) io.stdout(JSON.stringify(report, null, 2));
  else io.stdout([toText(report, { md: displayPath(files.md), json: displayPath(files.json) }), ...notes].join('\n'));
  return report.verdict === 'pass' ? 0 : 1;
}

export const command = {
  name: 'verify',
  order: 9,
  summary: '校验汇总：流水线、规格达标、布局质量、官方检查四个关卡，写 verify.json 和 verify.md',
  usage: ['node bin/wish.js verify [--work <dir>] [--design f] [--spec f] [--geometry f] [--project <工程目录>] [--out <报告目录>] [--require-official] [--assist] [--json]'],
  options: [
    '--work <dir>        工作目录：自动使用其中的 spec.json、design.json、geometry.json、project/',
    '--design <file>     design.json（不用 --work 时必填）',
    '--spec <file>       spec.json，用来反算量化指标',
    '--geometry <file>   geometry.json；没有它布局关卡不通过',
    '--project <dir>     .eprj3 工程目录或文件；官方检查在它的临时副本上运行',
    '--out <dir>         报告目录（没有 --work 时必填）',
    '--require-official  官方检查“跳过”也算不通过',
    '--assist            仅本次附加辅助工具改法提示',
    '--json              输出完整报告 JSON'
  ],
  examples: ['node bin/wish.js verify --design test/fixtures/verify-mini/design.json --geometry test/fixtures/verify-mini/geometry.json --out work/verify-demo'],
  exit: '0 通过；1 不通过；2 输入错误',
  run: verify
};
