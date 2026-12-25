import { screwSpec } from '../lint/common.js';
import { checkCopperPairs } from '../drc-lite/check.js';
import { buildObstacles } from '../drc-lite/geometry.js';
import * as G from '../geom/index.js';
import { expand } from '../floorplan/expand.js';
import { loadLibrary, DEFAULT_BLOCKS_DIR } from '../blocks/load.js';
import { buildContext, PCB_RULE_DEFAULTS } from '../lint/context.js';
import { sensitiveZones } from '../lint/zones.js';
import { INNER_LAYERS, copperLayers } from '../geom/layers.js';

// 板子.json 用中文键写层数和内层，design.board 用 layers、inner。双层板两边都不多写字段。
export function boardLayers(b) {
  const layers = b?.层数 ?? 2;
  if (![2,4].includes(layers)) throw Error('层数只能是 2 或 4');
  if (layers===2) return {layers};
  return {layers,inner:Object.fromEntries(INNER_LAYERS.map(id=>[id,{net:b.内层?.[id]?.网络 ?? null,tracks:b.内层?.[id]?.走线===true}]))};
}
export const layerFields = d => copperLayers(d).length===2 ? {} :
  {层数:4,内层:Object.fromEntries(INNER_LAYERS.map(id=>[id,{网络:d.inner?.[id]?.net ?? null,走线:d.inner?.[id]?.tracks===true}]))};
export const boardFile = ({inner,...d}) => ({...d,...layerFields({...d,inner})});
// 没指定内层用途时：内层1 铺主地网，内层2 铺引脚最多的电源网，都不走线。
export function defaultInner(nets) {
  const most = type => nets.filter(n=>n.类型===type).sort((a,b)=>b.引脚.length-a.引脚.length)[0]?.网络 ?? null;
  return {15:{网络:most('地'),走线:false},16:{网络:most('电源'),走线:false}};
}

export const mirror = b => ({ ...b, x1: -b.x2, x2: -b.x1 });
const through = p => p.焊盘.some(q => q.layer === 12);
const rnd = x => G.round(x, 3);
let library;

export function facing(p, rot, back) {
  const d = p?.板边方向;
  if (!Object.hasOwn(G.DIRS, d)) return null;
  return G.rotateDir(back && d.endsWith('X') ? (d === '+X' ? '-X' : '+X') : d, rot);
}

// expand 默认带垫圈。考场按 E14 同步更新孔位、实际焊盘和路由禁布区。
function mount(ex, options, custom) {
  const { design: d, geometry, holes } = ex;
  d.meta.layout.mounting.washer = false;
  const { radius: defaultRadius } = screwSpec(buildContext(ex));
  const { width: W, height: H } = d.board;
  const { edge, drill, pad } = options;
  for (const [i,h] of holes.entries()) {
    const spec = custom?.[i];
    const radius = spec?.r ?? defaultRadius;
    if (edge != null) h.at = [h.at[0] < W/2 ? edge : W-edge, h.at[1] < H/2 ? edge : H-edge].map(rnd);
    h.drill = spec?.drill ?? drill ?? h.drill;
    h.pad = spec?.pad ?? pad ?? h.pad;
    h.r = radius;
    const [x,y] = h.at, a = h.pad/2;
    if (![x,y,h.drill,h.pad,radius].every(Number.isFinite) || radius < a ||
        holes.slice(0,i).some(k=>Math.hypot(k.at[0]-x,k.at[1]-y)<a+k.pad/2) ||
        !(h.drill > 0 && h.pad >= h.drill && x < W && y < H) ||
        G.pointEdgeDist(x,y,W,H,d.meta.layout.board.cornerRadius)-a < (d.pcb.rules.edgeClearance ?? 12) ||
        (edge != null && 2*(edge+radius) > Math.min(W,H))) throw Error('安装孔尺寸、孔距或铜边距不合法');
    d.pcb.place[h.ref] = [x,y,0];
    const f = geometry.footprints.find(f => f.ref === h.ref);
    f.bbox = G.rect(-a,-a,a,a);
    Object.assign(f.pads[0], { width:h.pad, height:h.pad, hole:h.drill, shape:'ELLIPSE' });
    const k = d.meta.layout.keepouts.find(k => k.ref === h.ref);
    Object.assign(k,{ circle:{at:h.at,r:radius},rect:[x-radius,y-radius,x+radius,y+radius],reason:'安装孔禁布区' });
  }
  d.meta.wishboard.floorplan.holes = holes;
}

