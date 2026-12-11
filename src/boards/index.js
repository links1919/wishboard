// 整板模板（boards/<板 id>/）：L1 档位直接使用的预设布局。
//   blocks.json         选哪些功能块、默认参数（模型在 L1 只改参数）
//   floorplan.json      板子尺寸、安装孔、各块位置
//   routes.json         可选的手工块间走线（默认空，由 wish route 自动布线）
//   layout-intent.json  需要额外补充的 meta.layout（可选）
//   README.md           设计说明
// 这里只负责读文件和把“合成 → 展开 → 自动布线（有待布线网络时）→ 检查”串起来；合成、展开、布线、检查本身在 src/compose、src/floorplan、src/route、src/lint、src/drc-lite。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../lint/load.js';
import { compose } from '../compose/index.js';
import { expand } from '../floorplan/expand.js';
import { checkFloorplan } from '../floorplan/check.js';
import { routeDesign } from '../route/router.js';
import { autoRoutes } from '../pipeline/impl/route.js';
import { runLint } from '../lint/index.js';
import { runDrcLite, connectivity } from '../drc-lite/check.js';

export const BOARDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'boards');
const FILES = { blocks: 'blocks.json', floorplan: 'floorplan.json', routes: 'routes.json', intent: 'layout-intent.json' };

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new InputError(`读不了 ${file}：${e.message}`);
  }
};

/** 列出板模板：[{id, dir, title}]，title 取 README 第一行标题。 */
export function listBoards(dir = BOARDS_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, FILES.floorplan)))
    .map((d) => {
      const readme = path.join(dir, d.name, 'README.md');
      const first = fs.existsSync(readme) ? (fs.readFileSync(readme, 'utf8').split(/\r?\n/).find((l) => l.startsWith('# ')) || '') : '';
      return { id: d.name, dir: path.join(dir, d.name), title: first.replace(/^#\s*/, '') };
    }).sort((a, b) => a.id.localeCompare(b.id));
}

/** 读一个板模板。缺 routes.json 或 layout-intent.json 时为 null。 */
export function loadBoard(id, dir = BOARDS_DIR) {
  const d = path.join(dir, id);
  if (!fs.existsSync(path.join(d, FILES.floorplan))) {
    const have = listBoards(dir).map((b) => b.id);
    throw new InputError(`没有名为 ${id} 的板模板${have.length ? `；可选：${have.join('、')}` : ''}`);
  }
  const out = { id, dir: d };
  for (const [k, f] of Object.entries(FILES)) out[k] = fs.existsSync(path.join(d, f)) ? readJson(path.join(d, f)) : null;
  return out;
}

/**
 * 合成并展开一块板（有块间待布线网络时由 wish route 自动布线并补缝合过孔），然后跑 lint、drc-lite、连通性。
 * L1 回放、板模板测试、preview-svg 和 README 里的成绩都用它。
 * @param {{spec, blocksDoc, floorplan, routes?, intent?, library, rulesDoc, prevRefMap?, now?: Date}} o
 */
export function buildAndCheck({ spec, blocksDoc, floorplan, routes = null, intent = null, library, rulesDoc, prevRefMap = null, now = new Date() }) {
  const composed = compose({ spec, blocksDoc, library, prevRefMap });
  if (!composed.design) return { ok: false, stage: 'compose', composed };
  const fp = checkFloorplan({ floorplan, composed, library, spec, routeBeauty: intent });
  const baseTracks = (routes && routes.tracks ? routes.tracks : []).filter((t) => !t.auto);
  const baseVias = (routes && routes.vias ? routes.vias : []).filter((v) => !v.auto);
  const baseTds = (routes && routes.teardrops ? routes.teardrops : []).filter((t) => !t.auto);
  const baseRoutes = { version: 1, tracks: baseTracks, vias: baseVias, ...(baseTds.length ? { teardrops: baseTds } : {}) };
  let ex = expand({ composed, floorplan, routes: baseRoutes, intent, library, spec, now, stitch: false });
  let routing = null;
  if (ex.ok && ex.pending.length > 0) {
    const layers = floorplan && floorplan.routing && floorplan.routing.layers ? floorplan.routing.layers : undefined;
    routing = routeDesign(ex.design, ex.geometry, { floorplan, spec, layers, context: 'pipeline' });
    if (routing.ok) {
      const auto = autoRoutes(routing);
      const allTds = [...baseTds, ...(auto.teardrops || [])];
      const merged = {
        version: 1,
        tracks: [...baseTracks, ...auto.tracks],
        vias: [...baseVias, ...auto.vias],
        ...(allTds.length ? { teardrops: allTds } : {})
      };
      ex = expand({ composed, floorplan, routes: merged, intent, library, spec, now, stitch: true, trim: true, routingMeta: routing.meta });
    }
  } else if (ex.ok) {
    ex = expand({ composed, floorplan, routes: baseRoutes, intent, library, spec, now, stitch: true, trim: true });
  }
  const lint = runLint({ design: ex.design, geometry: ex.geometry, rulesDoc });
  const drc = runDrcLite(ex.design, ex.geometry);
  const conn = connectivity(ex.design, ex.geometry);
  return { ok: true, composed, floorplanCheck: fp, expanded: ex, routing, lint, drc, connectivity: conn };
}

/**
 * L1：blocks.json 必须与板模板的 blocks.json 一致（实例 id、功能块、端口接法），只允许改参数。
 * @returns {Array<{where, msg, fix}>}
 */
export function boardMismatch(blocksDoc, board) {
  const out = [];
  const want = new Map(((board.blocks && board.blocks.instances) || []).map((i) => [i.id, i]));
  const got = new Map(((blocksDoc && blocksDoc.instances) || []).map((i) => [i.id, i]));
  const src = `boards/${board.id}/blocks.json`;
  for (const [id, w] of want) {
    const g = got.get(id);
    if (!g) { out.push({ where: 'blocks.json → instances', msg: `缺少板模板里的实例 ${id}（${w.block}）`, fix: `从 ${src} 复制这个实例` }); continue; }
    if (g.block !== w.block) out.push({ where: `instances（${id}）.block`, msg: `板模板里 ${id} 是 ${w.block}，这里写的是 ${g.block}`, fix: `L1 只能改参数；要换功能块，改用 L2（wish level L2）` });
    const wp = JSON.stringify(Object.entries(w.ports || {}).sort());
    const gp = JSON.stringify(Object.entries(g.ports || {}).sort());
    if (wp !== gp) out.push({ where: `instances（${id}）.ports`, msg: `端口接法与板模板不同：模板 ${JSON.stringify(w.ports)}`, fix: `照 ${src} 改回；L1 的块间走线是按模板的网络画好的` });
  }
  for (const id of got.keys()) if (!want.has(id)) out.push({ where: `instances（${id}）`, msg: `板模板 ${board.id} 里没有实例 ${id}`, fix: `删掉它，或改用 L2（模型自己摆放功能块）` });
  return out;
}
