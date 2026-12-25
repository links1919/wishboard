// 把读出来的原理图、PCB、封装装配成 WishBoard 的 design.json + geometry.json。
//
// 约定（详见 docs/import.md）：
//   - 坐标 mil，原点在板框左下角，Y 向上（与官方 design.json 一致）；原始 PCB 的 Y 为负一侧的板子整体平移。
//   - design.parts[].id 用原理图位号；PCB 位号不同的（如 SW3 ↔ P21）记在 meta.wishboard.import.refMap。
//   - 背面器件：封装焊盘沿 x 镜像、层改为 2、放置角度取 角度 + 180°（pcb.place 与 geometry 配合后焊盘落在原来的位置）；
//     原始角度记在 meta.wishboard.bottomParts。官方 build.js 只会把器件放在顶层，背面器件需要客户端处理。
//   - 圆角板框：矩形 + 圆角半径，半径写在 meta.layout.board.cornerRadius（mil）；非矩形板框 design.board 取外接矩形，
//     真实边界（圆弧已采样）写在 meta.wishboard.import.outlinePolygon，间距检查、布线、补孔按它算。
//   - 四层板：design.board.inner 按内层实际的铺铜和走线推断；填充块、圆弧线写进 pcb.fills，只检查不改动。
//   - 禁止铺铜的区域（EasyEDA prohibitType COPPER）写成 prohibit 令牌 POUR（只禁铺铜，不禁走线过孔）。
//   - 泪滴：全部记在 meta.wishboard.import.teardrops；落在 T 形接头上的写进 meta.layout.teardrops。
import { readFootprint } from './footprint.js';
import { liveRecords } from './epru.js';
import { flipAngle } from '../geom/index.js';
import { classify, buildContext } from '../lint/context.js';
import { inspectTeeJunctions } from '../lint/routing-beauty.js';
import { INNER_LAYERS, layerName } from '../geom/layers.js';
import { tracePath } from './footprint.js';

const r3 = (v) => { const x = Math.round(v * 1000) / 1000; return Object.is(x, -0) ? 0 : x; };
const natural = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const normAngle = (a) => ((Number(a) % 360) + 360) % 360;
const MIL_PER_MM = 1 / 0.0254;

