// AI 的草稿：AI 摆放、试布时留在板目录里的中间版本。看板自己去认，不要求 AI 多做什么。
// 认到的存一份到 板目录/ui/sketches/，AI 之后覆盖或删掉也能回放。正式的 placement.json 和当前复查版不算草稿。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { ensureDir, lockedSync, plain, read, save } from '../util/atomic.js';
import { parseJson } from '../util/json.js';
import { placementKey } from '../exam/run.js';
import { boardDir } from '../stages/progress.js';
import { placeOf } from './library.js';

export const KEEP = 200;
const DEPTH = 3, MAX_FILE = 3 * 1024 ** 2, FRESH = 10000;
const skipDirs = new Set(['sch', 'ui', '摆放历史', 'node_modules', '__pycache__']);
// 改图前-N、交付-xxx 是看板自己留的整套旧文件和交付件。
const skipDir = name => skipDirs.has(name) || /^(原理图核对资料|改图前-|交付-|\.)/.test(name);
// 看板和命令行自己写的数据，AI 复制到子目录里的也不用看。
const ours = new Set(['器件', '网络', '原始网络', '板子', '分组', '模块', '电路要点', '进度', '原理图位置', '沿用走线', '终审报告',
  'route-plan', 'geometry', 'metrics', 'meta', 'review', 'manual', 'final'].map(n => n + '.json'));
const official = new Set(['placement.json', 'design.json']);

const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
const num = v => Number.isFinite(v);
const xy = p => Array.isArray(p) && p.length === 2 && p.every(num);
const mtime = file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** 认出三种草稿：摆放数组、带摆放的走线、完整设计。只有走线没有摆放的也交出来，由调用方决定配哪一版摆放。 */
export function recognize(data) {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) return data.some(r => typeof r?.ref === 'string' && num(r.x) && num(r.y)) ? { place: data, tracks: [], vias: [] } : null;
  const full = !!(data.board && data.pcb), pcb = full ? data.pcb : data, place = pcb.place ?? data.place;
  const tracks = (Array.isArray(pcb.tracks) ? pcb.tracks : []).filter(t => typeof t?.net === 'string' && num(t.width) && t.width > 0 &&
    Number.isInteger(t.layer) && Array.isArray(t.points) && t.points.length > 1 && t.points.every(xy))
    .map(({ net, layer, width, points }) => ({ net, layer, width, points }));
  const vias = (Array.isArray(pcb.vias) ? pcb.vias : []).filter(v => typeof v?.net === 'string' && xy(v.at) && num(v.diameter) && num(v.drill))
    .map(({ net, at, diameter, drill }) => ({ net, at, diameter, drill }));
  if (!tracks.length && !vias.length && !(full && place)) return null;
  return { place, bottom: full ? data.meta?.wishboard?.bottomParts || {} : null, tracks, vias };
}

// 摆放统一成 [{ref,x,y,rot,side}]。[x,y,角度] 这种写法不带正反面，留空等着从同一摆放里补。
function rowsOf(place, refs, bottom) {
  const list = Array.isArray(place) ? place : Object.entries(place && typeof place === 'object' ? place : {})
    .map(([ref, p]) => Array.isArray(p) ? { ref, x: p[0], y: p[1], rot: p[2], side: bottom ? bottom[ref] ? 'bottom' : 'top' : null } : { ...p, ref });
  const rows = new Map();
  for (const r of list) if (refs.has(r?.ref) && num(r.x) && num(r.y) && !rows.has(r.ref))
    rows.set(r.ref, { ref: r.ref, x: r.x, y: r.y, rot: num(r.rot) ? (r.rot % 360 + 360) % 360 : 0, side: r.side === null ? null : r.side === 'bottom' ? 'bottom' : 'top' });
  return [...rows.values()];
}
const flat = rows => hash(placementKey(rows.map(r => ({ ...r, side: '' }))));
const routeKey = d => d.tracks.length || d.vias.length ? hash(JSON.stringify([d.tracks, d.vias])) : '';

export function sketchRoot(ctx) {
  const dir = ctx.home || ctx.schDir ? null : placeOf(ctx) || boardDir(ctx);
  return dir && fs.existsSync(path.join(dir, '器件.json')) ? dir : null;
}

