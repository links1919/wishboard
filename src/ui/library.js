import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { importProject, ImportError } from '../import/index.js';
import { initReviewFromRouted, loadReviewState, loadVersionGeometry } from '../route/review.js';
import { renderRouteSvg } from '../route/preview.js';
import { ensureDir, queue, read, save, deliverable } from './events.js';

export const uploadLimit = 50 * 1024 ** 2;
const root = fileURLToPath(new URL('../../', import.meta.url));
const samples = new Map([['51-ai', '51 核心板（AI 布的）'], ['51-hand', '51 核心板（手画）'], ['555', '555 定时器']]);

export function home() {
  const dir = path.resolve(process.env.WISHBOARD_HOME || path.join(os.homedir(), 'WishBoard'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  ensureDir(dir);
  const rel = path.relative(fs.realpathSync(root), fs.realpathSync(dir));
  if (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..') throw Error('请将 WISHBOARD_HOME 设在仓库外');
  return dir;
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

// 每块板独立原子写入，不让并发打开两块板的服务互相覆盖最近记录。
export function remember({ dir, reviewDir, workDir }) {
  const id = createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
  const { version } = current(reviewDir);
  const name = read(path.join(reviewDir, version, 'design.json')).name || path.basename(workDir || reviewDir);
  save(path.join(catalog(), id + '.json'), { name, at: Date.now(), ctx: { dir, reviewDir, workDir } });
}
function record(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('板子编号无效');
  const entry = read(path.join(catalog(), id + '.json'));
  if (!entry || !fs.lstatSync(entry.ctx.dir).isDirectory()) throw Error('找不到这块板子');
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
      recent.push({ id, name, at, ctx, pending: rows.filter(r => !r.pending).length, first: rows.filter(deliverable).sort((a,b) => a.at-b.at)[0] });
    } catch { /* 工作目录可能已移走，不阻塞其它板子 */ }
  }
  return recent.sort((a,b) => b.at - a.at);
}
export function library() {
  // 目录和请求只供本机 CLI 使用，不下发到起始页。
  const recent = recentBoards().map(({ id, name, at, pending }) => ({ id, name, at, pending }));
  return { recent, samples: Array.from(samples, ([id, name]) => ({ id, name })) };
}
function sample(id) {
  const dir = path.join(root, 'examples', 'boards', id);
  return { design: read(path.join(dir, 'design.json')), geometry: read(path.join(dir, 'geometry.json')) };
}
export function thumbnail(id) {
  let data;
  if (samples.has(id)) data = sample(id);
  else {
    const { reviewDir } = record(id).ctx;
    const { version } = current(reviewDir);
    data = { design: read(path.join(reviewDir, version, 'design.json')), geometry: loadVersionGeometry(reviewDir, version) };
  }
  return renderRouteSvg({ ...data, interactive: true, scale: 1, margin: 56 }).svg.replace('class="numbers"', 'display="none"');
}
function createBoard({ design, geometry }, name, bytes) {
  const folder = path.join(home(), randomUUID());
  const reviewDir = path.join(folder, 'review');
  fs.mkdirSync(folder, { mode: 0o700 });
  design.name = name;
  if (bytes) save(path.join(folder, 'original.epro2'), bytes);
  save(path.join(folder, 'design.json'), design);
  save(path.join(folder, 'geometry.json'), geometry);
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
  if (!samples.has(id)) return record(id).ctx;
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
export function importBoard(filename, bytes, name) {
  if (!/^[^/\\:\x00-\x1f]+\.epro2$/i.test(filename)) throw Error('请选择扩展名为 .epro2 的嘉立创工程文件');
  if (bytes.length > uploadLimit) throw Error('工程文件不能超过 50 MB');
  let result;
  try { result = importProject(bytes, { maxOutputLength: 128 * 1024 ** 2 }); }
  catch (err) {
    if (err instanceof ImportError && !err.message.includes('zip')) throw Error('无法导入：' + err.message);
    throw Error('工程损坏、过大或格式不对，请从嘉立创 EDA 专业版重新导出 .epro2');
  }
  if (!result.ok) throw Error('原理图与 PCB 的连接不一致，请先在嘉立创 EDA 中同步再导入');
  if (!result.pcb || !result.design.board) throw Error('没有找到 PCB，请先在工程中创建板子');
  return createBoard(result, name || filename.slice(0, -6), bytes);
}