// 摆放预检和布线展开使用相同的镜像、层和引脚网络。直插焊盘始终贯穿全部铜层。
function footprint(p, back) {
  const pads = back ? p.焊盘.map(q => ({ ...q, at: [-q.at[0], q.at[1]],
    layer: q.layer === 12 ? 12 : q.layer === 2 ? 1 : 2 })) : p.焊盘;
  return { pads, pins: Object.fromEntries(pads.map(q => [q.num, q.net || 'NC'])) };
}

export function positionedFrame(data, rows) {
  // 有错误也展开所有能定位的器件，绝不把空坐标当作原点。
  const positioned = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (Number.isFinite(row?.x) && Number.isFinite(row.y) && [0,90,180,270].includes(row.rot) && ['top','bottom'].includes(row.side) && !positioned.has(row.ref)) positioned.set(row.ref, row);
  }
  const parts = data.parts.filter(p => positioned.has(p.位号));
  const missing = data.parts.filter(p => !positioned.has(p.位号)).map(p => p.位号);
  const ex = frame({ ...data, parts }, [...positioned.values()]);
  return { parts, missing, ex };
}

// 每个器件是一个原点为封装原点的独立实例，不引入功能块内部约束。
export function frame({ parts = [], nets = [], board, mounting } = {}, rows = []) {
  const custom = board?.安装孔;
  const width = board?.width ?? (mounting?.edge != null ? rnd(G.mm2mil(70)) : undefined);
  const height = board?.height ?? (mounting?.edge != null ? rnd(G.mm2mil(40)) : undefined);
  const cornerRadius = board?.圆角 ?? G.mm2mil(3);
  if (board && (![width,height,cornerRadius].every(Number.isFinite) || Math.min(width,height)<=0 ||
      cornerRadius<0 || 2*cornerRadius>Math.min(width,height) ||
      (custom && (!Array.isArray(custom) || custom.some(h=>!Array.isArray(h?.at) || h.at.length!==2)))))
    throw Error('板宽、板高、圆角或安装孔坐标无效');
  const refs = Array.from({length:custom?.length ?? 4},(_,i)=>custom?.[i].ref ?? 'H'+(101+i));
  if (new Set(refs).size!==refs.length || refs.some(r=>!/^H\d+$/.test(r) || parts.some(p=>p.位号===r))) throw Error('安装孔位号无效或重复');
  const refMap = Object.fromEntries(refs.map((r,i)=>[`mh${i+1}.H1`,r]));
  const design = { name: '摆放考场', board: boardLayers(board), blocks: [], parts: [], powers: {}, nets: {}, pcb: { rules: board?.规则 || {} },
    sch: { place: {}, flags: [], wires: [] }, meta: { layout: { board: { cornerRadius } }, wishboard: { refMap, instances: {}, bottomParts: {} } } };
  const geometry = { parts: [], footprints: [] };
  const ordered = [];
  const floorplan = { board: { width_mm: width ? width*.0254 : 70, height_mm: height ? height*.0254 : 40 },
    dimensionsMil: width ? {W:width,H:height} : undefined,
    mounting: { screw: 'M3', type: refs.length ? 'isolated' : 'none', centers:custom?.map(h=>h.at) }, blocks: {} };
  for (const n of nets) if (n.类型 !== '信号') {
    design.powers[n.网络] = n.类型 === '地' ? 'down' : 'up';
    design.nets[n.网络] = { width: n.线宽 ?? (n.类型 === '地' ? 20 : 27) };
  }
  for (const p of parts) {
    const id = p.位号, row = rows.find(r => r.ref === id);
    const back = row.side === 'bottom';
    if (back) design.meta.wishboard.bottomParts[id] = true;
    const bbox = back ? mirror(p.占位框) : p.占位框;
    const { pads, pins } = footprint(p, back);
    const part = { id, ic: p.名称, value: p.值, pins };
    if (p.locked || row.locked || row.锁定) part.locked = true;
    design.parts.push(part);
    geometry.footprints.push({ ref: id, bbox, bodyBBox: back ? mirror(p.本体框) : p.本体框, pads, title: p.封装 });
    refMap[`${id}.${id}`] = id;
    floorplan.blocks[id] = row;
    ordered.push({ id, mapRef: x => x, inst: { parts: [part], pcb: { bbox: [bbox.x1,bbox.y1,bbox.x2,bbox.y2], place: { [id]: [0,0,0] } } } });
  }
  library ??= loadLibrary({ dirs: [DEFAULT_BLOCKS_DIR] });
  const ex = expand({ composed: { design, geometry, ordered }, floorplan, library, stitch: false, connect: false, now: new Date(0) });
  if (!ex.ok) throw Error(JSON.stringify(ex.issues));
  mount(ex, custom ? {} : board?.孔参数 ?? mounting ?? {}, custom);
  // 单器件不是路由功能块，不能把外框当成额外的跨块代价。
  ex.design.meta.wishboard.fixedHoles = true;
  ex.design.meta.wishboard.floorplan.blocks = {};
  // 四层板的内层地要完整，晶振、电感下方只禁外层。
  const zoneLayers = copperLayers(ex.design).length>2 ? [1,2] : 'all';
  for (const { part, rect: r } of sensitiveZones(buildContext(ex))) {
    ex.design.meta.layout.keepouts.push({ id: `禁铺-${part.id}`, ref: part.id, layers: zoneLayers, prohibit: ['POUR'], rect: [r.x1,r.y1,r.x2,r.y2] });
  }
  return { design: ex.design, geometry: ex.geometry, holes: ex.holes };
}

