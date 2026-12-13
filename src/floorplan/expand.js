// wish expand（流水线第 6 步）：floorplan.json + 功能块模板 → design.json 的 pcb.place、pcb.tracks、pcb.vias 和 meta.layout。
//
//   1. 各块模板按 x、y、rot 变换到板坐标；
//   2. 按 floorplan.mounting 在四角放安装孔块（mounting-holes），孔心位置满足 WL-MECH-003；
//   3. 生成 meta.layout：connectors（块的 pcb.edge 声明加上旋转）、powerPaths（compose 生成）、keepouts、silk、mounting、
//      testPoints、throughHole、pours（两面 GND，铺铜由任务 04 在客户端生成）；
//   4. 有 routes.json 时（L3，或 L1 板模板自带）把块间走线合并进来；
//   5. 最终展开（trim: true，布线之后）：清理块内固定走线上的死头（src/route/trim.js，WL-RTE-018），并按实际的 T 形接头筛选泪滴声明；
//   6. 在空白的 200 mil 网格里补 GND 缝合过孔（WL-RTE-012 同一套网格）；
//   7. 对整板跑连通性检查。L2 的块间网络还没有走线，记为“待布线”。
// expand 总是从 compose 的结果重新展开，所以反复运行结果相同（幂等）。
import * as G from '../geom/index.js';
import { issue } from '../pipeline/issues.js';
import { instantiate } from '../blocks/instantiate.js';
import { buildContext } from '../lint/context.js';
import { SCREWS } from '../lint/common.js';
import { connectivity } from '../drc-lite/check.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { inspectDeadEnds } from '../lint/deadend.js';
import { trimDeadEnds } from '../route/trim.js';
import { assignRefs } from '../compose/index.js';
import { makeTransform } from './transform.js';
import { groundWidth } from '../metrics/widths.js';

export const MOUNTING_BLOCK = 'mounting-holes';
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const r1 = (v) => Math.round(v * 10) / 10;
const down5 = (v) => Math.floor(v / 5 + 1e-9) * 5;
const clone = (v) => JSON.parse(JSON.stringify(v));

/** 板子尺寸（mil），保留 0.1 mil。 */
export const boardMil = (fp) => ({ W: r1(G.mm2mil(fp.board.width_mm)), H: r1(G.mm2mil(fp.board.height_mm)) });

/** 默认螺钉：短边 ≥ 30 mm 用 M3，否则 M2.5（与 lint 的 screwSpec 一致）。 */
export function defaultScrew(fp) {
  return Math.min(fp.board.width_mm, fp.board.height_mm) >= 30 ? 'M3' : 'M2.5';
}

export function mountingOf(fp, spec) {
  const m = isObj(fp.mounting) ? fp.mounting : {};
  const specType = spec && spec.mechanical && spec.mechanical.mounting && spec.mechanical.mounting.type;
  const type = m.type || (['grounded', 'isolated', 'none'].includes(specType) ? specType : 'grounded');
  return { type, screw: m.screw || defaultScrew(fp), count: type === 'none' ? 0 : 4 };
}

/** 四个安装孔的孔心（左下、右下、左上、右上），离两条板边 ≥ edge，取 5 mil 网格。 */
export function holeCenters(W, H, edge) {
  const xr = down5(W - edge); const yt = down5(H - edge);
  return [[edge, edge], [xr, edge], [edge, yt], [xr, yt]];
}

/** 块在板上的外框（模板 bbox 经过变换）。 */
export function placedBBox(x, at) {
  return makeTransform(at).rect(x.inst.pcb.bbox);
}

