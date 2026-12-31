// 从立创器件库搜器件、按编号取器件（要客户端）。取到的器件写进本机器件库（src/sch/library.js）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { connect, SCRIPTS_DIR, MIN_CLIENT_VERSION } from './index.js';
import { writeZip } from './zip.js';
import { cachedPart, extractParts, normCode, savePart } from '../sch/library.js';
import { COMMON, commonParts, hits, tokensOf, textOf } from '../sch/common-parts.js';

const SCRIPT = path.join(SCRIPTS_DIR, 'parts.js');
const noClient = (why) => Error(`用不了嘉立创EDA专业版：${why}。要 ${MIN_CLIENT_VERSION} 或更新版本；运行 node bin/wish.js doctor 看差什么，改好再重跑`);
const NET = '连不上立创器件库，检查网络后重跑';

/** 只为能放器件的最小工程：一个板、一张原理图、一个空图页。 */
export function carrierProject() {
  const rec = (type, ticket, id, body) => `${JSON.stringify({ type, ticket, id })}||${JSON.stringify(body)}|`;
  const doc = (docType, uuid, meta) => [
    `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, client: '', uuid })}|`, rec('META', 1, 'META', meta)];
  const lines = [...doc('BOARD', 'wbparts0board001', { title: 'parts', zIndex: 1 }),
    ...doc('SCH', 'wbparts0sch00001', { title: 'parts', board: 'wbparts0board001' }),
    ...doc('SCH_PAGE', 'wbparts0page0001', { title: 'P1', schematic: 'wbparts0sch00001', zIndex: 1 }),
    rec('CANVAS', 2, 'CANVAS', { originX: 0, originY: 0 })];
  return writeZip([
    ['project2.json', JSON.stringify({ title: 'parts', editorVersion: MIN_CLIENT_VERSION }), true],
    ['parts.epru', `${lines.join('\n')}\n`, true]
  ]);
}

/** 客户端进程会一直占着打开过的 eprj2，当次删不掉；客户端重启后下一次运行在这里清掉。 */
function sweep() {
  for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('wishboard-check-'))) {
    const dir = path.join(os.tmpdir(), name);
    // 只删一小时以前的，免得碰到正在取件的另一个进程
    try {
      if (fs.existsSync(path.join(dir, 'parts.eprj2')) && Date.now() - fs.statSync(dir).mtimeMs > 3600e3) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 还占着 */ }
  }
}

/** 真客户端。测试用同样形状的假对象代替。 */
export function clientDriver(env = process.env) {
  const withClient = (fn) => {
    sweep();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wishboard-parts-'));
    const drop = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch { /* 系统临时目录，删不掉不影响结果 */ } };
    try {
      const client = connect({ logDir: path.join(work, 'logs'), env });
      if (!client.ok) throw noClient(client.reason);
      if (client.mode === 'offline') throw noClient('现在是全离线模式，取不到器件，点客户端右上角的齿轮改成半离线');
      return fn(client, work, drop);
    } finally { drop(work); }
  };
  return {
    search: (words) => withClient((client) => {
      const cli = createRequire(import.meta.url)(path.join(client.skill.dir, 'scripts', 'lib', 'cli.js'));
      const bin = cli.findCli(), session = cli.openProject(bin, null);
      try {
        return cli.invoke(bin, session, `const __args=${JSON.stringify({ mode: 'search', words })};\n${fs.readFileSync(SCRIPT, 'utf8')}`, { timeout: 180000 });
      } finally { cli.closeSession(bin, session); }
    }),
    fetch: (codes) => withClient((client, work, drop) => {
      const carrier = path.join(work, 'parts.epro2');
      fs.writeFileSync(carrier, carrierProject());
      const project = client.importCopy(carrier, path.join(work, 'check'));
      try {
        // 客户端只能写系统临时目录
        const out = path.join(path.dirname(project), 'out.epro2');
        const r = client.run(project, SCRIPT, { mode: 'fetch', codes, save: out.replace(/\\/g, '/') }, { pcb: false });
        if (!r.ok) throw Error(`客户端取器件失败，重跑一次；仍失败就重启嘉立创EDA。原因：${r.error?.message || r.error}`);
        return { errors: r.value.errors, epro2: fs.existsSync(out) ? fs.readFileSync(out) : null };
      } finally { drop(path.dirname(project)); }
    })
  };
}

/** 在线结果和常用表合在一起排：小词全中的在前，再基础库，再常用件；没全中的标 approx。 */
function rank(word, online, limit) {
  const tokens = tokensOf(word);
  const basic = (c) => (/basic|基础/i.test(c) ? '基础库' : /extend|扩展/i.test(c) ? '扩展库' : c);
  const found = new Map();
  for (const i of online) {
    // C99 开头的 10 位编号是社区件，不是立创商城的
    if (!/^C\d+$/.test(i.code) || /^C99\d{8}$/.test(i.code) || found.get(i.code)?.class) continue;
    found.set(i.code, { ...i, class: basic(i.class) });
  }
  const wanted = new Set(commonParts(word));
  for (const c of COMMON) {
    const same = found.get(c.code);
    if (same) Object.assign(same, { common: true, category: c.category, value: c.value, class: c.class });
    else if (wanted.has(c)) found.set(c.code, { ...c, maker: '', description: `${c.category} ${c.value}`, common: true });
  }
  return [...found.values()]
    .map((p) => ({ p, n: hits(tokens, textOf(p)) }))
    .sort((a, b) => b.n - a.n || (b.p.class === '基础库') - (a.p.class === '基础库') || !!b.p.common - !!a.p.common)
    .slice(0, limit)
    .map(({ p: { tags, category, value, ...p }, n }) => ({ ...p, approx: n < tokens.length }));
}