function rotate(x, y, deg) {
  const d = normAngle(deg);
  if (d === 0) return [x, y];
  if (d === 90) return [-y, x];
  if (d === 180) return [-x, -y];
  if (d === 270) return [y, -x];
  const t = (d * Math.PI) / 180;
  return [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
}

/** 一个封装 → geometry 里的 footprints 项（封装坐标，未旋转）。bottom 时焊盘沿 x 镜像、层互换。 */
function footprintGeometry(ref, fp, bottom, netOfPad) {
  const pads = [...fp.pads, ...(fp.cuts || [])].map((p) => {
    const hole = p.hole ? (p.hole.type === 'SLOT' && p.hole.w !== p.hole.h ? { type: 'SLOT', width: p.hole.w, height: p.hole.h } : Math.max(p.hole.w, p.hole.h)) : null;
    const through = !!p.hole || p.layer === 12;
    let layer = through ? 12 : p.layer === 2 ? 2 : 1;
    if (bottom && !through) layer = layer === 2 ? 1 : 2;
    const o = { num: p.num, at: [r3(bottom ? -p.at[0] : p.at[0]), r3(p.at[1])], width: p.w, height: p.h, layer };
    const net = netOfPad(p.num);
    if (net) o.net = net;
    if (p.shape && p.shape !== 'RECT') o.shape = p.shape;
    if (p.points) o.points = p.points.map(([x, y]) => [bottom ? -x : x, y]);
    if (hole) o.hole = hole;
    if (p.hole && !p.plated) o.plated = false;
    return o;
  });
  const b = fp.bbox || { x1: 0, y1: 0, x2: 0, y2: 0 };
  const bbox = bottom ? { x1: r3(-b.x2), y1: r3(b.y1), x2: r3(-b.x1), y2: r3(b.y2) } : { x1: r3(b.x1), y1: r3(b.y1), x2: r3(b.x2), y2: r3(b.y2) };
  return { ref, bbox, pads, ...(fp.title ? { title: fp.title } : {}) };
}

function rectOf(points) {
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
  for (const [x, y] of points) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  return { x1, y1, x2, y2 };
}

/** 只含 L（直线）的路径 → 点列表；含圆弧等其它段则返回 null。 */
function polyPoints(path) {
  let flat = path;
  while (Array.isArray(flat) && flat.length === 1 && Array.isArray(flat[0])) flat = flat[0];
  if (!Array.isArray(flat)) return null;
  if (flat.some((t) => typeof t === 'string' && t !== 'L')) return null;
  const nums = flat.filter((t) => typeof t === 'number');
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  return pts.length >= 3 ? pts : null;
}

/**
 * 装配。
 * @param {object} model { project, sch, pcb, lib, refmap, pcbNets, cmp, options }
 *   options.netlist 'sch'（默认）| 'pcb'：design.json 的网络取自哪一边
 * @returns {{design: object, geometry: object, info: object}}
 */
export function buildProject(model) {
  const { project, sch, pcb, lib, refmap, pcbNets, cmp } = model;
  const options = model.options || {};
  const warnings = [];
  const fpCache = new Map();
  const getFp = (uuid) => {
    if (!uuid || !lib.footprints.has(uuid)) return null;
    if (!fpCache.has(uuid)) fpCache.set(uuid, readFootprint(lib.footprints.get(uuid)));
    return fpCache.get(uuid);
  };

  // ---- 网表：design.json 取哪一边
  let source = options.netlist === 'pcb' ? 'pcb' : 'sch';
  if (source === 'pcb' && (!pcb || !pcbNets || !pcbNets.nets.length)) { warnings.push('--netlist pcb 但 PCB 里没有有效的 PAD_NET，改用原理图网表'); source = 'sch'; }
  const nets = source === 'pcb' ? pcbNets.nets : sch.nets.map((n) => ({ name: n.name, pins: n.pins, aliases: n.aliases }));
  const pinNet = new Map();
  for (const n of nets) for (const pin of n.pins) pinNet.set(pin, n.name);
  const aliasOf = new Map(nets.filter((n) => n.aliases && n.aliases.length > 1).map((n) => [n.name, n.aliases.filter((a) => a !== n.name)]));
  const netNames = new Set(nets.map((n) => n.name));

  // PCB 网络名 → design 网络名（走线、过孔、铺铜用）：成员集合相同的按集合对应，其余保持 PCB 名字
  const pcbToDesign = new Map();
  if (pcb && pcbNets) {
    const byKey = new Map(nets.map((n) => [n.pins.join('\u0001'), n.name]));
    for (const n of pcbNets.nets) pcbToDesign.set(n.name, source === 'pcb' ? n.name : (byKey.get(n.pins.join('\u0001')) || n.name));
  }
  const mapNet = (name) => (name ? (pcbToDesign.get(name) || name) : null);

  // ---- 板框与原点
  let ox = 0; let oy = 0; let W = 0; let H = 0; let cornerRadius = 0;
  let outlinePolygon = null;
  const outline = pcb ? pcb.outline : null;
  if (outline && outline.kind === 'rect') { ox = outline.x; oy = outline.y; W = outline.w; H = outline.h; cornerRadius = Math.max(0, Math.min(outline.r || 0, Math.min(W, H) / 2)); }
  else if (outline && outline.kind === 'poly' && outline.points.length >= 3) {
    const b = rectOf(outline.points);
    ox = b.x1; oy = b.y1; W = b.x2 - b.x1; H = b.y2 - b.y1;
    outlinePolygon = outline.points.map(([x, y]) => [r3(x - ox), r3(y - oy)]);
    warnings.push(`板框不是矩形（${outline.points.length} 个顶点${outline.hasArc ? '，含圆弧' : ''}），design.board 取外接矩形 ${r3(W)}×${r3(H)} mil，原始顶点记在 meta.wishboard.import.outlinePolygon`);
    if (Array.isArray(pcb.outlineRec.path[0]) && pcb.outlineRec.path.length > 1) warnings.push('板框里还有开孔，检查和布线没有避开它，请自己核对开孔附近的线和孔');
  } else if (pcb) warnings.push('PCB 里没有板框（POLY BOARD_OUTLINE），design.board 为空');
  if (pcb && pcb.outlines.length > 1) warnings.push(`PCB 里有 ${pcb.outlines.length} 个板框，只按第 1 个检查；其余的导出时原样保留`);
  const sh = (p) => [r3(p[0] - ox), r3(p[1] - oy)];

  // ---- 器件
  const parts = [];
  const place = {};
  const footprints = [];
  const bottomParts = {};
  const missingFootprint = [];
  const pinsNoPad = [];
  const schParts = [...sch.parts].sort((a, b) => natural(a.ref, b.ref));
  const placedRefs = new Set();
  for (const p of schParts) {
    const comp = refmap && refmap.schToPcb ? refmap.schToPcb.get(p.ref) : null;
    const fp = getFp((comp && comp.footprintUuid) || p.footprintUuid);
    const pins = {};
    for (const pin of p.pins) {
      if (pin.number === '' || pins[pin.number] !== undefined) continue;
      pins[pin.number] = pinNet.get(`${p.ref}.${pin.number}`) || 'NC';
    }
    // 只在 PCB 网表里出现的引脚（source = pcb 且符号里没有这个引脚号）
    for (const [pin, net] of pinNet) {
      const [r, num] = [pin.slice(0, pin.indexOf('.')), pin.slice(pin.indexOf('.') + 1)];
      if (r === p.ref && pins[num] === undefined) pins[num] = net;
    }
    const part = { id: p.ref, ic: p.name || (fp ? fp.title : '') || '', pins };
    if (comp?.locked) part.locked = true;
    if (p.lcsc) part.lcsc = p.lcsc;
    if (p.value) part.value = p.value;
    parts.push(part);
    if (!fp) { missingFootprint.push(p.ref); continue; }
    const bottom = !!comp && comp.side === 'bottom';
    const padNums = new Set(fp.pads.map((q) => q.num));
    for (const num of Object.keys(pins)) if (!padNums.has(num) && pins[num] !== 'NC') pinsNoPad.push(`${p.ref}.${num}`);
    footprints.push(footprintGeometry(p.ref, fp, bottom, (num) => (pins[num] && pins[num] !== 'NC' ? pins[num] : null)));
    if (comp) {
      const [x, y] = sh([comp.x, comp.y]);
      const angle = normAngle(comp.angle);
      place[p.ref] = [x, y, r3(bottom ? flipAngle(angle) : angle)];
      placedRefs.add(p.ref);
      if (bottom) bottomParts[p.ref] = { side: 'bottom', angle: r3(angle), pcbRef: comp.designator };
    }
  }
  if (missingFootprint.length) warnings.push(`找不到封装（工程内嵌库里没有）的器件：${missingFootprint.join('、')}，没有焊盘数据`);
  if (pinsNoPad.length) warnings.push(`原理图引脚在封装里没有对应焊盘号：${pinsNoPad.slice(0, 20).join('、')}${pinsNoPad.length > 20 ? ` …共 ${pinsNoPad.length} 个` : ''}`);

  // ---- 安装孔：没有网络的大孔过孔（≥ 1 mm）
  const mountingHoles = [];
  const plainVias = [];
  if (pcb) {
    const big = pcb.vias.filter((v) => !v.net && v.drill >= MIL_PER_MM);
    big.sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
    const used = new Set(parts.map((p) => p.id));
    let n = 0;
    for (const v of big) {
      let id; do { n += 1; id = `MH${n}`; } while (used.has(id));
      used.add(id);
      const drillMm = Math.round(v.drill * 0.0254 * 100) / 100;
      parts.push({ id, ic: `MountingHole_${drillMm}mm`, pins: { 1: 'NC' } });
      const diameter = v.diameter > v.drill ? v.diameter : v.drill;
      footprints.push({ ref: id, bbox: { x1: r3(-diameter / 2), y1: r3(-diameter / 2), x2: r3(diameter / 2), y2: r3(diameter / 2) }, pads: [{ num: '1', at: [0, 0], width: r3(diameter), height: r3(diameter), layer: 12, hole: r3(v.drill), shape: 'ELLIPSE' }] });
      const [x, y] = sh(v.at);
      place[id] = [x, y, 0];
      mountingHoles.push({ id, at: [x, y], drill: r3(v.drill), diameter: r3(diameter), locked: v.locked });
    }
    for (const v of pcb.vias) if (!(!v.net && v.drill >= MIL_PER_MM)) plainVias.push(v);
  }

  // ---- 走线、过孔
  const tracks = [];
  const skippedTracks = { otherLayer: 0, noNet: 0 };
  if (pcb) {
    for (const t of pcb.tracks) {
      if (!pcb.copper.includes(t.layer)) { skippedTracks.otherLayer += 1; continue; }
      const o = { layer: t.layer, width: r3(t.width), points: t.points.map(sh) };
      const net = mapNet(t.net);
      if (net) o.net = net; else skippedTracks.noNet += 1;
      tracks.push({ net: o.net, layer: o.layer, width: o.width, points: o.points });
    }
    tracks.sort((a, b) => String(a.net || '').localeCompare(String(b.net || '')) || a.layer - b.layer || a.points[0][0] - b.points[0][0] || a.points[0][1] - b.points[0][1]);
  }
  const fills = (pcb ? pcb.fills : []).map((f) => ({ net: mapNet(f.net), layer: f.layer, ...(f.width ? { width: r3(f.width) } : {}), points: f.points.map(sh) }));
  const viaOut = plainVias.map((v) => {
    const o = {};
    const net = mapNet(v.net);
    if (net) o.net = net;
    o.at = sh(v.at); o.diameter = r3(v.diameter); o.drill = r3(v.drill);
    return o;
  }).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);

  // ---- 布局声明：铺铜、禁布区、安装孔、泪滴
  const layout = {};
  const boardDecl = { cornerRadius: r3(cornerRadius) };
  if (cornerRadius > 0) layout.board = boardDecl;
  const pours = [];
  const pourDetail = [];
  if (pcb) {
    const byKey = new Map();
    for (const po of pcb.pours) {
      const net = mapNet(po.net);
      if (!net) { warnings.push(`铺铜 ${po.id} 没有网络，忽略`); continue; }
      const op = parsePourRect(po.path) ?? (pcb.copper.length > 2 && polygonOf(po.path) ? Object.values(rectOf(polygonOf(po.path))) : null);
      if (!op) { warnings.push(`铺铜 ${po.id} 的轮廓不是矩形，没有写进 meta.layout.pours`); continue; }
      let x1 = op[0] - ox; let y1 = op[1] - oy; let x2 = op[2] - ox; let y2 = op[3] - oy;
      const clamped = x1 < 0 || y1 < 0 || x2 > W || y2 > H;
      x1 = Math.max(0, x1); y1 = Math.max(0, y1); x2 = Math.min(W, x2); y2 = Math.min(H, y2);
      const rect = [r3(x1), r3(y1), r3(x2), r3(y2)];
      pourDetail.push({ id: po.id, net, layer: po.layer, outline: rect, clampedToBoard: clamped, type: po.type });
      // 电源层常被分成几块不规则的铜；双层板沿用外接矩形。
      const polygon = pcb.copper.length > 2 ? polygonOf(po.path)?.map(sh) : null;
      pourDetail.at(-1).coverage = polygon ? areaOf(polygon) : (x2 - x1) * (y2 - y1);
      const k = `${net}|${rect.join(',')}|${polygon ?? ''}`;
      if (!byKey.has(k)) byKey.set(k, { net, layers: [], outline: rect, ...(polygon && { polygon }) });
      byKey.get(k).layers.push(po.layer);
    }
    for (const v of byKey.values()) pours.push({ ...v, layers: [...new Set(v.layers)].sort((a, b) => a - b) });
    pours.sort((a, b) => natural(a.net, b.net) || a.outline.join().localeCompare(b.outline.join()));
  }
  if (pours.length) layout.pours = pours;
  const keepouts = [];
  const keepoutDetail = [];
  if (pcb) {
    const crystals = parts.filter((p) => classify(p) === 'crystal' && place[p.id]);
    pcb.regions.forEach((rg, i) => {
      const path = Array.isArray(rg.path?.[0]) && rg.path.length === 1 ? rg.path[0] : rg.path;
      const pts = pcb.copper.length > 2 && path?.[0] === 'R' && !path[5] && !path[6] ? tracePath(path) : polyPoints(rg.path);
      if (!pts) { warnings.push(`区域 ${rg.id} 的轮廓含圆弧或无法解析，没有写进 meta.layout.keepouts`); return; }
      const poly = pts.map(sh);
      const b = rectOf(poly);
      const prohibit = (rg.prohibit.length ? rg.prohibit : ['COPPER', 'TRACK', 'VIA', 'COMPONENT']).map((t) => (String(t).toUpperCase() === 'COPPER' ? 'POUR' : String(t).toUpperCase()));
      const inside = crystals.filter((c) => place[c.id][0] >= b.x1 && place[c.id][0] <= b.x2 && place[c.id][1] >= b.y1 && place[c.id][1] <= b.y2);
      const ko = {
        id: rg.name || `region${i + 1}`, kind: 'imported', rect: [r3(b.x1), r3(b.y1), r3(b.x2), r3(b.y2)], polygon: poly,
        layers: pcb.copper.includes(rg.layer) ? [rg.layer] : [...pcb.copper], prohibit,
        reason: '导入的 EasyEDA 禁止区域（prohibitType COPPER = 只禁铺铜）'
      };
      if (inside.length) ko.ref = inside[0].id;
      keepouts.push(ko);
      keepoutDetail.push({ id: ko.id, layer: rg.layer, original: rg.prohibit, mapped: prohibit, vertices: poly.length, bbox: ko.rect, ref: ko.ref || null, crystalsInside: inside.map((c) => c.id) });
    });
  }
  if (keepouts.length) layout.keepouts = keepouts;
  if (mountingHoles.length) {
    const d = mountingHoles.reduce((m, h) => Math.max(m, h.drill), 0) * 0.0254;
    layout.mounting = { count: mountingHoles.length, type: 'isolated' };
    if (d >= 2.9 && d <= 3.5) layout.mounting.screw = 'M3';
    else if (d >= 2.0 && d <= 2.6) layout.mounting.screw = 'M2';
    if (layout.mounting.screw) layout.mounting.screwSource = '按孔径推断';
  }

  // ---- 电源
  const powers = {};
  for (const [name, kind] of Object.entries(sch.powerNets || {})) if (netNames.has(name) || [...aliasOf.values()].some((a) => a.includes(name))) powers[name] = kind;
  for (const name of netNames) if (!powers[name] && /^(A|D|P)?GND\d*$/i.test(name)) powers[name] = 'down';

  // ---- 规则（作者工程里的设计规则，只导出 WishBoard 看得懂的部分）
  const rules = { clearance: 10, trackWidth: 8, edgeClearance: 12, minDrill: 12, minRing: 4, minAngle: 45 };
  const authorRules = pcb ? readAuthorRules(pcb) : null;
  if (authorRules) {
    if (authorRules.clearance) rules.clearance = authorRules.clearance;
    if (authorRules.defaultTrack) rules.trackWidth = authorRules.defaultTrack;
    if (authorRules.minDrill) rules.minDrill = authorRules.minDrill;
    if (authorRules.holeClearance) rules.holeClearance = authorRules.holeClearance;
    // 嘉立创的下限是 0.1 mm，比默认的 4 mil 略小。原有过孔用到了才放宽，否则补孔的尺寸会变。
    if (pcb.vias.some((v) => v.net && (v.diameter - v.drill) / 2 < rules.minRing)) rules.minRing = Math.min(rules.minRing, authorRules.minRing ?? rules.minRing);
    if (pcb.copper.length > 2) {
      if (authorRules.minTrack > 0) rules.minTrack = authorRules.minTrack;
      if (authorRules.minRing > rules.minRing) rules.minRing = authorRules.minRing;
    }
    // 客户端有约 0.001 mil 的容差：5.9843 的规则下 5.9836 不报错，这里向下取到 0.01 mil。
    if (pcb.copper.length > 2) for (const k of ['clearance', 'trackClearance']) if (authorRules[k]) rules[k] = Math.floor(authorRules[k] * 100) / 100;
  }

  const design = {
    name: project.title || 'imported-project',
    meta: {
      function: `导入自嘉立创 EDA 专业版工程${project.title ? `「${project.title}」` : ''}`,
      layout,
      wishboard: { import: {}, ...(Object.keys(bottomParts).length ? { bottomParts } : {}) }
    },
    powers,
    parts,
    board: { width: r3(W), height: r3(H), layers: pcb ? pcb.copper.length : 2 },
    pcb: { mode: 'routed', rules, place, tracks, vias: viaOut, ...(fills.length ? { fills } : {}) }
  };
  if (pcb && pcb.copper.length > 2) {
    design.board.inner = innerUse(pourDetail, tracks, outlinePolygon ? areaOf(outlinePolygon) : W * H);
    for (const id of INNER_LAYERS) if (!design.board.inner[id].net) warnings.push(`${layerName(id)}没有覆盖大半块板的铺铜，不当作电源层或地层`);
  }
  for (const p of pourDetail) delete p.coverage;
  if (pcb) warnings.push(...unread(pcb));
  if (!pcb) { delete design.board; delete design.pcb; }
  const geometry = { units: { pcb: 'mil', schematic: 'sheet units' }, footprints };
  if (!Object.keys(layout).length) delete design.meta.layout;

  // ---- 泪滴
  const teardrops = pcb ? matchTeardrops({ design, geometry, pcb, sh, mapNet }) : { all: [], declared: [] };
  if (teardrops.declared.length) design.meta.layout = { ...(design.meta.layout || {}), teardrops: teardrops.declared };

  // ---- 线宽统计（每个网络用到的线宽，供基准测试按作者习惯声明线宽）
  const netWidths = {};
  for (const t of tracks) {
    if (!t.net) continue;
    const m = netWidths[t.net] || (netWidths[t.net] = { counts: {}, length: 0 });
    let len = 0;
    for (let i = 1; i < t.points.length; i += 1) len += Math.hypot(t.points[i][0] - t.points[i - 1][0], t.points[i][1] - t.points[i - 1][1]);
    const k = String(t.width);
    m.counts[k] = (m.counts[k] || 0) + Math.round(len * 10) / 10;
    m.length += len;
  }
  for (const m of Object.values(netWidths)) {
    m.length = Math.round(m.length);
    m.main = Number(Object.entries(m.counts).sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))[0][0]);
  }

  const importMeta = {
    source: { title: project.title || null, editorVersion: project.editorVersion || null, ...(project.board && { board: project.board }) },
    netlist: { source, label_alias: options.labelAlias === 'none' ? 'none' : 'slash', power_alias: options.powerAlias === 'none' ? 'none' : 'flag', inference: sch.inference || { labelAlias: [], powerAlias: [] }, schNets: sch.nets.length, pcbNets: pcbNets ? pcbNets.nets.length : null, comparison: cmp ? { ok: cmp.ok, differing: cmp.differences.length, matched: cmp.matched } : null },
    refMap: refmap ? refmap.rows.filter((r) => !r.same).map((r) => ({ sch: r.sch, pcb: r.pcb })) : [],
    mountingHoles, keepouts: keepoutDetail, pours: pourDetail,
    teardrops: { total: teardrops.all.length, declaredAtTJunctions: teardrops.declared.length, items: teardrops.all },
    netWidths,
    authorRules: authorRules || null,
    origin: [r3(ox), r3(oy)],
    outlinePolygon, cornerRadius: r3(cornerRadius),
    skippedTracks
  };
  design.meta.wishboard.import = importMeta;
  if (aliasOf.size) design.meta.wishboard.import.netAliases = Object.fromEntries([...aliasOf.entries()].sort((a, b) => natural(a[0], b[0])));

  // 推断为 header（排针、板对板插针）的器件：只豁免 WL-OUT-003 的板边距离，报告里列出来，方便核对
  let headers = [];
  try {
    headers = buildContext({ design, geometry }).partList.filter((p) => p.kind === 'header')
      .map((p) => ({ id: p.id, name: p.ic, pads: p.pads.length }));
  } catch { headers = []; }
  const info = {
    headers, source, warnings, origin: [r3(ox), r3(oy)], board: { width: r3(W), height: r3(H), cornerRadius: r3(cornerRadius), ...(design.board?.inner && { layers: design.board.layers, inner: design.board.inner }) },
    placed: placedRefs.size, bottom: Object.keys(bottomParts), missingFootprint, mountingHoles, plainVias: plainVias.length, tracks: tracks.length,
    segments: pcb ? pcb.segs.length : 0, pours: pourDetail, keepouts: keepoutDetail, teardrops, netWidths, authorRules, pinsNoPad, powers
  };
  return { design, geometry, info };
}