/**
 * @param {object} o
 * @param {object} o.composed compose() 的结果（design、geometry、ordered、refMap）
 * @param {object} o.floorplan floorplan.json
 * @param {object|null} [o.routes] routes.json
 * @param {object|null} [o.intent] 额外的 meta.layout（板模板的 layout-intent.json）
 * @param {object} o.library 功能块库（取安装孔块）
 * @param {object|null} [o.spec]
 * @param {Date} [o.now] 写进丝印的日期
 * @param {boolean} [o.stitch] 补 GND 缝合过孔（默认 true）。L2、L3 的第 6 步传 false：先布线、打扇出过孔，第 7 步再补，免得过孔占掉块间通道
 * @param {boolean} [o.trim] 最终展开（块间走线已经布好）：清理块内固定走线上的死头，并按实际 T 形接头筛选泪滴声明（默认 false；
 *   第 6 步的展开不能清理：那时块间还没布线，所有锚点引线都是“悬空”的）。流水线第 7 步、板模板展开、基准都在最终展开时传 true
 * @param {object|null} [o.routingMeta] 布线器的 meta（routeDesign 返回的 meta），写进 design.meta.wishboard.routing；清理死头删掉整条走线时据此修正 auto.tracks.from
 */
export function expand({ composed, floorplan, routes = null, intent = null, library, spec = null, now = new Date(), stitch = true, trim = false, routingMeta = null }) {
  const issues = [];
  const notes = [];
  const design = clone(composed.design);
  const geometry = clone(composed.geometry);
  const { W, H } = boardMil(floorplan);
  design.board = { width: W, height: H, layers: 2 };
  const place = {};
  const tracks = [];
  const vias = [];
  const keepouts = [];
  const connectors = [];
  const silk = [];
  const testPoints = [];
  const throughHole = [];
  const teardrops = [];
  const anchors = {};
  const placed = [];
  const trackOrigins = []; // 块内固定走线来自哪个块实例（清理死头时写进记录）

  for (const x of composed.ordered) {
    const at = floorplan.blocks[x.id];
    if (!at) { issues.push(issue('EXP-B01', 'error', `floorplan.blocks.${x.id}`, `实例 ${x.id} 没有位置`, `在 floorplan.json 的 blocks 里加上 "${x.id}": { "x": …, "y": …, "rot": 0 }`)); continue; }
    const T = makeTransform({ x: at.x, y: at.y, rot: at.rot || 0 });
    const pcb = x.inst.pcb;
    for (const [ref, [lx, ly, lr]] of Object.entries(pcb.place || {})) place[x.mapRef(ref)] = [...T.pt([lx, ly]), T.angle(lr)];
    for (const t of pcb.tracks || []) { tracks.push({ net: x.mapNet(t.net), layer: t.layer, width: t.width, points: t.points.map(T.pt) }); trackOrigins.push(x.id); }
    for (const v of pcb.vias || []) vias.push({ net: x.mapNet(v.net), at: T.pt(v.at), diameter: v.diameter || 24, drill: v.drill || 12 });
    for (const k of pcb.keepouts || []) keepouts.push(transformKeepout(k, T, x));
    for (const [p, a] of Object.entries(pcb.anchors || {})) anchors[`${x.id}.${p}`] = { at: T.pt(a), net: x.it.ports[p], inst: x.id, port: p };
    if (pcb.edge && pcb.edge.required) {
      const facing = pcb.edge.facing ? T.dir(pcb.edge.facing) : T.dir(sideDir(pcb.edge.side));
      const ref = x.mapRef(pcb.edge.ref);
      const c = { ref, role: pcb.edge.role || 'user-facing', edge: G.NORMAL_EDGE[T.dir(sideDir(pcb.edge.side))], facing };
      if (c.role === 'internal') c.cableFrom = facing;
      if (pcb.edge.overhang) c.overhang = pcb.edge.overhang;
      if (pcb.edge.evidence) c.evidence = pcb.edge.evidence;
      if (pcb.edge.confirmed === false) c.confirmed = false;
      if (pcb.edge.note) c.note = pcb.edge.note;
      connectors.push(c);
    }
    for (const s of pcb.silk || []) {
      const m = { ...s };
      if (m.near) m.near = x.mapRef(m.near);
      if (m.ref) m.ref = x.mapRef(m.ref);
      if (m.pad && m.pad.includes('.')) { const [pr, pn] = m.pad.split('.'); m.pad = `${x.mapRef(pr)}.${pn}`; }
      if (m.kind === 'designator' && m.ref) m.text = m.ref;
      if (Array.isArray(m.at) && m.at.length === 2) m.at = T.pt(m.at);
      if (m.side && sideDir(m.side)) m.side = G.NORMAL_EDGE[T.dir(sideDir(m.side))];
      if (typeof m.angle === 'number') m.angle = T.angle(m.angle) % 180;
      silk.push(m);
    }
    for (const t of pcb.testPoints || []) testPoints.push({ net: x.mapNet(t.net), pad: `${x.mapRef(t.pad.split('.')[0])}.${t.pad.split('.')[1]}`, ...(t.note ? { note: t.note } : {}) });
    for (const r of pcb.throughHole || []) throughHole.push(r.includes('.') ? `${x.mapRef(r.split('.')[0])}.${r.split('.')[1]}` : x.mapRef(r));
    for (const td of pcb.teardrops || []) {
      teardrops.push({
        at: T.pt(td.at),
        net: x.mapNet(td.net),
        layer: Number(td.layer) === 2 ? 2 : 1,
        trunkWidth: Number(td.trunkWidth),
        branchWidth: Number(td.branchWidth),
        ...(td.note ? { note: td.note } : {})
      });
    }
    placed.push({ id: x.id, title: x.title, bbox: T.rect(pcb.bbox) });
  }

  const blockTrackCount = tracks.length;

  // ---------------------------------------------------------------- 安装孔
  const mount = mountingOf(floorplan, spec);
  const holes = [];
  if (mount.type !== 'none') {
    const entry = library.blocks.get(MOUNTING_BLOCK);
    if (!entry) {
      issues.push(issue('EXP-M01', 'error', 'floorplan.mounting', `功能块库里没有 ${MOUNTING_BLOCK}，无法放安装孔`, '恢复 blocks/mounting-holes，或把 mounting.type 写成 none'));
    } else {
      const inst = instantiate(entry.block, { screw: mount.screw, type: mount.type });
      if (inst.problems.length) issues.push(...inst.problems.map((p) => issue(p.code, 'error', 'floorplan.mounting', p.msg, p.fix)));
      else {
        const g = inst.mounting;
        const centers = holeCenters(W, H, g.edge);
        const hx = centers.map((c, i) => ({ id: `mh${i + 1}`, inst: { ...inst, parts: inst.parts } }));
        const prev = design.meta.wishboard.refMap || {};
        const refMap = assignRefs([...composed.ordered.map((x) => ({ id: x.id, inst: x.inst })), ...hx], prev);
        design.meta.wishboard.refMap = refMap;
        const localRef = entry.block.pcb.mounting.ref;
        centers.forEach((c, i) => {
          const id = `mh${i + 1}`;
          const ref = refMap[`${id}.${localRef}`];
          const part = clone(inst.parts.find((p) => p.id === localRef));
          part.id = ref;
          design.parts.push(part);
          design.blocks.push({ title: `安装孔 ${ref}`, parts: [ref], desc: `${MOUNTING_BLOCK} ${entry.block.version}，${mount.screw} ${mount.type === 'grounded' ? '接地' : '绝缘'}` });
          place[ref] = [c[0], c[1], 0];
          const T = makeTransform({ x: c[0], y: c[1], rot: 0 });
          for (const v of inst.pcb.vias) vias.push({ net: v.net, at: T.pt(v.at), diameter: v.diameter, drill: v.drill });
          for (const k of inst.pcb.keepouts) keepouts.push({ ...transformKeepout(k, T, null), ref });
          // 原理图：安装孔排在页面右侧（x ≈ 1130，功能块框外的空白列），每个孔一个框。
          // 任务 04 实测：不画框时官方 build.js 的原理图版面检查报 L002（器件不在任何块框内）错误，构建不通过；
          // 官方只把宽、高都大于 80 的矩形当作块框，而右侧空白列只有 65 宽（功能块框排到 x = 1105，A4 图框宽 1170），
          // 所以框取 82 × 85，右边超出图框边线 18（只影响外观，官方检查不报错）。四个框上下间隔 5，不与功能块框重叠。
          // 器件范围包括位号文字（在符号上方约 27～34）：符号放在框内偏下（oy = sy − 20），位号和下方的 GND 符号都留在框里。
          const sx = 1110; const sy = 700 - 90 * i; const oy = sy - 20;
          const lp = inst.sch.place[localRef];
          design.sch.place[ref] = [lp[0] + sx, lp[1] + oy, lp[2] || 0];
          if (design.sch.frames) design.sch.frames[String(design.blocks.length)] = [1106, sy - 25, 1188, sy + 60];
          for (const w of inst.sch.wires || []) design.sch.wires.push({ net: w.net, points: w.points.map(([px, py]) => [px + sx, py + oy]), ...(w.label !== undefined ? { label: w.label } : {}) });
          for (const f of inst.sch.flags || []) design.sch.flags.push({ net: f.net, at: [f.at[0] + sx, f.at[1] + oy], kind: f.kind });
          for (const gp of inst.geometry.parts) geometry.parts.push({ ...clone(gp), ref });
          for (const fp of inst.geometry.footprints) geometry.footprints.push({ ...clone(fp), ref });
          holes.push({ ref, at: c, r: g.keepoutR, drill: g.drill, pad: g.pad });
          design.meta.wishboard.instances[id] = { block: MOUNTING_BLOCK, version: entry.block.version, title: `安装孔 ${ref}`, params: { screw: mount.screw, type: mount.type }, ports: {} };
        });
        if (mount.type === 'grounded' && !Object.values(design.powers || {}).includes('down')) {
          // 板上只有安装孔时（单块检查），GND 由安装孔块引入
          design.powers = { ...(design.powers || {}), GND: 'down' };
          design.nets = { ...(design.nets || {}), GND: design.nets && design.nets.GND ? design.nets.GND : { width: groundWidth(0) } };
        }
        notes.push(`四角放 ${mount.screw} ${mount.type === 'grounded' ? '接地' : '绝缘'}安装孔 ${holes.map((h) => h.ref).join('、')}：孔心离板边 ${g.edge} mil（≥ max(3 mm, 禁布半径 ${g.keepoutR} mil)${mount.type === 'grounded' ? '，并让过孔环离板边 ≥ 12 mil' : ''}），钻孔 ${g.drill} mil，焊盘 ${g.pad} mil`);
      }
    }
  }

  // ---------------------------------------------------------------- 块间走线（routes.json）
  let routed = 0;
  if (routes) {
    const end = (e, where) => {
      if (Array.isArray(e)) return { at: e.map(Number), net: null };
      const a = anchors[e];
      if (!a) {
        issues.push(issue('EXP-R01', 'error', where, `端点 ${e} 没有锚点`, `只能写 floorplan 里实例的端口：${Object.keys(anchors).join('、') || '（无）'}`));
        return null;
      }
      return a;
    };
    routes.tracks.forEach((t, i) => {
      const where = `routes.tracks[${i}]`;
      const a = end(t.from, `${where}.from`);
      const b = end(t.to, `${where}.to`);
      if (!a || !b) return;
      for (const e of [a, b]) {
        if (e.net && e.net !== t.net) issues.push(issue('EXP-R02', 'error', where, `端点 ${e.inst}.${e.port} 接的是 ${e.net}，走线写的是 ${t.net}`, `把 net 改成 ${e.net}，或换一个端点`));
      }
      tracks.push({ net: t.net, layer: t.layer, width: t.width, points: [a.at, ...(t.via || []).map((p) => p.map(Number)), b.at] });
      routed += 1;
    });
    for (const v of routes.vias || []) vias.push({ net: v.net, at: v.at.map(Number), diameter: v.diameter || 24, drill: v.drill || 12 });
    for (const td of routes.teardrops || []) {
      teardrops.push({
        at: td.at.map(Number),
        net: td.net,
        layer: Number(td.layer) === 2 ? 2 : 1,
        trunkWidth: Number(td.trunkWidth),
        branchWidth: Number(td.branchWidth),
        ...(td.note ? { note: td.note } : {})
      });
    }
    if (routed) notes.push(`合并 routes.json：${routed} 条块间走线、${(routes.vias || []).length} 个过孔`);
  }

  // ---------------------------------------------------------------- meta.layout
  for (const k of floorplan.keepouts || []) keepouts.push({ kind: k.kind || 'generic', rect: k.rect, reason: k.reason, source: 'floorplan.json' });
  const sname = (floorplan.silk && floorplan.silk.boardName) || design.name;
  const sver = (floorplan.silk && floorplan.silk.version) || 'V1.0';
  const date = now.toISOString().slice(0, 10);
  silk.push({ kind: 'board', text: `${sname} ${sver} ${date}`, near: null });
  const hasGround = Object.entries(design.powers || {}).some(([, d]) => d === 'down');
  const groundNet = Object.entries(design.powers || {}).find(([, d]) => d === 'down');
  const layout = {
    ...design.meta.layout,
    connectors,
    keepouts,
    mounting: mount.type === 'none' ? { type: 'none', count: 0 } : { type: mount.type, screw: mount.screw, count: holes.length, washer: true },
    silk,
    testPoints,
    throughHole,
    ...(teardrops.length ? { teardrops } : {}),
    ...(hasGround ? { pours: [{ net: groundNet[0], layers: [1, 2], outline: [0, 0, W, H], note: '两面地铜：由任务 04 在客户端生成（官方 eda.js pour），design.json 里只是声明' }] } : {})
  };
  if (intent) mergeIntent(layout, intent);
  if (Array.isArray(layout.teardrops)) layout.teardrops = normalizeTeardrops(layout.teardrops);
  design.meta.layout = layout;
  design.meta.wishboard.stage = 'expand';
  design.meta.wishboard.floorplan = { board: floorplan.board, blocks: Object.fromEntries(placed.map((p) => [p.id, { ...floorplan.blocks[p.id], bbox: p.bbox }])), holes };
  design.meta.wishboard.anchors = Object.fromEntries(Object.entries(anchors).map(([k, v]) => [k, v.at]));
  design.pcb = { mode: 'routed', rules: design.pcb.rules, place, tracks, vias };

  // ---------------------------------------------------------------- 最终展开：清理死头、按实际 T 形接头筛选泪滴声明（先于缝合过孔：缝合过孔看的是剪完之后的走线）
  const trimInfo = trim ? finalizeBoard(design, geometry, { blockTrackCount, origins: trackOrigins }) : null;
  if (routingMeta || (trimInfo && trimInfo.trimmed.length)) {
    const m = routingMeta ? clone(routingMeta) : {};
    if (trimInfo) {
      if (m.auto && m.auto.tracks) m.auto.tracks.from -= trimInfo.removedOrig.filter((i) => i < m.auto.tracks.from).length;
      if (m.provenance && Array.isArray(m.provenance.tracks)) {
        const drop = new Set(trimInfo.removedOrig);
        m.provenance.tracks = m.provenance.tracks.filter((_, idx) => !drop.has(idx));
      }
      m.trimmed = trimInfo.trimmed;
      if (m.teardrops !== undefined) m.teardrops = trimInfo.teardrops.after;
    }
    design.meta.wishboard.routing = m;
  }
  if (trimInfo && trimInfo.trimmed.length) {
    const cut = trimInfo.trimmed.reduce((a, e) => a + e.removed_mil, 0);
    notes.push(`清理死头 ${trimInfo.trimmed.length} 处（块内锚点引线没被布线用到，剪掉 ${r1(cut)} mil）：${trimInfo.trimmed.map((e) => `${e.net}@(${e.at.join(', ')})${e.whole ? '整条删除' : `剪到(${e.to.join(', ')})`}`).join('；')}`);
  }
  if (trimInfo && trimInfo.skipped.length) notes.push(`清理死头：${trimInfo.skipped.map((e) => `${e.net}：${e.why}`).join('；')}`);

  // ---------------------------------------------------------------- 缝合过孔
  const added = stitch ? stitchVias(design, geometry) : 0;
  if (!stitch) notes.push('缝合过孔留到布线之后再补（第 7 步）');
  if (added) notes.push(`在空白的 200 mil 网格中心补了 ${added} 个 GND 缝合过孔（WL-RTE-012）`);

  // ---------------------------------------------------------------- 连通性
  const conn = connectivity(design, geometry);
  const instOfPad = new Map();
  for (const x of composed.ordered) for (const p of x.inst.parts) instOfPad.set(x.mapRef(p.id), x.id);
  const pending = [];
  const broken = [];
  for (const n of conn.nets.filter((q) => !q.connected)) {
    // 每个孤岛只含一个块的焊盘、且各孤岛属于不同块 → 块间未布线；否则是块内断开
    const owners = n.islands.map((isl) => new Set(isl.map((pad) => instOfPad.get(pad.split('.')[0]) || pad.split('.')[0])));
    const interBlock = owners.every((s) => s.size === 1) && new Set(owners.map((s) => [...s][0])).size === owners.length;
    (interBlock ? pending : broken).push({ ...n, blocks: owners.map((s) => [...s].join('+')) });
  }
  design.pcb.mode = conn.unconnected.length ? 'placed-only' : 'routed';
  design.meta.wishboard.unrouted = pending.map((n) => ({ net: n.net, blocks: n.blocks }));
  return { ok: !issues.some((i) => i.level === 'error'), issues, notes: notes.concat(conn.notes), design, geometry, connectivity: conn, pending, broken, placed, holes, trim: trimInfo };
}

