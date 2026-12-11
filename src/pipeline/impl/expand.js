// 第 6 步 expand（工具步骤）：floorplan + 功能块模板 → design.json 的 pcb.place、pcb.tracks、pcb.vias 和 meta.layout（src/floorplan/expand.js）。
//   L1：用 blocks.json 的 board 指定的板模板（floorplan.json、layout-intent.json 及可选的手工 routes.json），块间未连通网络记为“待布线”，第 7 步由 wish route 自动布线；
//   L2：用模型写的 floorplan.json，块间网络记为“待布线”，第 7 步由 wish route 布线；
//   L3：同 L2，第 7 步先合并模型写的 routes.json，再由 wish route 补齐其余网络。
//   L1～L3 在这一步默认都不补缝合过孔：缝合过孔会占掉块间通道，第 7 步布线、打完扇出过孔后再补（算法不变）。
import { issue } from '../issues.js';
import { readWorkJson, composeWork, boardFor, writeWorkJson } from '../work.js';
import { checkFloorplan } from '../../floorplan/check.js';
import { expand } from '../../floorplan/expand.js';
import { boardMismatch } from '../../boards/index.js';

/** 按档位取 floorplan、routes、intent；返回 { issues, floorplan, routes, intent, source }。 */
export function layoutInputs(ctx, w, { withRoutes = false } = {}) {
  if (ctx.level === 'L1') {
    const b = boardFor(w.blocksDoc);
    if (!b.board) return { issues: b.issues };
    const mism = boardMismatch(w.blocksDoc, b.board).map((m) => issue('L1-B03', 'error', m.where, m.msg, m.fix));
    if (mism.length) return { issues: mism };
    return { issues: [], floorplan: b.board.floorplan, routes: b.board.routes, intent: b.board.intent, source: `板模板 boards/${b.board.id}`, boardId: b.board.id };
  }
  const f = readWorkJson(ctx.work, 'floorplan.json', { code: 'FP-F01', fix: '回到第 5 步' });
  if (!f.data) return { issues: f.issues };
  let routes = null;
  if (withRoutes) {
    const r = readWorkJson(ctx.work, 'routes.json', { code: 'RTE-F01', fix: '按步骤卡写 routes.json' });
    if (!r.data) return { issues: r.issues };
    routes = r.data;
  }
  return { issues: [], floorplan: f.data, routes, intent: null, source: 'floorplan.json' };
}

/**
 * 重新合成并展开，写 design.json、geometry.json。expand 与 route 共用。
 * @param {object} ctx
 * @param {{withRoutes?: boolean, routes?: object, stitch?: boolean, write?: boolean}} [o]
 *   routes：直接给出要合并的 routes（第 7 步：模型走线 + 工具走线），不读 routes.json；
 *   floorplan：用给定的平面布局代替 floorplan.json（第 7 步试失败报告里的选项用）；composed：复用已合成的结果；
 *   stitch：补 GND 缝合过孔，默认只有 L1 补（L2、L3 留到第 7 步布线之后）；write：写文件（默认 true）；
 *   trim：最终展开（块间走线已布好）时清理块内走线的死头并筛选泪滴声明（见 src/route/trim.js）；routingMeta：布线器的 meta，写进 meta.wishboard.routing
 */
export function expandWork(ctx, { withRoutes = false, routes: given = undefined, floorplan: givenFp = null, stitch = false, write = true, composed = null, trim = false, routingMeta = null } = {}) {
  const w = composed || composeWork(ctx);
  if (!w.composed) return { ok: false, issues: w.issues };
  const li = layoutInputs(ctx, w, { withRoutes: withRoutes && given === undefined });
  if (li.issues.length) return { ok: false, issues: li.issues };
  if (given !== undefined) li.routes = given;
  if (givenFp && ctx.level !== 'L1') li.floorplan = givenFp;
  const fp = checkFloorplan({ floorplan: li.floorplan, composed: w.composed, library: w.library, spec: w.spec, boardId: li.boardId || null, routeBeauty: li.intent || null });
  const fpErrors = fp.issues.filter((i) => i.level === 'error');
  if (fpErrors.length) {
    const l1fix = fpErrors.every((i) => i.code === 'FP-D02') ? '板模板不能改，按上面 FP-D02 的修改建议处理' : '板模板本身有问题，报告给开发者';
    return { ok: false, issues: [...fp.issues, issue('EXP-F01', 'error', li.source, '平面布局检查没有通过，不展开', ctx.level === 'L1' ? l1fix : '回到第 5 步改 floorplan.json')] };
  }
  const now = ctx.now ? new Date(ctx.now) : new Date();
  const ex = expand({ composed: w.composed, floorplan: li.floorplan, routes: li.routes, intent: li.intent, library: w.library, spec: w.spec, now, stitch, trim, routingMeta });
  const issues = [...fp.issues.filter((i) => i.level !== 'error'), ...ex.issues];
  if (!ex.ok) return { ok: false, issues };
  if (write) {
    writeWorkJson(ctx.work, 'design.json', ex.design);
    writeWorkJson(ctx.work, 'geometry.json', ex.geometry);
  }
  for (const n of ex.broken) {
    issues.push(issue('EXP-C01', 'error', `网络 ${n.net}`, `块内断开：${n.islands.map((g) => g.join(' ')).join(' ｜ ')}`, '功能块模板有问题（块内走线应当完整），报告给开发者'));
  }
  for (const n of ex.pending) {
    const fix = ctx.level === 'L3' ? '第 7 步在 routes.json 里连上，没写的由 wish route 补齐' : '待布线：第 7 步由 wish route 自动布线';
    issues.push(issue('EXP-C02', 'info', `网络 ${n.net}`, `块间未连通（待布线）：${n.blocks.join(' ↔ ')}`, fix));
  }
  const notes = [`布局来源：${li.source}`, ...ex.notes];
  if (write) notes.push(`已写入 design.json（${Object.keys(ex.design.pcb.place).length} 个器件、${ex.design.pcb.tracks.length} 条走线、${ex.design.pcb.vias.length} 个过孔）、geometry.json`);
  if (ex.pending.length) notes.push(`块间待布线的网络 ${ex.pending.length} 个：${ex.pending.map((n) => n.net).join('、')}`);
  return { ok: !issues.some((i) => i.level === 'error'), issues, notes, expanded: ex, floorplan: li.floorplan, spec: w.spec, composed: w };
}

export function run(ctx) {
  return expandWork(ctx);
}
