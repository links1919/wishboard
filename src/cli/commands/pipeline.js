// 流水线命令：init、status、next、check、level。它们共用 state.json，放在一个文件里。
import fs from 'node:fs';
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';
import { requireWork, wishCmd, quotePath } from '../common.js';
import { STEPS, getStep, actorOf, actorText, applicable, LEVEL_CN, DEFAULT_LEVEL } from '../../pipeline/steps.js';
import { initWork, loadState, saveState, reconcile, setLevel, readWish, VERIFY_STALE_TEXT } from '../../pipeline/state.js';
import { runCheck, isImplemented, loadImpl } from '../../pipeline/runner.js';
import { renderNext } from '../../pipeline/cards.js';
import { formatIssues, summaryLine } from '../../pipeline/issues.js';
import { readText } from '../../pipeline/files.js';

const STATUS_CN = { pending: '待做', passed: '通过', failed: '不通过', skipped: '跳过' };
// 终端里中文占两格：按显示宽度补空格，表格才对得齐
const wideLen = (t) => [...String(t)].reduce((a, ch) => a + (/[⺀-￯]/.test(ch) ? 2 : 1), 0);
const padWide = (t, w) => `${t}${' '.repeat(Math.max(0, w - wideLen(t)))}`;

function init(argv, io) {
  const a = parseArgs(argv, { values: ['work', 'wish', 'wish-file', 'level'] });
  const work = requireWork(a);
  if (a.wish !== undefined && a['wish-file']) throw new InputError('--wish 和 --wish-file 只能用一个');
  let wish = a.wish;
  if (a['wish-file']) {
    if (!fs.existsSync(a['wish-file'])) throw new InputError(`找不到愿望文件：${a['wish-file']}`);
    wish = readText(a['wish-file']);
  }
  if (wish === undefined) throw new InputError('需要 --wish "一句话" 或 --wish-file <文件>');
  const state = initWork(work, { wish, level: a.level || DEFAULT_LEVEL });
  const w = quotePath(displayPath(work));
  io.stdout([
    `已创建工作目录 ${w}（wish.txt、state.json、reports/）`,
    `档位：${LEVEL_CN[state.level]}`,
    `下一步：${wishCmd()} next --work ${w}`
  ].join('\n'));
  return 0;
}

function statusView(work, state) {
  return {
    work: displayPath(work),
    level: state.level,
    current: state.current,
    verified: state.verified || null,
    verify_stale: state.verify_stale || null,
    done: state.done,
    steps: STEPS.map((s) => ({
      n: s.n, id: s.id, title: s.title, actor: actorOf(s, state.level), actorText: actorText(s, state.level), applicable: applicable(s, state.level),
      implemented: isImplemented(s.id), plannedIn: isImplemented(s.id) ? null : s.plannedIn || null, needsClient: !!s.needsClient, ...state.steps[s.id]
    }))
  };
}

/** “已校验”一行：是（时间）／否；verify 之后文件改过时写明。 */
export function verifiedText(state) {
  if (state.verified) return `是（${state.verified.at}，记录了 ${Object.keys(state.verified.hashes || {}).join('、') || '—'} 的哈希）`;
  if (state.verify_stale) return `否——${VERIFY_STALE_TEXT}（改动：${state.verify_stale.files.join('、')}）`;
  return '否';
}

