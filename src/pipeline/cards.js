// wish next 的输出：动态头部（第几步、档位、上次结果、降级建议）+ 步骤卡正文 + 结尾命令。总长 ≤ 60 行。
// 步骤卡正文在 skills/wishboard/steps/<步骤 id>.md，可用的占位符：
//   {{wish}} 命令前缀；{{work}} 工作目录；{{level}} 档位；{{wish_text}} 用户原话；
//   {{questions}} spec.json 里还没处理的问题（只在 confirm 卡里用，整行替换）；
//   {{route_options}} 第 7 步上次布不通时，reports/route.json 里的失败报告和选项（只在 route 卡里用，整行替换；没有失败时去掉这一行）。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, displayPath } from '../lint/load.js';
import { STEPS, getStep, actorOf, lowerLevel, LEVEL_CN } from './steps.js';
import { FAIL_LIMIT, readWish, VERIFY_STALE_TEXT } from './state.js';
import { readJsonFile } from './files.js';
import { pendingQuestions, questionLine } from './questions.js';
import { wishCmd, quotePath } from '../cli/common.js';
import { formatFailure } from '../route/report.js';

export const CARDS_DIR = path.join(PACKAGE_ROOT, 'skills', 'wishboard', 'steps');
export const MAX_LINES = 60;

export function cardPath(stepId) {
  return path.join(CARDS_DIR, `${stepId}.md`);
}