// notes 可选：同一套检查顺带给出每条错误涉及的位号和一句话说明，供看板标红；不改变返回的文字。
export function check({ parts, board: b }, rows, invalid = new Set(), notes = []) {
  if (!Array.isArray(rows)) return ['placement.json 必须是器件数组'];
  const errors = [], seen = new Set(), placed = [], copper = [];
  const m = b.规则.edgeClearance;
  for (const row of rows) {
    const { ref, x, y, rot, side } = row || {};
    const before = errors.length;
    const note = (text, ...refs) => notes.push({ refs: refs.length ? refs : [ref], text });
    const p = parts.find(v => v.位号 === ref);
    if (!p) { errors.push(`${ref} 未知位号，请删除`); continue; }
    if (seen.has(ref)) { errors.push(`${ref} 重复，只保留一项`); note(`${ref} 重复`); }
    seen.add(ref);
    if (![0,90,180,270].includes(rot)) { errors.push(`${ref} 角度限 0、90、180、270`); note(`${ref} 角度只能是 0、90、180、270`); }
    if (!['top','bottom'].includes(side)) { errors.push(`${ref} 面限 top、bottom`); note(`${ref} 还没选正面或背面`); }
    if (through(p) && side === 'bottom') { errors.push(`${ref} 直插只能在正面 top`); note(`${ref} 是直插件，只能放正面`); }
    const local = G.placeRect([0,0,[0,90,180,270].includes(rot) ? rot : 0], side === 'bottom' ? mirror(p.占位框) : p.占位框);
    const range = `保守参考范围 x ∈ [${rnd(m-local.x1)},${rnd(b.width-m-local.x2)}]，y ∈ [${rnd(m-local.y1)},${rnd(b.height-m-local.y2)}]，圆角处也须内缩 ${m} mil`;
    if (![x,y].every(Number.isFinite)) { errors.push(`${ref} 未摆，填数字：${range}`); note(`${ref} 还没摆`); invalid.add(ref); continue; }
    const box = G.placeRect([rnd(x),rnd(y),0], local);
    const back = side === 'bottom', pl = [rnd(x),rnd(y),rot || 0];
    const body = G.placeRect(pl, back ? mirror(p.本体框) : p.本体框);
    const allowed = G.NORMAL_EDGE[facing(p,rot,back)];
    for (const [edge,d] of Object.entries(G.edgeDistances(body,b.width,b.height,b.圆角))) {
      if (d < -1e-6 && edge !== allowed) { errors.push(`${ref} 本体出板 ${edge} ${rnd(-d)} mil，向内移动或调整朝向；${range}`); note(`${ref} 超出板边 ${rnd(-d)} mil`); }
    }
    const { pads, pins } = footprint(p, back);
    const { obstacles } = buildObstacles({ board: b, parts: [{ id: ref, pins }], pcb: { place: { [ref]: pl } } }, { footprints: [{ ref, pads }] });
    copper.push(...obstacles);
    for (const o of obstacles) {
      const gap = G.shapeEdgeDistance(o.shape,b.width,b.height,b.圆角);
      if (gap < m-1e-6) { errors.push(`${ref}.${o.num} 焊盘${gap < 0 ? '出板，' : ''}离板边过近（${rnd(gap)} mil），至少 ${m} mil；${range}`); note(`${ref} 的 ${o.num} 脚离板边太近，差 ${rnd(m-gap)} mil`); }
    }
    for (const h of b.安装孔) if (G.pointRectDist(h.at,box) < h.r) { errors.push(`${ref} 进入 ${h.ref} 禁布区，框到孔心 (${h.at}) 至少 ${h.r} mil`); note(`${ref} 进入安装孔 ${h.ref} 的禁布圈，差 ${rnd(h.r-G.pointRectDist(h.at,box))} mil`); }
    for (const q of placed) if ((through(p) || q.tht || side === q.side) && G.rectsOverlap(box,q.box)) {
      invalid.add(q.ref);
      const t = q.box;
      errors.push(`${ref} 与 ${q.ref} 重叠：x ≤ ${rnd(t.x1-local.x2)} 或 ≥ ${rnd(t.x2-local.x1)}，或 y ≤ ${rnd(t.y1-local.y2)} 或 ≥ ${rnd(t.y2-local.y1)}`);
      // 沿最短方向分开所需的距离。
      note(`${ref} 和 ${q.ref} 靠得太近，差 ${rnd(Math.max(0, Math.min(box.x2-t.x1, t.x2-box.x1, box.y2-t.y1, t.y2-box.y1)))} mil`, ref, q.ref);
    }
    if (errors.length > before) invalid.add(ref);
    placed.push({ ref, side, box, tht: through(p) });
  }
  checkCopperPairs(copper, b.规则.clearance ?? PCB_RULE_DEFAULTS.clearance, (a, b, distance, clearance) => {
    invalid.add(a.ref); invalid.add(b.ref);
    errors.push(`${a.ref}.${a.num} 与 ${b.ref}.${b.num} 焊盘间距 ${rnd(distance)} mil，至少 ${clearance} mil`);
    notes.push({ refs: [a.ref, b.ref], text: `${a.ref} 的 ${a.num} 脚和 ${b.ref} 的 ${b.num} 脚太近，差 ${G.round(clearance-distance, 2)} mil` });
  });
  for (const p of parts) if (!seen.has(p.位号)) {
    const r = p.占位框;
    notes.push({ refs: [p.位号], text: `${p.位号} 还没摆` });
    invalid.add(p.位号);
    errors.push(`${p.位号} 缺失，请补一项（正面 0°：x ∈ [${rnd(m-r.x1)},${rnd(b.width-m-r.x2)}]，y ∈ [${rnd(m-r.y1)},${rnd(b.height-m-r.y2)}]，并避开圆角、孔和其他器件）`);
  }
  return errors;
}

// 下限：按位号排架，每行从左向右，不看网络，给相邻器件留固定间隔。
export function baseline(data) {
  const { board: b, parts } = data;
  const m = b.建议板边距离, gap = 15;
  let x = m, y = Math.floor(b.height-m), height = 0;
  const rows = [];
  for (const p of parts) {
    const r = p.占位框, w = Math.ceil(r.x2-r.x1), h = Math.ceil(r.y2-r.y1);
    for (;;) {
      if (y-h < m) throw Error(`${p.位号} 排不下`);
      if (x+w > b.width-m) { x = m; y -= height+gap; height = 0; continue; }
      const box = G.rect(x,y-h,x+w,y);
      if (b.安装孔.some(k => G.pointRectDist(k.at,box) < k.r+gap) || Math.min(...Object.values(G.edgeDistances(box,b.width,b.height,b.圆角))) < m) { x += 5; continue; }
      rows.push({ ref: p.位号, x: rnd(x-r.x1), y: rnd(y-r.y2), rot: 0, side: 'top' });
      height = Math.max(height,h); x += w+gap; break;
    }
  }
  const errors = check(data,rows);
  if (errors.length) throw Error(errors.join('\n'));
  return rows;
}
