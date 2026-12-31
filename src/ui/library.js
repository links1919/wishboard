import { fromSchematic, fromPcb, recordSource } from '../stages/create.js';
import { groupOverlay } from '../placement/confirmed.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { importProject, ImportError } from '../import/index.js';
import { initReviewFromRouted, loadReviewState, loadVersionGeometry } from '../route/review.js';
import { renderRouteSvg } from '../route/preview.js';
import { ensureDir, queue, read, save, deliverable } from './events.js';
import { isPlaceDir, hasReview, reviewOf, placeName, readPlacement, evaluate, pageOf, historyOf } from './place.js';
import { load } from '../exam/pack.js';
import { bytesOf, createSheet, hasBoard, schOf, stateOf } from '../sch/workspace.js';
import { renderSheet } from '../sch/render.js';
import { note } from './live.js';
import { progress } from '../stages/progress.js';

export const uploadLimit = 50 * 1024 ** 2;
const root = fileURLToPath(new URL('../../', import.meta.url));
const samples = new Map([['51-ai', '51 核心板（AI 布的）'], ['51-hand', '51 核心板（手画）'], ['555', '555 定时器']]);

const inRepo = (dir, repo) => {
  const rel = path.relative(fs.realpathSync(repo), fs.realpathSync(dir));
  return !path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..';
};
export function home(repo = root) {
  const own = process.env.WISHBOARD_HOME;
  let dir = path.resolve(own || path.join(os.homedir(), 'WishBoard'));
  // 仓库放在用户目录下时，在 Windows 和 macOS 上正好和它同名，板子另放一处。
  if (!own && fs.existsSync(dir) && inRepo(dir, repo)) dir += '-data';
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  ensureDir(dir);
  if (inRepo(dir, repo)) throw Error('请将 WISHBOARD_HOME 设在仓库外');
  return dir;
}

// 上次用的 AI，新建板子时直接接着用。
const choice = () => path.join(home(), 'ai.json');
export const savedAI = () => read(choice());
export function saveAI({ provider, executable = '', model = '', effort = '', access = 'full', mode = 'end' }) {
  save(choice(), { provider, executable, model, effort, access, mode });
}

function catalog() {
  const dir = path.join(home(), 'recent');
  ensureDir(dir);
  return dir;
}
export function current(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error('无效的复查目录');
  const { current: version, versions } = loadReviewState(dir);
  if (!/^(v\d+|alt[12])$/.test(version) || !Object.hasOwn(versions, version)) throw Error('复查版本不存在');
  if (!fs.lstatSync(path.join(dir, version)).isDirectory()) throw Error('无效的版本目录');
  return { version, routesHash: versions[version].routesHash, boardHash: versions[version].boardHash };
}