/** 非矩形铺铜的顶点；矩形返回 null。 */
function polygonOf(path) {
  let p = path;
  while (Array.isArray(p) && Array.isArray(p[0])) p = p[0];
  if (p?.[0] === 'R') return null;
  const pts = tracePath(p), b = rectOf(pts);
  return pts.length < 3 || areaOf(pts) > (b.x2 - b.x1) * (b.y2 - b.y1) - 1 ? null : pts;
}
const areaOf = (pts) => Math.abs(pts.reduce((sum, [x, y], i) => { const [u, v] = pts[(i + 1) % pts.length]; return sum + x * v - u * y; }, 0)) / 2;

/** 内层用途看实际的铜：盖住半块板以上的那个网络算整层，有线就算可走线。 */
function innerUse(pours, tracks, area) {
  return Object.fromEntries(INNER_LAYERS.map((id) => {
    const [main] = pours.filter((p) => p.layer === id && p.coverage >= area / 2).sort((a, b) => b.coverage - a.coverage);
    return [id, { net: main?.net ?? null, tracks: tracks.some((t) => t.layer === id) }];
  }));
}

/** 读到了、但检查和布线用不上的铜，逐项说清楚。 */
function unread(pcb) {
  const out = [], on = (type) => liveRecords(pcb.doc, type).filter((r) => pcb.copper.includes(Number(r.body.layerId)));
  if (pcb.fills.length) out.push(`填充块、圆弧线等 ${pcb.fills.length} 处铜只参与间距和连通检查，不能在这里移动；导出时原样保留`);
  const art = on('IMAGE').length + on('STRING').length;
  if (art) out.push(`铜层上的文字和图片 ${art} 处没有参与检查；导出时原样保留`);
  const cut = liveRecords(pcb.doc, 'FILL').filter((r) => Number(r.body.layerId) === 12).length;
  if (cut) out.push(`多层填充块（挖槽）${cut} 处没有参与检查；导出时原样保留`);
  const inner = pcb.segs.filter((s) => s.layer >= 15 && s.layer <= 46 && !pcb.copper.includes(s.layer)).length;
  if (inner) out.push(`停用的内层上有 ${inner} 段线，没有导入`);
  return out;
}

