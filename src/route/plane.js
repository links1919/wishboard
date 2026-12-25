// 四层板上接内层整层铜的两件事：大电流进出口多打孔；布完后按真实铺铜查整层铜有没有被切断。
// 就近打孔本身在 A* 里完成（astar.js 的 PLANE 终点），和信号线一起协商位置。
import { connectivity } from '../drc-lite/check.js';
import * as G from '../geom/index.js';
import { groundGroups, pourRules } from './ground.js';
import { mainPads, planeContacts, pouredPlanes } from '../metrics/planes.js';
import { unitDir } from './space.js';

const WIDTH_PER_HOLE = 30; // 12 mil 孔的孔壁截面约等于 30 mil 宽的 1 oz 走线
const MAX_HOLES = 3;
const REACH = 60;

export function holesFor(ctx, net, width) {
  const byCurrent = ctx.currentOf(net)?.mA >= 500 ? 2 : 1;
  return Math.min(MAX_HOLES, Math.max(byCurrent, Math.ceil(width / WIDTH_PER_HOLE)));
}

/** 从已有的孔直着引出一小段，在旁边再打一个。 */
function addHole(S, info, via, layers) {
  const { net, w } = info, step = S.grid.step, pitch = Math.max(S.via.D + S.clearance, S.holePitch());
  const arms = S.arms(S.netCopper(net));
  const mine = S.netCopper(net).filter((o) => o.kind === 'via').map((o) => o.shape.c);
  const first = Math.ceil(pitch / step);
  for (let k = first; k * step <= REACH; k += 1) for (const layer of layers) {
    const mask = S.maskAt(arms, [], layer, via, 'source');
    for (let d = 0; d < 8; d += 1) {
      if (!((mask >> d) & 1)) continue;
      const u = unitDir(d), len = k * step * (d & 1 ? Math.SQRT2 : 1);
      const at = [G.round(via[0] + u[0] * len, 3), G.round(via[1] + u[1] * len, 3)];
      if (mine.some((p) => G.dist(p, at) < pitch - 1e-6)) continue;
      if (!S.planeContacts.get(net)(...at) || S.checkVia(net, at).length || S.check(net, layer, via, at, w).length) continue;
      S.commit(net, { tracks: [{ layer, width: w, points: [via, at], kind: 'route' }], vias: [{ at, kind: 'route' }] });
      return true;
    }
  }
  return false;
}

export function reinforcePlaneVias(S, info, islandsOf) {
  if (!info.planeCost) return;
  const want = holesFor(S.ctx, info.net, info.w), main = mainPads(S.ctx, info.net);
  if (want < 2) return;
  const local = () => islandsOf(S.netCopper(info.net).filter((o) => o.kind !== 'plane'));
  const heavy = local().map((isl) => isl.filter((o) => o.kind === 'pad').map((o) => `${o.ref}.${o.num}`)).filter((pads) => pads.some((p) => main.has(p)));
  for (const [pad] of heavy) for (let guard = 0; guard < want; guard += 1) {
    const island = local().find((isl) => isl.some((o) => `${o.ref}.${o.num}` === pad));
    const vias = island.filter((o) => o.kind === 'via');
    // 插件脚自己就穿到内层，不用补。
    if (!vias.length || vias.length >= want || island.some((o) => o.kind === 'pad' && o.layers.length > 1)) break;
    const layersAt = (c) => island.filter((o) => o.kind === 'track' && [o.shape.a, o.shape.b].some((p) => G.dist(p, c) < 0.01)).map((o) => o.layers[0]);
    if (!vias.some((v) => addHole(S, info, v.shape.c, [...new Set(layersAt(v.shape.c))]))) break;
  }
}

/** 按真实铺铜看哪些接地焊盘还没接到内层整层地。有孔或插件脚的岛已经到了内层，不算。 */
export function looseGround(design, geometry, ctx, net) {
  const pour = ctx.pourOf(net), planes = pouredPlanes(design, ctx);
  const inner = planes.get(net), contact = planeContacts(ctx, planes).get(net);
  return groundGroups(design, geometry, pour, pourRules()).groups
    .filter((g) => !g.items.some((o) => o.layers.some((L) => inner.includes(L)) && contact(...o.at)))
    .map((g) => g.items.filter((o) => o.kind === 'pad')).filter((x) => x.length);
}

/** 连通检查已按层分岛，地铜也要在补完缝合孔后复核。 */
export function planeSplits(design, geometry, ctx, conn = connectivity(design, geometry)) {
  return conn.nets.filter((n) => n.viaPour && !n.connected).map(({ net, islands }) => ({
    net, islands, layers: [...new Set(ctx.pourOf(net).flatMap((p) => p.layers))]
  }));
}
