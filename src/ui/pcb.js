import { fork } from 'node:child_process';
import * as G from '../geom/index.js';
import { copperLayers } from '../geom/layers.js';
import { connectivity, runDrcLite } from '../drc-lite/check.js';
import { edgeDistance, shapeDistance } from '../drc-lite/geometry.js';
import { partSide } from '../lint/common.js';
import { partClearance } from '../lint/dfm.js';
import { declaredWidth } from '../metrics/widths.js';
import { editRoutes } from '../route/edit.js';
import { pointShapeDist } from '../route/grid.js';
import { resolveParams } from '../route/params.js';
import { islandsOf } from '../route/router.js';
import { routesHash, trackFingerprint } from '../route/provenance.js';
import { closestPointOnSegment } from '../route/ref.js';
import { Space } from '../route/space.js';
import { moveParts } from './move.js';

const round = x => +x.toFixed(3);
const pin = p => p.ref + '.' + p.num;

// 用连通域而非焊盘数画飞线，每次并入最近的一个岛。
export function airwires(conn, pads) {
  const byId = new Map(pads.map(p => [pin(p), p.center]));
  const lines = [];
  for (const net of conn.nets) {
    if (net.connected) continue;
    const islands = net.islands.map(ids => ids.map(id => byId.get(id)).filter(Boolean)).filter(ps => ps.length);
    const seen = islands.pop();
    while (islands.length) {
      let best = Infinity, pair, index;
      islands.forEach((island, i) => {
        for (const a of seen) for (const b of island) {
          const d = G.dist(a, b);
          if (d < best) { best = d; pair = [a, b]; index = i; }
        }
      });
      lines.push({ net: net.net, pair });
      seen.push(...islands.splice(index, 1)[0]);
    }
  }
  return lines;
}

function placementErrors(space) {
  const errors = new Map();
  const list = space.ctx.partList.filter(p => p.bbox);
  const { width, height, cornerRadius } = space.ctx.board;
  const keepouts = space.fixedObs.filter(o => o.kind === 'keepout' && o.prohibit.includes('COMPONENT'));
  const vias = space.fixedObs.filter(o => o.kind === 'via');
  for (const p of space.padObs) {
    for (const v of vias) {
      if (v.net !== p.net || G.dist(p.center, v.shape.c) > p.w + p.h + v.diameter + space.p.sameNetViaToPad) continue;
      const gap = space.p.sameNetViaToPad - (pointShapeDist(v.shape.c, p.shape) - v.shape.r);
      if (gap > 0.001) errors.set(JSON.stringify([p.id, v.shape.c]), { at:p.center, gap,
        text:pin(p) + ' 和同网络过孔靠得太近，差 ' + +gap.toFixed(1) + ' mil' });
    }
  }
  for (const [i, a] of list.entries()) {
    const r = a.bbox, at = G.rectCenter(r);
    function add(id, name, gap) {
      if (gap > 0.001) errors.set(id, { at, gap, text: a.id + ' 和 ' + name + ' 靠得太近，差 ' + +gap.toFixed(1) + ' mil' });
    }
    const shape = { type:'poly', points:G.rectCorners(r) };
    add(a.id, '板边', -edgeDistance(shape, width, height, cornerRadius));
    for (const k of keepouts) {
      const side = partSide(a);
      if (k.ref === a.id || (side !== 'both' && !k.layers.includes(side === 'top' ? 1 : 2))) continue;
      if (shapeDistance(shape, k.shape) <= 0) errors.set(a.id + ':' + k.id, { at, gap:1, text:a.id + ' 进入器件禁布区 ' + k.id });
    }
    for (const b of list.slice(i + 1)) {
      const required = partClearance(a, b);
      if (required) add(a.id + ':' + b.id, b.id, required - G.rectGap(r, b.bbox));
    }
  }
  return errors;
}

export function inspect(design, geometry, baseline = null, work = false) {
  const space = new Space(design, geometry, resolveParams(), { checkOnly: true });
  const conn = connectivity(design, geometry);
  const errors = [], gaps = placementErrors(space);
  // 导入板原有的返修间距提示不升级为阻塞错误。电气 DRC 则始终全量检查。
  for (const [key, e] of gaps) if (baseline && e.gap > (baseline.get(key)?.gap || 0) + 0.001) errors.push(e);
  for (const e of runDrcLite(design, geometry).errors) {
    errors.push({ at: e.at, text: e.text + (Number.isFinite(e.threshold - e.distance) ? '，差 ' + +(e.threshold - e.distance).toFixed(1) + ' mil' : '') });
  }
  const pads = space.padObs.map(p => ({ ref: p.ref, id: pin(p), net: p.net, at: p.center, layers: p.layers }));
  const parts = space.ctx.partList.filter(p => p.bbox).map(p => ({ ref: p.id, bbox: p.bbox, at: p.place }));
  const nets = [...space.code.keys()].map(net => ({ net, width: declaredWidth(design, net)?.width ?? Number(space.rules.trackWidth), ground: space.isGround(net) }));
  return { design, geometry, work, space, conn, baseline: baseline || gaps,
    info: { pads, parts, nets, errors, unconnected: conn.unconnected, lines: airwires(conn, space.padObs) } };
}