function status(argv, io) {
  const a = parseArgs(argv, { values: ['work'], flags: ['json'] });
  const work = requireWork(a);
  const state = loadState(work);
  // status 只读：reconcile 在内存里算出“文件改过没有”，没有变化时 state.json 一个字节都不动；
  // 有变化也只显示，由 wish check（或 wish next）记录，避免“看一眼状态”就改写 updated_at
  const before = JSON.stringify(state);
  const notes = reconcile(work, state);
  const changed = JSON.stringify(state) !== before;
  const v = statusView(work, state);
  if (a.json) { io.stdout(JSON.stringify({ ...v, notes, pendingChanges: changed }, null, 2)); return 0; }
  let wish = '';
  try { wish = readWish(work); } catch { wish = '（缺少 wish.txt）'; }
  const cur = state.current ? getStep(state.current) : null;
  const whoW = Math.max(6, ...v.steps.map((s) => wideLen(s.actorText)));
  const lines = [
    `工作目录：${v.work}`,
    `愿望：${wish}`,
    `档位：${state.level}　当前：${cur ? `第 ${cur.n} 步 ${cur.id}` : '全部完成'}`,
    `已校验：${verifiedText(state)}`,
    `完成：${state.done ? '是（export 已通过，文件与校验时一致）' : '否（要 verify 通过、再 export 通过，且文件没有再改）'}`,
    ...notes.map((n) => `注意：${n}`),
    ...(changed ? [`注意：以上变化还没有写进 state.json（status 只读）。运行 ${wishCmd()} check --work ${quotePath(displayPath(work))} 记录并重新检查`] : []),
    '',
    ` #  步骤          ${padWide('谁来做', whoW)}  状态    检查次数  连续失败  实现`
  ];
  for (const s of v.steps) {
    const impl = s.implemented ? (s.needsClient ? '已实现（需要客户端）' : '已实现') : `未实现（${s.plannedIn}）`;
    lines.push(`${String(s.n).padStart(2)}  ${s.id.padEnd(13)} ${padWide(s.actorText, whoW)}  ${(STATUS_CN[s.status] || s.status).padEnd(6)}  ${String(s.attempts).padStart(4)}      ${String(s.failures).padStart(4)}     ${impl}`);
  }
  io.stdout(lines.join('\n'));
  return 0;
}

async function next(argv, io) {
  const a = parseArgs(argv, { values: ['work'] });
  const work = requireWork(a);
  const state = loadState(work);
  const notes = reconcile(work, state);
  saveState(work, state);
  // 已实现的步骤可以导出 blocked(ctx)：前提不满足时返回原因，步骤卡让模型停下
  const impl = state.current ? await loadImpl(state.current) : null;
  const blocked = impl && impl.blocked ? impl.blocked({ work, state, level: state.level }) : null;
  io.stdout(renderNext(work, state, { notes, implemented: isImplemented, blocked }));
  return 0;
}

async function check(argv, io) {
  const a = parseArgs(argv, { values: ['work', 'step'], flags: ['assume-defaults'] });
  const work = requireWork(a);
  const r = await runCheck(work, { step: a.step, assumeDefaults: !!a['assume-defaults'] });
  const w = quotePath(displayPath(work));
  const lines = r.notes.map((n) => `注意：${n}`);
  if (r.allDone) {
    io.stdout([...lines, '全部步骤都已完成，没有需要检查的步骤。'].join('\n'));
    return 0;
  }
  if (r.notImplemented) {
    io.stdout(lines.join('\n'));
    throw new InputError(`第 ${r.step.n} 步 ${r.step.id} 尚未实现（${r.step.plannedIn || '未排期'}），无法检查。流水线停在这里`);
  }
  if (r.stopped) {
    for (const n of r.result.notes || []) lines.push(`说明：${n}`);
    io.stdout(lines.join('\n'));
    throw new InputError(`流水线停在第 ${r.step.n} 步 ${r.step.id}：${r.stopped}`);
  }
  lines.push(`第 ${r.step.n} 步 ${r.step.id} 的检查结果`);
  if (r.result.placement) lines.push(r.result.placement);
  lines.push(...formatIssues(r.result.issues));
  for (const n of r.result.notes || []) lines.push(`说明：${n}`);
  lines.push(summaryLine(r.result.issues));
  if (r.ok && r.result.issues.some((i) => i.code === 'FP-A01')) {
    lines.push('可选的小改动（FP-A01，选一个，不改也行）：上面 FP-A01 的“修改”里的每个挪法都已经试布验证过（括号里是试布的实际数字）。选 A/B 就改 floorplan.json 再运行 check；选“不改”就照下面的下一步继续');
  }
  if (r.ok) {
    if (r.state.current) {
      const nx = getStep(r.state.current);
      lines.push(`下一步：第 ${nx.n} 步 ${nx.id}。运行 ${wishCmd()} next --work ${w}`);
    } else {
      lines.push('全部步骤都已完成。');
    }
  } else {
    lines.push(`照上面的“修改”逐条改，改完再运行：${wishCmd()} check --work ${w}`);
  }
  io.stdout(lines.join('\n'));
  return r.ok ? 0 : 1;
}

