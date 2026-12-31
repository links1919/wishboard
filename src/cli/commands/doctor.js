// wish doctor：自查这台电脑上缺什么、怎么补。
import { parseArgs } from '../args.js';
import { doctor } from '../../doctor.js';

export function lines({ ok, items }) {
  const by = Object.fromEntries(items.map((i) => [i.id, i])), one = by.codex?.ok || by.claude?.ok;
  const say = (i) => {
    // 两个 AI 有一个能用就够。
    const spare = one && !i.ok && ['codex', 'claude'].includes(i.id);
    return `[${i.ok ? '好' : spare ? '不用管' : '缺'}] ${i.text}${i.ok ? '' : spare ? '（有一个 AI 能用就够）' : `。${i.fix}${i.url && !i.fix.includes(i.url) ? `：${i.url}` : ''}${i.lost ? `。没有它，${i.lost}` : ''}`}`;
  };
  const end = !ok ? '看板还打不开，先补上面标“缺”的。'
    : !one ? '看板能打开，可以看示例。要让 AI 画板，先装好并登录 Codex 或 Claude Code。'
      : !by.client?.ok ? '看板能打开，AI 能用。嘉立创EDA 装好以后才能取器件画新板。' : '都齐了。打开看板：node bin/wish.js ui';
  return [...items.map(say), end];
}

export const command = {
  name: 'doctor', order: 1, summary: '自查：Node.js、AI 和登录、嘉立创EDA、联网，差什么、怎么补',
  usage: ['node bin/wish.js doctor [--json]'],
  options: ['--json：给程序读'],
  examples: ['node bin/wish.js doctor --json'],
  exit: '0 看板能打开（缺 AI 或嘉立创EDA 会写明，不算失败）；1 看板打不开',
  async run(argv, io) {
    const a = parseArgs(argv, { values: ['only'], flags: ['json'] });
    if (!a.json) io.stdout('WishBoard 自查，要十几秒');
    const r = await doctor(a.only);
    io.stdout(a.json ? JSON.stringify(r) : lines(r).join('\n'));
    return r.ok ? 0 : 1;
  }
};
