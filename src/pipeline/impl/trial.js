// 平面布局试布（任务 03g 审核意见二）：FP-A01 先试布、有效才提示。
//   makeTrial({ composed, library, spec, intent }) 返回一个函数 trial(floorplan)：
//   在内存里按流水线第 6、7 步的做法跑一遍（expand → wish route → expand 补缝合过孔并清理死头），
//   返回这份平面布局的实测指标；不写任何文件。第 5 步 check（src/pipeline/impl/floorplan.js）把它交给 checkFloorplan，
//   FP-A01 用它验证“挪一下确实有好处”，没有试布函数时 checkFloorplan 不给 FP-A01 提示。
import * as G from '../../geom/index.js';
import { expand } from '../../floorplan/expand.js';
import { routeDesign } from '../../route/router.js';
import { autoRoutes } from './route.js';
import { buildContext } from '../../lint/context.js';
import { inspectRouteBends } from '../../lint/routing.js';
import { runDrcLite, connectivity } from '../../drc-lite/check.js';

const r1 = (v) => Math.round(v * 10) / 10;
const countBy = (items) => {
  const m = {};
  for (const it of items) m[it.net] = (m[it.net] || 0) + 1;
  return m;
};

/** 非地过孔：不含完全落在同网络焊盘铜里的过孔（导热过孔），口径与 tools/bench-route.js 一致。 */
function nonGroundVias(ctx) {
  const inPad = (v) => ctx.pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -(Number(v.diameter) || 24) / 2));
  return ctx.vias.filter((v) => v.net && !ctx.isGround(v.net) && !inPad(v)).length;
}

/**
 * @param {{composed, library, spec, intent?: object|null, now?: Date}} o
 * @returns {(floorplan: object) => ({ok: boolean, why?: string, bends?: number, vias?: number, drc?: number, length?: number, steps?: Record<string, number>, simplifiable?: Record<string, number>})}
 */
export function makeTrial({ composed, library, spec, intent = null, now = new Date('2026-12-08T00:00:00Z') }) {
  const trial = (floorplan) => {
    const ex1 = expand({ composed, floorplan, routes: null, intent, library, spec, now, stitch: false });
    if (!ex1.ok) return { ok: false, why: '展开失败' };
    const layers = floorplan.routing && floorplan.routing.layers ? floorplan.routing.layers : undefined;
    const r = routeDesign(ex1.design, ex1.geometry, { floorplan, spec, layers, context: 'pipeline', diagnose: false });
    if (!r.ok) return { ok: false, why: '布不通' };
    const auto = autoRoutes(r);
    const ex2 = expand({ composed, floorplan, routes: { version: 1, ...auto }, intent, library, spec, now, stitch: true, trim: true, routingMeta: r.meta });
    if (!ex2.ok) return { ok: false, why: '最终展开失败' };
    const drc = runDrcLite(ex2.design, ex2.geometry).errors.length;
    const conn = connectivity(ex2.design, ex2.geometry);
    const ctx = buildContext({ design: ex2.design, geometry: ex2.geometry });
    const b = inspectRouteBends(ctx);
    const length = r1(r.autoTracks.filter((t) => t.kind !== 'fanout').reduce((s, t) => s + G.polylineLength(t.points), 0));
    return {
      ok: true,
      unconnected: conn.unconnected.length,
      bends: b.totalBends,
      vias: nonGroundVias(ctx),
      drc,
      length,
      steps: countBy(b.smallSteps),
      simplifiable: countBy(b.simplifiable)
    };
  };
  return trial;
}