function level(argv, io) {
  const a = parseArgs(argv, { values: ['work', 'reason'], positional: 1 });
  const work = requireWork(a);
  const want = a._[0];
  if (!want) throw new InputError('用法：wish level --work <dir> L1|L2|L3 [--reason "原因"]');
  const state = loadState(work);
  const notes = setLevel(state, want, { reason: a.reason });
  saveState(work, state);
  io.stdout([...notes, `下一步：${wishCmd()} next --work ${quotePath(displayPath(work))}`].join('\n'));
  return 0;
}

const WORK_OPT = '--work <dir>        工作目录（wish init 建的那个）';

export const commands = [
  {
    name: 'init', order: 1, run: init,
    summary: '新建工作目录，写入 wish.txt（用户原话）和 state.json',
    usage: ['node bin/wish.js init --work <dir> (--wish "一句话" | --wish-file <file>) [--level L1|L2|L3]'],
    options: ['--work <dir>        要新建的工作目录（已存在则报错）', '--wish "原话"       用户的一句话愿望，原样保存', '--wish-file <file>  从文件读愿望（与 --wish 二选一）', '--level L1|L2|L3    能力档位，默认 L2（见 docs/pipeline.md 第 3 节）'],
    examples: ['node bin/wish.js init --work work/demo --wish "做一块 USB-C 供电的 555 呼吸灯板"'],
    exit: '0 成功；2 目录已存在或参数错误'
  },
  {
    name: 'status', order: 2, run: status,
    summary: '列出 10 个步骤的状态、尝试次数、实现情况，以及“已校验”“完成”两行',
    usage: ['node bin/wish.js status --work <dir> [--json]'],
    options: [WORK_OPT, '--json              输出 JSON'],
    examples: ['node bin/wish.js status --work work/demo'],
    exit: '0；2 不是工作目录'
  },
  {
    name: 'next', order: 3, run: next,
    summary: '打印当前步骤的步骤卡（≤ 60 行）：写什么文件、格式、示例、检查命令',
    usage: ['node bin/wish.js next --work <dir>'],
    options: [WORK_OPT],
    examples: ['node bin/wish.js next --work work/demo'],
    exit: '0；2 不是工作目录'
  },
  {
    name: 'check', order: 4, run: check,
    summary: '检查当前步骤，通过就推进到下一步；不通过时每条问题都写明位置和修改办法',
    usage: ['node bin/wish.js check --work <dir> [--step <id>] [--assume-defaults]'],
    options: [WORK_OPT, '--step <id>         重新检查一个已通过的步骤（id 见 wish status）', '--assume-defaults   第 2 步 confirm 无人可问时，所有问题按默认值回答'],
    examples: ['node bin/wish.js check --work work/demo'],
    exit: '0 通过；1 不通过；2 输入错误或该步骤尚未实现'
  },
  {
    name: 'level', order: 5, run: level,
    summary: '切换能力档位（连续失败时降级用），在 state.json 的历史里记一条',
    usage: ['node bin/wish.js level --work <dir> L1|L2|L3 [--reason "原因"]'],
    options: [WORK_OPT, 'L1|L2|L3            新档位（L1 弱模型，L2 默认，L3 强模型）', '--reason "原因"     为什么换档，记进历史；不写记为“未说明”'],
    examples: ['node bin/wish.js level --work work/demo L1 --reason "第 1 步连续 3 次不通过"'],
    notes: ['与档位有关的步骤（第 5 步起）已通过的会作废，需要重新检查。'],
    exit: '0；2 档位写错或不是工作目录'
  }
];
