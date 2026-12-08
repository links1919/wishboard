// wish next 的输出：动态头部（第几步、档位、上次结果、降级建议）+ 步骤卡正文 + 结尾命令。总长 ≤ 60 行。
// 步骤卡正文在 skills/wishboard/steps/<步骤 id>.md，可用的占位符：
//   {{wish}} 命令前缀；{{work}} 工作目录；{{level}} 档位；{{wish_text}} 用户原话；
//   {{questions}} spec.json 里还没处理的问题（只在 confirm 卡里用，整行替换）。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, displayPath } from '../lint/load.js';
import { STEPS, getStep, actorOf, lowerLevel, LEVEL_CN } from './steps.js';
import { FAIL_LIMIT, readWish, VERIFY_STALE_TEXT } from './state.js';
import { readJsonFile } from './files.js';
import { pendingQuestions, questionLine } from './questions.js';
import { wishCmd, quotePath } from '../cli/common.js';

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

  const fixed = head.length + body.filter((l) => l.trim() !== '{{questions}}').length + foot.length;
  const out = [...head];
  for (const l of body) {
    if (l.trim() === '{{questions}}') out.push(...questionLines(work, MAX_LINES - fixed));
    else out.push(l);
  }
  out.push(...foot);
  return out.join('\n');
}
