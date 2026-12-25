// wish part：搜立创器件、按编号取到本机、看引脚表。
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';

export const command = {
  name: 'part', order: 21, summary: '立创器件：搜索、按编号取到本机器件库、看引脚表',
  usage: ['node bin/wish.js part common [词] [--json]', 'node bin/wish.js part search <词[,词…]> [--limit 10] [--json]', 'node bin/wish.js part get C2286,C6186', 'node bin/wish.js part fetch --common [--word 词]', 'node bin/wish.js part show C2286 [--json]', 'node bin/wish.js part stock C2286,C6186 [--need 20] [--json]'],
  options: ['search、get、fetch 需要嘉立创EDA专业版和网络；common（常用器件表）和 show 不启动客户端；先查 common，没有再 search', 'search 每行带嘉立创贴片库库存；stock 查指定编号的库存，--need 是打样要用的数量（打样块数乘每块用量）。两者联网查不到时写“库存未知”', 'fetch --common 把常用表（或 --word 过滤出的部分）批量下到本机，已有的跳过，断了重跑接着下'],
  examples: ['node bin/wish.js part show C2286'],
  exit: '0 正常；1 有编号没取到、本机还没有，或库存缺货、不够、未知；2 输入错误或客户端不可用',
  async run([op, ...argv], io) {
    const a = parseArgs(argv, { values: ['limit', 'word', 'need'], flags: ['json', 'common'], positional: 20 });
    if (!['common', 'search', 'get', 'show', 'fetch', 'stock'].includes(op)) throw new InputError('需要 common、search、get、show、fetch、stock');
    if (op === 'common') {
      const { commonParts, summary } = await import('../../sch/common-parts.js');
      const list = commonParts(a._.join(' '));
      if (!a._.length && !a.json) {
        io.stdout(`常用件 ${list.length} 个，离线可查。带词过滤，如 wish part common 0603 10k、wish part common XH2.54 4P`);
        for (const line of summary()) io.stdout(line);
        io.stdout('注意：XH2.54 座实际间距 2.50 mm，别和 2.54 排针、排母混用');
        io.stdout('全部下到本机：wish part fetch --common');
        return 0;
      }
      if (a.json) io.stdout(JSON.stringify(list, null, 2));
      else if (!list.length) io.stdout(`常用表里没有，用 wish part search ${a._.join(' ')}`);
      else for (const p of list) io.stdout([p.code, p.name, p.value, p.package, p.category, p.class].join(' | '));
      return 0;
    }
    if (op === 'fetch') {
      if (!a.common) throw new InputError('用法：wish part fetch --common [--word 词]；取指定编号用 wish part get');
      const { commonParts } = await import('../../sch/common-parts.js');
      const { fetchMany } = await import('../../client/parts.js');
      const list = commonParts(a.word ?? '');
      if (!list.length) throw new InputError(`常用表里没有 ${a.word}`);
      const start = Date.now();
      let r;
      try {
        r = await fetchMany(list.map((p) => p.code), {
          onProgress: (s) => io.stdout(`进度 ${s.done}/${s.total}，失败 ${s.failed}，已用 ${Math.round((Date.now() - start) / 1000)} 秒`) });
      } catch (e) { throw new InputError(e.message); }
      const seconds = (Date.now() - start) / 1000;
      io.stdout(`共 ${r.total} 件：本机已有 ${r.skipped}，新取 ${r.fetched}，失败 ${r.missing.length}`
        + (r.fetched ? `；用时 ${Math.round(seconds)} 秒，平均每件 ${(seconds / r.fetched).toFixed(1)} 秒` : ''));
      for (const code of r.missing) io.stdout(`${code} 失败：${r.reasons[code]}`);
      return r.missing.length ? 1 : 0;
    }
    if (!a._.length) throw new InputError(op === 'search' ? '需要搜索词' : '需要器件编号，如 C2286');
    const { partOf, cachedPart } = await import('../../sch/library.js');
    const codes = a._.join(',').split(/[,，]/).filter(Boolean);
    try {
      if (op === 'search') {
        const limit = Number(a.limit ?? 10);
        if (!(limit >= 1 && limit <= 50)) throw new InputError('--limit 取 1～50');
        const { searchMany, withStock, stockText } = await import('../../client/parts.js');
        const words = a._.join(' ').split(/[,，]/).map((w) => w.trim()).filter(Boolean);
        const groups = await withStock(await searchMany(words, { limit }));
        if (a.json) io.stdout(JSON.stringify(groups, null, 2));
        else for (const { word, items } of groups) {
          if (groups.length > 1) io.stdout(`== ${word}`);
          if (!items.length) io.stdout('没搜到，换个型号或更短的词再搜');
          for (const p of items) io.stdout([p.code, p.name, p.package, p.maker, p.class || '类别未知', stockText(p.stock === null ? null : p), p.description.slice(0, 60)].join(' | ') + (p.approx ? ' | 近似' : ''));
        }
        return 0;
      }
      if (op === 'stock') {
        const need = a.need === undefined ? 0 : Number(a.need);
        if (!(Number.isInteger(need) && need >= 0)) throw new InputError('--need 是数量，如 --need 20');
        const { stockOf, stockText } = await import('../../client/parts.js');
        const { normCode } = await import('../../sch/library.js');
        const list = codes.map(normCode);
        const stock = await stockOf(list);
        if (a.json) io.stdout(JSON.stringify(stock, null, 2));
        else for (const code of list) {
          const s = stock[code];
          io.stdout([code, stockText(s), s?.class, s?.min ? `起贴 ${s.min}` : '', s && s.stock > 0 && s.stock < need ? `不够（需要 ${need}）` : ''].filter(Boolean).join(' | '));
        }
        return list.every((c) => stock[c] && stock[c].stock >= Math.max(need, 1)) ? 0 : 1;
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