function parsePourRect(path) {
  let p = path;
  while (Array.isArray(p) && Array.isArray(p[0])) p = p[0];
  if (Array.isArray(p) && p[0] === 'R') return [Number(p[1]), Number(p[2]) - Number(p[4]), Number(p[1]) + Number(p[3]), Number(p[2])];
  const pts = polyPoints(path);
  if (pts) { const b = rectOf(pts); return [b.x1, b.y1, b.x2, b.y2]; }
  return null;
}

/** 作者在 EasyEDA 里设的规则：默认安全间距（取矩阵里出现最多的值）、最小线宽、最小孔径、过孔默认尺寸。 */
export function readAuthorRules(pcb) {
  const out = {};
  const pick = (kind) => Object.entries(pcb.rules).filter(([k]) => k.startsWith(`${kind}/`)).map(([k, v]) => ({ name: k.slice(kind.length + 1), ...v }));
  const def = (list) => list.find((r) => r.state === 'DEFAULT') || list[0];
  const safe = def(pick('SAFE').filter((r) => !/^(Plane|Copper)_/.test(r.name)));
  if (safe && safe.ctx && Array.isArray(safe.ctx.safeSpacing) && safe.ctx.safeSpacing[0]) {
    const flat = safe.ctx.safeSpacing[0].content.flat().filter((n) => Number.isFinite(n));
    if (flat.length) {
      const freq = new Map();
      for (const n of flat) freq.set(n, (freq.get(n) || 0) + 1);
      out.clearance = Number([...freq.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]);
      out.clearanceMin = Math.min(...flat);
      // 矩阵第一格是走线到走线。双层板沿用原来的单一间距。
      if (pcb.copper?.length > 2 && flat[0] < out.clearance) out.trackClearance = flat[0];
    }
  }
  const trk = def(pick('TRACK'));
  if (trk && trk.ctx && trk.ctx.track && trk.ctx.track.content && trk.ctx.track.content[0]) {
    const c = trk.ctx.track.content[0];
    out.minTrack = c.stroMin; out.defaultTrack = c.stroDef; out.maxTrack = c.stroMax;
  }
  const via = def(pick('RADIUS'));
  if (via && via.ctx) {
    out.viaDefaultDiameter = via.ctx.defRadius * 2;
    out.viaDefaultDrill = via.ctx.defInner * 2;
    out.minDrill = via.ctx.minInner * 2;
    out.minRing = via.ctx.minRadius - via.ctx.minInner;
  }
  // 和嘉立创默认的 0.3 mm 不同才带出来。
  const hole = def(pick('OTHER'))?.ctx?.holeClearance;
  if (hole > 0 && Math.abs(hole - 11.811) > 0.001) out.holeClearance = hole;
  if (pcb.template) out.template = pcb.template;
  for (const k of Object.keys(out)) if (typeof out[k] === 'number') out[k] = Math.round(out[k] * 1000) / 1000;
  return Object.keys(out).length ? out : null;
}