export function placeCtx(placeDir) {
  const dir = path.resolve(placeDir);
  return { dir: path.join(dir, 'ui'), reviewDir: reviewOf(dir), workDir: null, placeDir: dir };
}
// 原理图是同一块板的第 0 步，消息放在 sch/ui。
export const schCtx = dir => ({ dir: path.join(schOf(path.resolve(dir)), 'ui'), schDir: path.resolve(dir) });
/** 板子某一步对应的看板。 */
export function boardCtx(dir, n = progress(dir).当前) {
  const review = progress(dir).已有PCB || n >= 4 && hasReview(dir);
  return review ? { dir: path.join(reviewOf(dir), 'ui'), reviewDir: reviewOf(dir), workDir: null } : placeCtx(dir);
}
export function newSheet(name, wish) {
  for (const [text, label, max] of [[name, '名称', 60], [wish, '需求', 1000]])
    if (typeof text !== 'string' || !text.trim() || text.length > max) throw Error(`请填写${label}，不超过 ${max} 字`);
  const dir = path.join(home(), randomUUID());
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    createSheet(dir, { name: name.trim(), wish: wish.trim() });
    note(dir, '用户', 0, wish); // 画 PCB 的每一步也要看得到
  }
  catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  return schCtx(dir);
}
// 摆放目录里的 review/ 是同一块板的布线阶段，记在摆放目录名下，不另起一张卡片。
export function placeOf(ctx) {
  if (ctx.placeDir) return ctx.placeDir;
  const parent = ctx.reviewDir && path.dirname(path.resolve(ctx.reviewDir));
  return parent && path.basename(ctx.reviewDir) === 'review' && !ctx.workDir && isPlaceDir(parent) ? parent : null;
}
// 每块板独立原子写入，不让并发打开两块板的服务互相覆盖最近记录。
export function remember(ctx) {
  if (ctx.schDir) {
    if (hasBoard(ctx.schDir)) return; // 板子自己的卡片已经在了
    const id = createHash('sha256').update(fs.realpathSync(ctx.schDir)).digest('hex');
    return save(path.join(catalog(), id + '.json'), { name: stateOf(ctx.schDir).名称, at: Date.now(), ctx });
  }
  const place = placeOf(ctx);
  if (place) {
    const target = placeCtx(place);
    const id = createHash('sha256').update(fs.realpathSync(place)).digest('hex');
    return save(path.join(catalog(), id + '.json'), { name: placeName(place), at: Date.now(), ctx: target });
  }
  const { dir, reviewDir, workDir } = ctx;
  const id = createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
  const { version } = current(reviewDir);
  const name = read(path.join(reviewDir, version, 'design.json')).name || path.basename(workDir || reviewDir);
  save(path.join(catalog(), id + '.json'), { name, at: Date.now(), ctx: { dir, reviewDir, workDir } });
}
function record(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('板子编号无效');
  const entry = read(path.join(catalog(), id + '.json'));
  if (!entry || !fs.lstatSync(entry.ctx.placeDir || entry.ctx.dir).isDirectory()) throw Error('找不到这块板子');
  return entry;
}
export function recentBoards() {
  const recent = [];
  for (const file of fs.readdirSync(catalog())) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const id = file.slice(0, -5);
    try {
      const { name, at, ctx } = record(id);
      const rows = queue(ctx.dir).list().filter(r => r.status === 'taken' || deliverable(r));
      const entry = { id, name, at, ctx, pending: rows.filter(r => !r.pending).length, first: rows.filter(deliverable).sort((a,b) => a.at-b.at)[0] };
      recent.push(entry);
      if (ctx.schDir) entry.stage = '原理图';
      const board = placeOf(ctx) || path.basename(ctx.reviewDir || '') === 'review' && path.dirname(ctx.reviewDir);
      if (board && fs.existsSync(path.join(schOf(board), 'ui/events.jsonl'))) {
        const sch = schCtx(board), more = queue(sch.dir).list().filter(deliverable);
        recent.push({ id, name, at, ctx: sch, alias: true, stage: '原理图', pending: more.length, first: more.sort((a,b) => a.at-b.at)[0] });
      }
      if (ctx.placeDir) {
        entry.stage = hasReview(ctx.placeDir) ? '布线中' : '摆放中';
        // 布线开始后，用户在布线看板里发的消息在 review/ui 里；同一块板两处都要能被 wait 领取。
        if (hasReview(ctx.placeDir)) {
          const route = { dir: path.join(reviewOf(ctx.placeDir), 'ui'), reviewDir: reviewOf(ctx.placeDir), workDir: null };
          const more = queue(route.dir).list().filter(r => r.status === 'taken' || deliverable(r));
          recent.push({ id, name, at, ctx: route, alias: true, stage: '布线中', pending: more.filter(r => !r.pending).length, first: more.filter(deliverable).sort((a,b) => a.at-b.at)[0] });
        }
      }
    } catch { /* 工作目录可能已移走，不阻塞其它板子 */ }
  }
  return recent.sort((a,b) => b.at - a.at);
}
export function library() {
  // 目录和请求只供本机 CLI 使用，不下发到起始页。
  const all = recentBoards(), recent = [];
  for (const { id, name, at, pending, stage, alias } of all) {
    if (alias) { recent.find(r => r.id === id).pending += pending; continue; }
    recent.push({ id, name: stage ? `${name} · ${stage}` : name, at, pending });
  }
  return { ai: savedAI()?.provider, recent, samples: Array.from(samples, ([id, name]) => ({ id, name })) };
}
function sample(id) {
  const dir = path.join(root, 'examples', 'boards', id);
  return { design: read(path.join(dir, 'design.json')), geometry: read(path.join(dir, 'geometry.json')) };
}
export function thumbnail(id) {
  let data;
  if (samples.has(id)) data = sample(id);
  else {
    const { reviewDir, placeDir, schDir } = record(id).ctx;
    if (schDir) return renderSheet(bytesOf(schDir, stateOf(schDir).当前)).svg;
    if (placeDir && !hasReview(placeDir)) return placeThumbnail(placeDir);
    const { version } = current(reviewDir);
    data = { design: read(path.join(reviewDir, version, 'design.json')), geometry: loadVersionGeometry(reviewDir, version) };
  }
  return renderRouteSvg({ ...data, interactive: true, scale: 1, margin: 56 }).svg.replace('class="numbers"', 'display="none"');
}
function placeThumbnail(placeDir) {
  const data = load(placeDir), { rows, raw, sha } = readPlacement(placeDir);
  const page = pageOf(placeDir, data, evaluate(data, rows, groupOverlay(placeDir).groups), { rawSha: sha, history: historyOf(placeDir, raw) });
  return page.svg.replace('class="numbers"', 'display="none"');
}
function createBoard(result, name, bytes) {
  const { design, geometry } = result;
  const folder = path.join(home(), randomUUID());
  const reviewDir = path.join(folder, 'review');
  fs.mkdirSync(folder, { mode: 0o700 });
  design.name = name;
  if (bytes) save(path.join(folder, 'original.epro2'), bytes);
  save(path.join(folder, 'design.json'), design);
  save(path.join(folder, 'geometry.json'), geometry);
  if (bytes) fromPcb(folder,result);
  initReviewFromRouted({ reviewDir, designObj: design, geometryObj: geometry });
  return { dir: path.join(reviewDir, 'ui'), reviewDir, workDir: null };
}
// 兼容首次没有记录示例编号的副本。只在本机生成的目录中查找，排除同名导入工程。
function previousSample(root, name) {
  for (const board of recentBoards()) {
    const base = path.dirname(board.ctx.reviewDir);
    if (board.name === name && !board.ctx.workDir && path.dirname(base) === root &&
        path.basename(board.ctx.reviewDir) === 'review' && !fs.existsSync(path.join(base, 'original.epro2'))) {
      return path.basename(base);
    }
  }
}
export function openBoard(id, restart = false) {
  if (typeof restart !== 'boolean' || (restart && !samples.has(id))) throw Error('只有示例可以重新开始');
  if (!samples.has(id)) {
    const { ctx } = record(id);
    if (ctx.schDir) return hasBoard(ctx.schDir) ? boardCtx(ctx.schDir) : ctx;
    // 摆放目录已经开始布线时，同一张卡片打开布线看板。
    if (ctx.placeDir && hasReview(ctx.placeDir)) return { dir: path.join(reviewOf(ctx.placeDir), 'ui'), reviewDir: reviewOf(ctx.placeDir), workDir: null };
    return ctx;
  }
  const root = home(), file = path.join(root, 'sample-' + id + '.json');
  const name = samples.get(id);
  if (!restart) {
    // 只记副本编号，不接受外部路径。重开历史副本不改变示例的默认目标。
    const saved = read(file);
    const folder = saved ?? previousSample(root, name);
    if (typeof folder === 'string' && /^[a-f0-9-]{36}$/.test(folder)) {
      const base = path.join(root, folder), reviewDir = path.join(base, 'review');
      if (fs.lstatSync(base, { throwIfNoEntry: false })?.isDirectory() && fs.existsSync(reviewDir)) {
        current(reviewDir);
        if (!saved) save(file, folder);
        return { dir: path.join(reviewDir, 'ui'), reviewDir, workDir: null };
      }
    }
  }
  const stamp = new Date().toLocaleString('sv-SE');
  const ctx = createBoard(sample(id), restart ? name + ' ' + stamp : name);
  save(file, path.basename(path.dirname(ctx.reviewDir)));
  return ctx;
}
export function importBoard(filename, bytes, name, board, source) {
  if (!/^[^/\\:\x00-\x1f]+\.epro2$/i.test(filename)) throw Error('请选择扩展名为 .epro2 的嘉立创工程文件');
  if (bytes.length > uploadLimit) throw Error('工程文件不能超过 50 MB');
  let result;
  try { result = importProject(bytes, { board, maxOutputLength: 128 * 1024 ** 2 }); }
  catch (err) {
    if (err instanceof ImportError && err.code !== 'IMP-E01') throw Object.assign(Error('无法导入：' + err.message), { boards: err.boards });
    throw Error('工程损坏、过大或格式不对，请从嘉立创 EDA 专业版重新导出 .epro2');
  }
  if (!result.ok) throw Error('原理图与 PCB 的连接不一致，请先在嘉立创 EDA 中同步再导入');
  if (!result.pcb?.comps.length && !result.pcb?.segs.length) {
    const folder = path.join(home(),randomUUID());
    fromSchematic(folder,result.project,name || filename.slice(0,-6));
    save(path.join(folder,'original.epro2'),bytes);
    recordSource(folder,source || path.join(folder,'original.epro2'),bytes);
    return placeCtx(folder);
  }
  if (!result.design.board) throw Error('没有找到 PCB 板框');
  const ctx = createBoard(result, name || filename.slice(0, -6), bytes);
  const folder = path.dirname(ctx.reviewDir);
  recordSource(folder,source || path.join(folder,'original.epro2'),bytes);
  return ctx;
}