/**
 * 最终展开时的收尾：清理死头，再按实际的 T 形接头筛选泪滴声明（block.json 里的声明不动，只在这块板的输出里筛）。
 * @returns {{trimmed, removedOrig, skipped, deadEnds: {before, after}, tees: {before, after}, teardrops: {before, after}}}
 */
function finalizeBoard(design, geometry, { blockTrackCount, origins }) {
  const ctx0 = buildContext({ design, geometry });
  const deadBefore = inspectDeadEnds(ctx0).deadEnds.length;
  const teesBefore = inspectTeeJunctions(ctx0).tees.length;
  const declared = design.meta.layout && Array.isArray(design.meta.layout.teardrops) ? design.meta.layout.teardrops : [];
  const res = trimDeadEnds(design, geometry, { blockTrackCount, origins });
  const ctx1 = buildContext({ design, geometry });
  const tees = inspectTeeJunctions(ctx1);
  const keep = declared.filter((td) => tees.tees.some((t) => t.net === td.net && t.layer === td.layer && G.dist(td.at, t.rawAt) <= tees.teardropTol + 1e-6));
  if (declared.length) {
    if (keep.length) design.meta.layout.teardrops = keep;
    else delete design.meta.layout.teardrops;
  }
  return {
    ...res,
    deadEnds: { before: deadBefore, after: inspectDeadEnds(ctx1).deadEnds.length },
    tees: { before: teesBefore, after: tees.tees.length },
    teardrops: { before: declared.length, after: keep.length }
  };
}

