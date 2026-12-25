// wish part：搜立创器件、按编号取到本机、看引脚表。
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';

export const command = {
  name: 'part', order: 21, summary: '立创器件：搜索、按编号取到本机器件库、看引脚表',
  usage: ['node bin/wish.js part common [词] [--json]', 'node bin/wish.js part search <词[,词…]> [--limit 10] [--json]', 'node bin/wish.js part get C2286,C6186', 'node bin/wish.js part show C2286 [--json]'],
  options: ['search、get 需要嘉立创EDA专业版和网络；common（常用器件表）和 show 不启动客户端；先查 common，没有再 search'],
  examples: ['node bin/wish.js part show C2286'],
  exit: '0 正常；1 有编号没取到或本机还没有；2 输入错误或客户端不可用',
  async run([op, ...argv], io) {
    const a = parseArgs(argv, { values: ['limit'], flags: ['json'], positional: 20 });
    if (!['common', 'search', 'get', 'show'].includes(op)) throw new InputError('需要 common、search、get、show');
    if (op === 'common') {
      const { commonParts } = await import('../../sch/common-parts.js');
      const list = commonParts(a._.join(' '));
      if (a.json) io.stdout(JSON.stringify(list, null, 2));
      else if (!list.length) io.stdout(`常用表里没有，用 wish part search ${a._.join(' ')}`);
      else for (const p of list) io.stdout([p.code, p.name, p.value, p.package, p.category, p.class].join(' | '));
      return 0;
    }
    if (!a._.length) throw new InputError(op === 'search' ? '需要搜索词' : '需要器件编号，如 C2286');
    const { partOf, cachedPart } = await import('../../sch/library.js');
    const codes = a._.join(',').split(/[,，]/).filter(Boolean);
    try {
      if (op === 'search') {
        const limit = Number(a.limit ?? 10);
        if (!(limit >= 1 && limit <= 50)) throw new InputError('--limit 取 1～50');
        const { searchMany } = await import('../../client/parts.js');
        const words = a._.join(' ').split(/[,，]/).map((w) => w.trim()).filter(Boolean);
        const groups = await searchMany(words, { limit });
        if (a.json) io.stdout(JSON.stringify(groups, null, 2));
        else for (const { word, items } of groups) {
          if (groups.length > 1) io.stdout(`== ${word}`);
          if (!items.length) io.stdout('没搜到，换个型号或更短的词再搜');
          for (const p of items) io.stdout([p.code, p.name, p.package, p.maker, p.class || '类别未知', p.description.slice(0, 60)].join(' | ') + (p.approx ? ' | 近似' : ''));
        }
        return 0;
      }
      if (op === 'get') {
        const { fetchParts } = await import('../../client/parts.js');
        const r = await fetchParts(codes);
        for (const code of r.ok) { const p = partOf(code); io.stdout(`${code} 已在本机：${p.name}，${p.value}，${p.package}，${p.pins.length} 个引脚`); }
        for (const code of r.missing) io.stdout(`${code} 失败：${r.reasons[code]}`);
        return r.missing.length ? 1 : 0;
      }
      const lack = codes.filter((c) => !cachedPart(c));
      if (lack.length) { io.stdout(`本机器件库里没有 ${lack.join('、')}：先运行 wish part get ${lack.join(',')}`); return 1; }
      const list = codes.map(partOf);
      if (a.json) io.stdout(JSON.stringify(list.map(({ docs, ...p }) => p), null, 2));
      else for (const p of list) {
        const multi = p.parts.length > 1;
        io.stdout(`${p.code} ${p.name}（${p.value}，${p.package}，位号前缀 ${p.prefix}，${p.pins.length} 个引脚${multi ? `，分 ${p.parts.length} 个部件` : ''}）`);
        for (const pin of p.pins) io.stdout(`  ${pin.num}  ${pin.name}  [${pin.at}]${multi ? `  部件 ${pin.part}` : ''}`);
      }
      return 0;
    } catch (e) { throw e instanceof InputError ? e : new InputError(e.message); }
  }
};