function point(at) {
  if (!Array.isArray(at) || at.length !== 2 || !at.every(x => Number.isFinite(x) && Math.abs(x) < 1e6)) throw Error('坐标无效');
  return at.map(round);
}

function hit(space, at, layer, trackOnly = false) {
  const candidates = space.fixedObs.filter(o => (trackOnly ? o.kind === 'track' : ['pad', 'via', 'track'].includes(o.kind)) &&
    (!layer || o.layers.includes(layer)) && pointShapeDist(at, o.shape) <= 0.002);
  const o = candidates.find(o => o.kind === 'pad') || candidates.find(o => o.kind === 'via') || candidates[0];
  if (!o) return null;
  const pos = o.center || o.shape.c || closestPointOnSegment(at, o.shape.a, o.shape.b);
  return { net: o.net, at: pos.map(round), layer: layer || o.layers[0], kind: o.kind };
}

function elbow(a, b, diagonal) {
  const dx = b[0] - a[0], dy = b[1] - a[1], n = Math.min(Math.abs(dx), Math.abs(dy));
  const corner = a.map((x, i) => round(diagonal ? x + Math.sign(b[i] - x) * n : b[i] - Math.sign(b[i] - x) * n));
  return [a, corner, b].filter((p, i, all) => !i || G.dist(p, all[i - 1]) > 0.0001);
}

function routeEdit(model, op, preview) {
  const { design, geometry, space } = model;
  const doc = { version: 1, routesHash: routesHash(design), edits: [{ ...op, reason: '用户手动修改' }] };
  const result = editRoutes(design, geometry, doc, { author: true, skipMetrics: true, checkAngles: true, previewSpace: preview ? space : null });
  const issue = result.error || result.report?.failures?.[0]?.errors[0];
  if (!result.ok && !preview) throw Error(issue?.text || '不能这样修改');
  const ground = result.report?.groundVias;
  const note = ground?.yielded ? '自动地过孔让开 ' + ground.yielded + ' 个，已补回 ' + ground.restored + ' 个' : '';
  return preview ? { error: issue?.text, obstacle: issue?.obstacle } : { design: result.design, geometry, note };
}

export function draw(model, action, preview = false) {
  const { space } = model, { type, layer = 0, width } = action;
  if (layer !== 0 && !copperLayers(model.design).includes(layer)) throw Error('图层无效');
  let at = point(action.at);
  if (type === 'start') {
    const start = hit(space, at, layer);
    if (!start?.net) throw Error('不能从空白处起线，请点有网络的焊盘、走线或过孔');
    return start;
  }
  if (type === 'via') {
    const wire = hit(space, at, layer, true);
    const net = wire ? wire.net : action.net;
    if (!space.code.has(net)) throw Error('请先选择网络');
    return routeEdit(model, { op: 'draw', net, vias: [{ at: wire?.at || at }] }, preview);
  }
  if (type !== 'draw' || !layer) throw Error('布线参数无效');
  const from = point(action.from), start = hit(space, from, layer);
  if (!start?.net) throw Error('不能从空白处起线');
  const net = start.net;
  if (net !== action.net) throw Error('起点网络已改变，请重新起线');
  const target = hit(space, at, layer);
  const wrong = target && target.net !== net;
  if (target && !wrong && !action.via) at = target.at;
  const points = elbow(from, at, action.diagonal);
  const path = { points, at, end: !!target && !action.via };
  if (wrong && !action.via) {
    const error = '不能把 ' + net + ' 接到 ' + (target.net || '无网络焊盘');
    if (preview) return { ...path, error };
    throw Error(error);
  }
  const op = { op: 'draw', net, layer };
  if (points.length > 1) {
    op.points = points;
    if (width != null) {
      if (!(Number.isFinite(width) && width > 0 && width <= 1000)) throw Error('线宽无效');
      op.width = width;
    }
  } else if (!action.via) return { ...path, noop: true };
  if (action.via) op.vias = [{ at }];
  return { ...path, ...routeEdit(model, op, preview) };
}