// 画一版要展开整块板、查连通，大板要一两秒，放到单独的线程里，一次一版。闲下来就关掉。
function drawer() {
  let worker, idle;
  const close = () => { worker?.terminate(); worker = null; };
  return { close, draw: job => new Promise((resolve, reject) => {
    clearTimeout(idle);
    if (!worker) {
      worker = new Worker(new URL('./sketch-draw.js', import.meta.url), { execArgv: [] });
      worker.unref();
    }
    const done = fn => value => {
      for (const name of ['message', 'error', 'exit']) worker?.removeAllListeners(name);
      idle = setTimeout(close, 60000);
      idle.unref();
      fn(value);
    };
    worker.once('message', done(m => m.error ? reject(Error(m.error)) : resolve(m)));
    worker.once('error', done(e => { worker = null; reject(e); }));
    worker.once('exit', done(() => { worker = null; reject(Error('画草稿的线程退出了')); }));
    worker.postMessage(job);
  }) };
}

export function createSketches(dir, { draw, keep = KEEP } = {}) {
  const ui = path.join(dir, 'ui'), folder = path.join(ui, 'sketches'), index = path.join(folder, 'index.json');
  const at = name => path.join(dir, name), stored = (no, ext) => path.join(folder, String(no).padStart(3, '0') + ext);
  const painter = draw ? { draw, close() {} } : drawer();
  const seen = new Map();
  let book = { next: 1, rev: 0, known: [], list: [] }, bookAt = 0;
  let scanning = null, scanned = false, closed = false;

  // 摆放页和布线页是两个服务，共用一份目录；对方写过就重读。
  function sync(strict) {
    const t = mtime(index);
    if (t && t !== bookAt) try { book = read(index); bookAt = t; } catch (e) { if (strict) throw e; } // 正被另一个服务换掉，先用手上的
    return book;
  }
  function commit(fn) {
    ensureDir(ui); ensureDir(folder);
    return lockedSync(index, () => {
      const result = fn(sync(true));
      book.rev++;
      save(index, Buffer.from(JSON.stringify(book)));
      bookAt = mtime(index);
      return result;
    });
  }

  const cached = (names, make) => {
    let stamp, value;
    return () => {
      const now = names().map(mtime).join(':');
      // 正好写到一半就先用上一次的，下次再看。
      if (now !== stamp) try { value = make(); stamp = now; } catch { /* 下次再读 */ }
      return value;
    };
  };
  const refsNow = cached(() => [at('器件.json')], () => new Set(read(at('器件.json')).map(p => p.位号)));
  // 正式板：摆放（两个来源都算）、走线、是不是空的，以及第 4 步从什么时候开始。
  const formal = cached(() => ['placement.json', 'review/review.json', '进度.json'].map(at), () => {
    const refs = refsNow(), p = read(at('进度.json')), review = read(at('review/review.json'));
    const placed = rowsOf(read(at('placement.json'), []), refs), out = { keys: new Set(), routes: '', rows: placed, at: mtime(at('placement.json')) };
    if (placed.length) out.keys.add(hash(placementKey(placed)));
    if (review && /^(v\d+|alt[12])$/.test(review.current)) {
      const d = recognize(read(at('review/' + review.current + '/design.json')));
      out.rows = rowsOf(d?.place, refs, d?.bottom);
      out.keys.add(hash(placementKey(out.rows)));
      out.routes = d && routeKey(d);
    }
    out.empty = !out.rows.length;
    out.routing = !!review || p?.当前 >= 4;
    // 前几步过关之后写的走线，配的就是正式摆放。
    out.since = p?.当前 >= 4 ? Math.max(out.at, ...p.步骤.slice(0, 3).map(s => Date.parse(s.过关时间) || 0)) : Infinity;
    out.versions = review?.versions || {};
    return out;
  });

  function files() {
    const out = [];
    (function walk(folder, rel, depth) {
      let list;
      try { list = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        const file = path.join(folder, e.name), from = rel + e.name;
        // 符号链接既不是目录也不是文件，自然跳过。review/manual 是用户手动改的，不是 AI 的。
        if (e.isDirectory()) {
          if (depth < DEPTH && !skipDir(e.name) && from !== 'review/manual') walk(file, from + '/', depth + 1);
        } else if (e.isFile() && e.name.endsWith('.json') && !ours.has(e.name) && !(depth === 1 && official.has(e.name))) {
          const st = fs.lstatSync(file, { throwIfNoEntry: false });
          if (st?.isFile() && st.nlink === 1 && st.size <= MAX_FILE) out.push({ file, from, at: st.mtimeMs, stamp: st.size + ':' + st.mtimeMs });
        }
      }
    })(dir, '', 1);
    return out;
  }

  /** 读一个改过的文件；返回认出来的草稿，不是就返回空。看过的记下来，没改就不再读。 */
  function look({ file, from, at: time, stamp }) {
    const settled = Date.now() - time > FRESH, off = formal();
    const version = /^review\/([^/]+)\/design\.json$/.exec(from)?.[1];
    if (version) {
      const row = off?.versions[version];
      // review try 先写版本目录，登记要晚一会儿。用户手动保存的版本不算。
      if (!row && Date.now() - time < 600000) return null;
      if (!row || row.kind === 'manual') { seen.set(from, stamp); return null; }
    }
    let data;
    try {
      const text = fs.readFileSync(file, 'utf8');
      data = /"(ref|tracks|pcb)"/.test(text) ? parseJson(text) : null;
    } catch {
      if (settled) seen.set(from, stamp); // 坏了很久的不反复读，改过再说
      return null;
    }
    const refs = refsNow(), d = recognize(data);
    if (!refs || !off) return null;
    seen.set(from, stamp);
    if (!d) return null;
    let rows = d.place ? rowsOf(d.place, refs, d.bottom) : time > off.since ? off.rows : [];
    if (rows.length < refs.size / 2) return null;
    if (rows.some(r => !r.side)) {
      const key = flat(rows), same = sync().list.findLast(r => r.flat === key);
      const sides = new Map((same ? read(stored(same.no, '.json')).place : off.rows).map(r => [r.ref, r.side]));
      rows = rows.map(r => ({ ...r, side: r.side || sides.get(r.ref) || 'top' }));
    }
    return { from, at: time, rows, tracks: d.tracks, vias: d.vias, key: hash(placementKey(rows)), routes: routeKey(d) };
  }

  function add(d) {
    const id = d.key + (d.routes && ':' + d.routes);
    if (sync().known.includes(id)) return;
    commit(b => {
      if (b.known.includes(id)) return;
      b.known = [...b.known.slice(-4000), id];
      const off = formal(), same = off.keys.has(d.key);
      if (same && d.routes === off.routes || !d.routes && (same || b.list.some(r => r.key === d.key))) return;
      const body = Buffer.from(JSON.stringify({ place: d.rows, tracks: d.tracks, vias: d.vias }));
      // 同一摆放后来试布了走线，并到那一版。正式摆放上的试布另算新版，免得第 4 步的进展藏在旧版里。
      const old = d.routes && b.list.findLast(r => r.key === d.key && !r.routes);
      if (old && (old === b.list.at(-1) || !same)) {
        save(stored(old.no, '.json'), body);
        Object.assign(old, { routes: d.routes, routedAt: d.at, routedFrom: d.from, stats: undefined, failed: undefined });
        return;
      }
      const no = b.next++;
      save(stored(no, '.json'), body);
      b.list.push({ no, at: d.at, from: d.from, parts: d.rows.length, key: d.key, flat: flat(d.rows), routes: d.routes, ...(d.routes && { routedAt: d.at }) });
      for (const r of b.list.splice(0, b.list.length - keep)) for (const ext of ['.json', '.gz']) fs.rmSync(stored(r.no, ext), { force: true });
    });
  }

  function scan() {
    return scanning ||= (async () => {
      let started = performance.now();
      for (const f of files().filter(f => seen.get(f.from) !== f.stamp).sort((a, b) => a.at - b.at || a.from.localeCompare(b.from))) {
        const d = look(f);
        if (d) add(d);
        // 一次认很多文件时，隔一会儿就把线程让给页面请求。
        if (performance.now() - started > 15) { await new Promise(setImmediate); started = performance.now(); }
        if (closed) return;
      }
    })().catch(() => { /* 目录正在变，下次再看 */ }).finally(() => { scanning = null; scanned = true; pump(); });
  }

  // ---------------------------------------------------------------- 画图和统计：先画用户在等的，再从新到旧补齐
  const urgent = [], waiters = new Map();
  const basis = () => ['器件.json', '网络.json', '板子.json'].map(n => mtime(at(n))).join(':');
  const find = no => sync().list.find(r => r.no === no);
  const ready = r => r.stats && r.basis === basis() && plain(stored(r.no, '.gz'));
  const settle = (no, error) => {
    for (const [yes, stop] of waiters.get(no) || []) error ? stop(Error(error)) : yes();
    waiters.delete(no);
  };
  let busy = false;
  async function pump() {
    if (busy || closed) return;
    const asked = urgent.shift(), rec = asked ? find(asked) : sync().list.findLast(r => !r.stats && !r.failed);
    if (!rec || asked && ready(rec)) {
      if (!asked) return;
      settle(asked, !rec && '这一版草稿已经不在了');
      return pump();
    }
    busy = true;
    const { no, routes } = rec, stamp = basis();
    let failed = false;
    try {
      const { place, tracks, vias } = read(stored(no, '.json'));
      const page = await painter.draw({ dir, place, tracks, vias });
      if (closed) return;
      const bytes = gzipSync(JSON.stringify({ no, ...page }));
      commit(b => {
        const now = b.list.find(r => r.no === no);
        if (now?.routes !== routes) return; // 画的时候又并进了走线，重画
        save(stored(no, '.gz'), bytes);
        Object.assign(now, { stats: page.stats, basis: stamp, failed: undefined });
      });
    } catch {
      if (closed) return;
      failed = true;
      try { commit(b => { const now = b.list.find(r => r.no === no); if (now) now.failed = true; }); } catch { /* 目录写不了，下次再试 */ }
    } finally { busy = false; }
    if (failed || find(no)?.stats) settle(no, failed && '这一版画不出来');
    else if (waiters.has(no)) urgent.push(no);
    setImmediate(pump);
  }

  return {
    scan,
    close() { closed = true; painter.close(); },
    /** 轮询里带的几个数：最新是第几版、留着几版、清单改过几次、该自动跟着看哪一版（0 是不用）。 */
    state() {
      if (!scanned) setImmediate(scan);
      const { list, rev } = sync(), last = list.at(-1);
      if (!last) return undefined;
      const off = formal();
      // 正式板空着就看最新草稿；到了布线还没有走线，就看正式摆放上的、或它定下之后的试布。
      const follow = !off || off.empty ? last : !off.routes && off.routing ? list.findLast(r => r.routes && (r.routedAt > off.at || off.keys.has(r.key))) : null;
      return { last: last.no, total: list.length, rev, follow: follow?.no || 0 };
    },
    list: () => ({ rev: sync().rev, list: book.list.map(({ no, at, from, parts, routes, routedFrom, stats, failed }) => ({ no, at, from, parts, routes, routedFrom, failed, ...stats })) }),
    /** 单版页面数据，gzip 过的 JSON。只按编号在清单里找，不接受路径。 */
    async view(no) {
      const rec = Number.isSafeInteger(no) && find(no);
      if (!rec) throw Error('没有这一版草稿');
      if (!ready(rec)) {
        await new Promise((yes, stop) => {
          waiters.set(no, [...(waiters.get(no) || []), [yes, stop]]);
          urgent.push(no);
          pump();
        });
      }
      const file = stored(no, '.gz');
      plain(file);
      return fs.readFileSync(file);
    },
    /** 用户对着某一版提的意见。最后一段是原话，笔记里只记它。 */
    message({ no, refs = [], text }) {
      const rec = Number.isSafeInteger(no) && find(no);
      if (!rec) throw Error('没有这一版草稿');
      const words = typeof text === 'string' ? text.trim() : '';
      if (!words || [...words].length > 500) throw Error('请写下要求，不超过 500 字');
      const placed = new Set(read(stored(no, '.json')).place.map(r => r.ref));
      if (!Array.isArray(refs) || refs.length > placed.size || refs.some(r => !placed.has(r))) throw Error('选中的器件不在这一版里');
      const from = (rec.routedFrom && rec.routedFrom !== rec.from ? rec.from + '，走线 ' + rec.routedFrom : rec.from).replace(/[\r\n\u2028\u2029]/g, ' ');
      const some = refs.slice(0, 40).join('、') + (refs.length > 40 ? ' 等 ' + refs.length + ' 个' : '');
      const copy = 'ui/sketches/' + path.basename(stored(no, '.json'));
      return { some, words, row: { sketch: { no, from: rec.from, copy, refs } },
        summary: `用户在看 AI 的草稿第 ${no} 版（还没定；来源 ${from}，存档 ${copy}）${some && '，选中 ' + some}。用户要求：${words}` };
    }
  };
}