export function readCard(stepId) {
  let t = fs.readFileSync(cardPath(stepId), 'utf8');
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  return t.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

const ACTOR_CN = { model: '模型来做', tool: '工具来做' };

function questionLines(work, budget) {
  const r = readJsonFile(path.join(work, 'spec.json'));
  if (!r.ok) return ['（还没有 spec.json：先完成第 1 步）'];
  const pend = pendingQuestions(r.data);
  if (!pend.length) return ['（spec.json 里没有待处理的问题：直接运行 check）'];
  const lines = [`待问用户的问题共 ${pend.length} 条（一次性问完）：`];
  const room = Math.max(1, budget - 1);
  const shown = pend.length > room ? pend.slice(0, room - 1) : pend;
  for (const q of shown) lines.push(`- ${questionLine(q)}`);
  if (shown.length < pend.length) lines.push(`- ……还有 ${pend.length - shown.length} 条，见 spec.json 的 questions`);
  return lines;
}

/** 第 7 步上次布不通：把失败报告和选项原样列成选择题。 */
function routeOptionLines(work, rec, budget) {
  if (!rec.last || rec.last.ok || !(rec.last.codes || []).includes('RTE-R01')) return [];
  const r = readJsonFile(path.join(work, 'reports', 'route.json'));
  if (!r.ok || !Array.isArray(r.data.failures) || !r.data.failures.length) return [];
  const fails = r.data.failures;
  const lines = [`## 上次布线没有布通（${fails.length} 个网络）：每个网络照下面的选项选一个`];
  for (const f of fails) {
    const block = formatFailure(f);
    if (lines.length + block.length > budget - 1) {
      lines.push(`……另有 ${fails.length - fails.indexOf(f)} 个网络，见 reports/route.json 的 failures`);
      break;
    }
    lines.push(...block);
  }
  lines.push('选了改 floorplan.json 的选项：改完运行 check，流水线回到第 5 步重新检查；没有合适的选项就把错误原文发给用户。');
  return lines;
}

/**
 * @param {string} work
 * @param {object} state
 * @param {{notes?: string[], implemented: (id: string) => boolean, blocked?: string|null}} o
 *   blocked：这一步虽已实现，但前提不满足（例如功能块库是空的）时的原因，卡片会让模型停下。
 */
export function renderNext(work, state, { notes = [], implemented, blocked = null }) {
  const workShown = quotePath(displayPath(work));
  const cmd = wishCmd();
  const head = [];
  if (state.current === null) {
    head.push('WishBoard：全部步骤都已完成。');
    head.push(`最终报告：${workShown}/reports/verify.md（由 wish verify 生成）`);
    return head.join('\n');
  }
  const step = getStep(state.current);
  const rec = state.steps[step.id];
  const actor = actorOf(step, state.level);
  head.push(`WishBoard 第 ${step.n}/${STEPS.length} 步：${step.id} —— ${step.title}（${ACTOR_CN[actor]}）`);
  head.push(`工作目录：${workShown}　档位：${state.level}　本步已检查 ${rec.attempts} 次${state.verified ? '　已校验（verify 通过）' : ''}${state.done ? '　已完成（done）' : ''}`);
  if (state.verify_stale) head.push(`注意：${VERIFY_STALE_TEXT}（改动：${state.verify_stale.files.join('、')}）`);
  for (const n of notes) head.push(`注意：${n}`);
  if (rec.stale_reason) head.push(`注意：这一步之前通过过，但已作废：${rec.stale_reason}`);
  if (rec.last && !rec.last.ok) {
    head.push(`上次检查：不通过（${rec.last.errors} 个错误：${rec.last.codes.join('、') || '—'}）。完整错误再运行一次 check 查看`);
  }
  if (rec.failures >= FAIL_LIMIT) {
    // 只列当前档位真正可行的选项：L1 已是最低档，不能再降
    const lower = lowerLevel(state.level);
    const options = [];
    if (lower) options.push(`从 ${state.level} 降一级：${cmd} level --work ${workShown} ${lower} --reason "第 ${step.n} 步连续 ${rec.failures} 次不通过"　${LEVEL_CN[lower]}`);
    options.push('把 check 的错误原文发给用户，问用户怎么办');
    if (options.length === 1) {
      head.push(`这一步已连续 ${rec.failures} 次不通过。不要再猜，下一步：${options[0]}${lower ? '' : `（${state.level} 已是最低档，不能再降）`}`);
    } else {
      head.push(`这一步已连续 ${rec.failures} 次不通过。不要再猜，${['', '', '二', '三'][options.length]}选一：`);
      options.forEach((o, i) => head.push(`  ${'①②③'[i]} ${o}`));
    }
  }
  const impl = implemented(step.id);
  if (!impl) {
    head.push(`实现状态：尚未实现（${step.plannedIn || '未排期'}）。现在停下，向用户报告“流水线停在第 ${step.n} 步 ${step.id}（尚未实现）”，不要自己手写这一步的文件`);
  } else if (blocked) {
    head.push(`现在停下：${blocked}。向用户报告“流水线停在第 ${step.n} 步 ${step.id}”，不要自己编造这一步的文件`);
  }
  head.push('────────');

  let wishText = '';
  try { wishText = readWish(work); } catch { wishText = '（缺少 wish.txt）'; }
  const body = readCard(step.id)
    .replaceAll('{{wish}}', cmd)
    .replaceAll('{{work}}', workShown)
    .replaceAll('{{level}}', state.level)
    .replaceAll('{{wish_text}}', wishText)
    .split('\n');

  const foot = ['────────', impl
    ? `做完后运行：${cmd} check --work ${workShown}`
    : `这一步尚未实现。状态随时可看：${cmd} status --work ${workShown}`];

  const holes = ['{{questions}}', '{{route_options}}'];
  const fixed = head.length + body.filter((l) => !holes.includes(l.trim())).length + foot.length;
  const out = [...head];
  for (let i = 0; i < body.length; i += 1) {
    const l = body[i];
    if (l.trim() === '{{questions}}') out.push(...questionLines(work, MAX_LINES - fixed));
    else if (l.trim() === '{{route_options}}') {
      const opts = routeOptionLines(work, rec, MAX_LINES - fixed);
      out.push(...opts);
      if (!opts.length && i + 1 < body.length && body[i + 1].trim() === '') i += 1; // 没有失败报告：连同后面的空行一起去掉
    } else out.push(l);
  }
  out.push(...foot);
  return out.join('\n');
}