function sideDir(side) {
  return { left: '-X', right: '+X', bottom: '-Y', top: '+Y' }[side];
}

function transformKeepout(k, T, x) {
  const o = { ...clone(k) };
  if (k.rect) o.rect = T.rect(k.rect);
  if (k.circle) {
    o.circle = { at: T.pt(k.circle.at), r: k.circle.r };
    const [cx, cy] = o.circle.at;
    o.rect = [cx - k.circle.r, cy - k.circle.r, cx + k.circle.r, cy + k.circle.r].map((v) => Math.round(v * 10) / 10);
    o.shape = 'circle';
  }
  if (x && k.ref) o.ref = x.mapRef(k.ref);
  return o;
}

/** layout-intent.json：数组按 key 追加，对象浅合并，其余覆盖。 */
function mergeIntent(layout, intent) {
  for (const [k, v] of Object.entries(intent)) {
    if (k.startsWith('$') || k === 'note' || k === 'notes') continue;
    if (Array.isArray(v) && Array.isArray(layout[k])) layout[k] = [...layout[k], ...clone(v)];
    else if (isObj(v) && isObj(layout[k])) layout[k] = { ...layout[k], ...clone(v) };
    else layout[k] = clone(v);
  }
}

function normalizeTeardrops(list) {
  const byKey = new Map();
  for (const td of list) {
    if (!td || !Array.isArray(td.at) || td.at.length !== 2 || !td.net) continue;
    const item = {
      at: [r1(Number(td.at[0])), r1(Number(td.at[1]))],
      net: String(td.net),
      layer: Number(td.layer) === 2 ? 2 : 1,
      trunkWidth: Number(td.trunkWidth),
      branchWidth: Number(td.branchWidth),
      ...(td.note ? { note: String(td.note) } : {})
    };
    const k = `${item.net}|${item.layer}|${item.at[0].toFixed(1)},${item.at[1].toFixed(1)}`;
    if (!byKey.has(k)) byKey.set(k, item);
  }
  return [...byKey.values()].sort((a, b) => a.net.localeCompare(b.net, 'en', { numeric: true })
    || a.layer - b.layer || a.at[0] - b.at[0] || a.at[1] - b.at[1]);
}