// 只把剪掉的线宽和原先直连过孔的地焊盘记入草稿，不改设计的网络规则。
function rememberCuts(model, result, refs = []) {
  if (result.noop) return result;
  const widths = new Map(model.repair?.widths), ground = new Set(model.repair?.ground);
  const landings = new Map(model.repair?.landings);
  const kept = new Set((result.design.pcb.tracks || []).map(trackFingerprint));
  for (const t of model.design.pcb.tracks || []) {
    if (kept.has(trackFingerprint(t)) || !(t.width > 0) || declaredWidth(model.design, t.net)) continue;
    widths.set(t.net, Math.max(widths.get(t.net) || 0, Number(t.width)));
    // 导入板可能已有比焊盘宽的引出线。只允许原来的焊盘恢复原宽，不放宽其他焊盘。
    for (const p of model.space.padObs) {
      if (p.net !== t.net || !p.layers.includes(t.layer) || Math.min(p.w, p.h) >= t.width) continue;
      if ([t.points[0], t.points.at(-1)].some(at => pointShapeDist(at, p.shape) <= 0.001)) {
        landings.set(pin(p), Math.max(landings.get(pin(p)) || 0, Number(t.width)));
      }
    }
  }
  const { space } = model;
  const nets = new Set(space.padObs.filter(p => p.net && refs.includes(p.ref) && space.isGround(p.net)).map(p => p.net));
  for (const net of nets) {
    for (const island of islandsOf(space.netCopper(net))) {
      if (!island.some(o => o.kind === 'via')) continue;
      for (const o of island) if (o.kind === 'pad' && refs.includes(o.ref)) ground.add(pin(o));
    }
  }
  return { ...result, repair: { widths: [...widths], ground: [...ground], landings: [...landings] } };
}

function reconnect({ design, geometry, info, conn, space, repair }) {
  if (!info.unconnected.length) throw Error('已经全部连好');
  const ground = new Set(repair?.ground);
  const groups = [];
  for (const net of conn.nets) {
    if (net.connected || !space.isGround(net.net) || !ground.size) continue;
    // 铺铜或其他焊盘已接住的岛，以及已手动接回过孔的焊盘，都不再打孔。
    const wired = new Set(islandsOf(space.netCopper(net.net)).filter(g => g.some(o => o.kind === 'via'))
      .flatMap(g => g.filter(o => o.kind === 'pad').map(pin)));
    for (const ids of net.islands) if (ids.every(id => ground.has(id) && !wired.has(id))) groups.push(ids);
  }
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./reconnect.js', import.meta.url), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, execArgv: []
    });
    child.once('error', reject);
    child.once('exit', () => reject(Error('补线进程中断，草稿未改变')));
    child.once('message', msg => msg.error ? reject(Error(msg.error)) : resolve({ ...msg, geometry }));
    child.send({ design, geometry, only: info.unconnected, widths: repair?.widths, landings: repair?.landings, groups });
  });
}

export function applyAction(model, action) {
  switch (action.type) {
    case 'move': case 'rotate': case 'flip': return rememberCuts(model, moveParts(model, action), action.refs);
    case 'reconnect': return reconnect(model);
    case 'delete': {
      const targets = action.targets;
      if (!Array.isArray(targets) || !targets.length || targets.some(id => !/^(t[1-9]\d*(\.[1-9]\d*)?|v[1-9]\d*)$/.test(id))) throw Error('器件来自原理图，不能在这里删');
      return rememberCuts(model, routeEdit(model, { op: 'rip', targets }));
    }
    case 'via': case 'draw': return draw(model, action);
    default: throw Error('不支持的操作');
  }
}

// AI 只负责给出绝对位置；拆线、碰撞检查和补线与手动编辑共用。
export async function tryMoves(design, geometry, moves, repair) {
  if (!Array.isArray(moves) || !moves.length) throw Error('请指定要移动的器件');
  const targets = new Map();
  for (const m of moves) {
    if (!m || typeof m.ref !== 'string' || targets.has(m.ref) || Object.keys(m).some(k => !['ref','at','angle'].includes(k))) {
      throw Error('每个器件只能出现一次，只支持 ref、at 和 angle，不能翻面');
    }
    if ('angle' in m && (!Number.isFinite(m.angle) || m.angle % 90)) throw Error(m.ref + ' 的角度必须是 90° 的整数倍');
    const at = point(m.at), pos = design.pcb.place[m.ref];
    if (at.every((v,i) => v === pos?.[i]) && (m.angle == null || G.normAngle(m.angle) === (pos[2] || 0))) throw Error(m.ref + ' 位置没有变化');
    targets.set(m.ref, { at, angle: m.angle });
  }
  const base = inspect(design, geometry);
  base.repair = repair;
  const refs = [...targets.keys()];
  const moved = rememberCuts(base, moveParts(base, { refs }, targets), refs);
  const check = d => {
    const board = inspect(d, geometry, base.baseline);
    if (board.info.errors.length) throw Error(board.info.errors[0].text);
    return board;
  };
  const cut = check(moved.design);
  const result = cut.info.unconnected.length ? check((await reconnect({ ...cut, repair: moved.repair })).design) : cut;
  return { design: result.design, removed: cut.info.lines.length - base.info.lines.length,
    restored: cut.info.lines.length - result.info.lines.length, remaining: result.info.lines.length };
}