/** 多个词一个会话搜完 → [{word, items}]。 */
export async function searchMany(words, { limit = 10, driver = clientDriver() } = {}) {
  let lists;
  try { lists = await driver.search(words); }
  catch (e) {
    if (/INTERNAL_ERROR|fetch|network|ERR_/i.test(e.message)) throw Error(`${NET} wish part search（${e.message.slice(0, 120)}）`);
    throw e;
  }
  return words.map((word, i) => ({ word, items: rank(word, lists[i] || [], limit) }));
}

export async function searchParts(word, options) { return (await searchMany([word], options))[0].items; }

/** ok / missing 是编号数组；reasons[编号] 是照着能做的一句话。缓存里有的不启动客户端。 */
export async function fetchParts(codes, { driver = clientDriver() } = {}) {
  const want = [...new Set(codes.map(normCode))];
  const todo = want.filter((c) => !cachedPart(c));
  const reasons = {};
  if (todo.length) {
    const { errors = {}, epro2 } = await driver.fetch(todo);
    const parts = epro2 ? extractParts(epro2, todo.filter((c) => !errors[c])) : {};
    for (const code of todo) {
      if (parts[code]) { savePart(parts[code]); continue; }
      const e = errors[code];
      reasons[code] = e?.kind === 'none' ? '立创器件库里没有这个编号，用 wish part search <型号> 核对'
        : e?.kind === 'net' ? `${NET} wish part get ${code}（${String(e.text).slice(0, 120)}）`
          : `没取到（${e?.text || '导出的工程里没有它'}），重跑 wish part get ${code}`;
    }
  }
  return { ok: want.filter((c) => !reasons[c]), missing: want.filter((c) => reasons[c]), reasons };
}

/** 批量取件：本机已有的跳过；分批取，每批取完就落盘，中断后重跑接着下。整批出错重试一次，连着两批不行就停。 */
export async function fetchMany(codes, { driver = clientDriver(), size = 40, onProgress = () => {}, wait = 15000 } = {}) {
  const want = [...new Set(codes.map(normCode))];
  const todo = want.filter((c) => !cachedPart(c));
  const reasons = {};
  let broken = 0, done = 0;
  for (let i = 0; i < todo.length; i += size) {
    const chunk = todo.slice(i, i + size);
    if (broken >= 2) {
      for (const c of chunk) reasons[c] = '前面连续出错，没有再试；重跑同一条命令接着下';
      continue;
    }
    let result, error;
    for (let t = 0; t < 2 && !result; t += 1) {
      if (t) await new Promise((r) => setTimeout(r, wait));
      try { result = await fetchParts(chunk, { driver }); }
      catch (e) {
        if (/用不了嘉立创/.test(e.message)) throw e;
        error = e;
      }
    }
    if (result) { Object.assign(reasons, result.reasons); broken = 0; }
    else {
      broken += 1;
      for (const c of chunk) reasons[c] = `整批没取到（${String(error.message).slice(0, 120)}），重跑同一条命令`;
    }
    done += chunk.filter((c) => !reasons[c]).length;
    onProgress({ done, total: todo.length, failed: Object.keys(reasons).length });
  }
  return { total: want.length, skipped: want.length - todo.length, fetched: done, missing: want.filter((c) => reasons[c]), reasons };
}

// 嘉立创贴片库的实时库存。这是网页自己在用的非公开接口，免登录，随时可能失效；失效时只当“未知”。
const STOCK_URL = 'https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList';

/** → {编号: {stock, class, min} | null}。null 是没查到结果（断网、超时、接口变了）；贴片库里没有这个编号记 stock 0。不启动客户端。 */
export async function stockOf(codes, { fetch = globalThis.fetch, timeout = 8000 } = {}) {
  const queue = [...new Set(codes)];
  const out = Object.fromEntries(queue.map((c) => [c, null]));
  const signal = AbortSignal.timeout(timeout);
  const worker = async () => {
    for (let code = queue.shift(); code; code = queue.shift()) {
      try {
        const res = await fetch(STOCK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
          body: JSON.stringify({ keyword: code, currentPage: 1, pageSize: 10 }) });
        const list = res.ok ? (await res.json())?.data?.componentPageInfo?.list : null;
        if (!Array.isArray(list)) continue;
        const hit = list.find((c) => c.componentCode === code);
        if (!hit) out[code] = { stock: 0, class: '', min: null };
        else if (Number.isFinite(hit.stockCount)) out[code] = { stock: hit.stockCount, class: { base: '基础库', expand: '扩展库' }[hit.componentLibraryType] ?? '', min: hit.leastPatchNumber ?? null };
      } catch { /* 保持未知 */ }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return out;
}

export const stockText = (s) => (!s ? '库存未知' : s.stock > 0 ? `库存 ${s.stock}` : '库存 0 缺货');

/** 给搜索结果添上库存（未知是 null），缺货的排到后面。 */
export async function withStock(groups, options) {
  const stock = await stockOf(groups.flatMap((g) => g.items.map((i) => i.code)), options);
  return groups.map(({ word, items }) => ({ word, items: items.map((i) => ({ ...i, stock: stock[i.code]?.stock ?? null }))
    .sort((a, b) => (a.stock === 0) - (b.stock === 0)) }));
}