/** 泪滴记录 → 全部列表 + 落在 T 形接头上的声明。泪滴按 refs 分类：引用 ≥ 2 条走线的是走线之间（T 形）的泪滴，其余是焊盘/过孔泪滴。 */
function matchTeardrops({ design, geometry, pcb, sh, mapNet }) {
  const segIds = new Set(pcb.segs.map((s) => s.id));
  const all = pcb.teardrops.map((t) => {
    const nTrack = t.refs.filter((r) => segIds.has(r)).length;
    return { net: mapNet(t.net), layer: t.layer, at: t.center ? sh(t.center) : null, kind: nTrack >= 2 ? 'tee' : 'pad', tracks: nTrack };
  }).sort((a, b) => String(a.net).localeCompare(String(b.net)) || a.layer - b.layer || (a.at ? a.at[0] : 0) - (b.at ? b.at[0] : 0) || (a.at ? a.at[1] : 0) - (b.at ? b.at[1] : 0));
  // 落在 T 形接头上的泪滴：用 lint 同一套 T 形接头检测找出顶点，再找最近的泪滴记录（同网络同层，≤ 60 mil）
  const declared = [];
  let tees = [];
  try { tees = inspectTeeJunctions(buildContext({ design, geometry }), { teardropTol: 0 }).tees; } catch { tees = []; }
  const used = new Set();
  for (const tee of tees) {
    let best = null;
    all.forEach((t, i) => {
      if (t.kind !== 'tee' || used.has(i) || !t.at || t.net !== tee.net || t.layer !== tee.layer) return;
      const d = Math.hypot(t.at[0] - tee.rawAt[0], t.at[1] - tee.rawAt[1]);
      if (d <= 60 && (!best || d < best.d)) best = { i, d };
    });
    if (best) {
      used.add(best.i);
      declared.push({ at: [r3(tee.rawAt[0]), r3(tee.rawAt[1])], net: tee.net, layer: tee.layer, trunkWidth: tee.trunkWidth, branchWidth: tee.branchWidth });
    }
  }
  return { all, declared, teeVertices: tees.length, teeRecords: all.filter((t) => t.kind === 'tee').length };
}

export { footprintGeometry, rotate };