/**
 * 在空白格中心补 GND 过孔。网格、空白格的判定与 lint WL-RTE-012 相同（网格在板内居中）。
 * 只看完整落在板内的格子；有走线、焊盘、器件外框、非 GND 过孔、禁布区或安装孔禁布圆的格子不算空白。
 */
export function stitchVias(design, geometry) {
  const ground = Object.entries(design.powers || {}).find(([, d]) => d === 'down');
  if (!ground) return 0;
  const net = ground[0];
  const ctx = buildContext({ design, geometry });
  const P = ctx.layout.stitchingPitch;
  const W = ctx.board.width; const H = ctx.board.height;
  const holes = ((design.meta.wishboard && design.meta.wishboard.floorplan && design.meta.wishboard.floorplan.holes) || []);
  const blockers = ctx.layout.keepouts.map((k) => k.rect);
  const x0 = (W - Math.floor((W + 1e-6) / P) * P) / 2;
  const y0 = (H - Math.floor((H + 1e-6) / P) * P) / 2;
  let added = 0;
  for (let x = x0; x + P <= W + 1e-6; x += P) {
    for (let y = y0; y + P <= H + 1e-6; y += P) {
      const cell = { x1: x, y1: y, x2: x + P, y2: y + P };
      if (ctx.segments.some((s) => G.copperSegHitsRect(s.a, s.b, s.width, cell))) continue;
      if (ctx.pads.some((p) => G.rectsOverlap(p.rect, cell))) continue;
      if (ctx.partList.some((p) => p.bbox && G.rectsOverlap(p.bbox, cell))) continue;
      if (ctx.vias.some((v) => !ctx.isGround(v.net) && G.pointRectDist(v.at, cell) < v.diameter / 2)) continue;
      if (blockers.some((r) => G.rectsOverlap(r, cell))) continue;
      if (holes.some((h) => G.circleHitsRect(h.at, h.r, cell))) continue;
      if (ctx.vias.some((v) => ctx.isGround(v.net) && G.pointInRect(v.at, cell))) continue;
      design.pcb.vias.push({ net, at: [r1(x + P / 2), r1(y + P / 2)], diameter: 24, drill: 12 });
      added += 1;
    }
  }
  return added;
}

export { SCREWS };
