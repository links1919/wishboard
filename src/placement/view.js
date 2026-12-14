// 摆放检查只读展开后的几何；不经过布线、热点分析或评分决策。
import fs from 'node:fs';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { wireDetails, distances } from '../exam/metrics.js';
import { facing } from '../exam/placement.js';
import { cellOfPoint } from '../route/ref.js';
import { drawAxes, drawGrid, drawKeepouts, previewViewport, svgToPng, writePreviewFiles } from '../route/preview.js';

const pin = p => `${p.ref}.${p.num}`;
const round = n => G.round(n, 2);
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const colors = { top: '#087969', bottom: '#7350b3', error: '#dc172e', power: '#dc6900', signal: '#2165bc' };

/** 仅对已由 segmentsCrossProper 判为内部相交的两线段求交点。 */
function intersection([x,y], [x2,y2], [u,v], [u2,v2]) {
  const dx = x2-x, dy = y2-y, du = u2-u, dv = v2-v;
  const t = ((u-x)*dv - (v-y)*du) / (dx*dv - dy*du);
  return [x+t*dx, y+t*dy];
}

export function placementView(ex, { parts = [], missing = [], invalid = new Set(), errors = 0, owners, zoom } = {}) {
  const ctx = buildContext(ex);
  const directions = new Map();
  for (const p of ctx.partList) {
    if (!p.place) continue;
    const part = parts.find(x => x.位号 === p.id);
    const dir = part ? facing(part, p.place[2], ex.design.meta.wishboard.bottomParts[p.id]) : p.decl?.facing;
    if (Object.hasOwn(G.DIRS, dir)) directions.set(p.id, dir);
  }
  const cells = new Map();
  const { stats, lines } = wireDetails(ctx, {
    include: owners && (({ a, b }) => owners.has(a.ref) && owners.has(b.ref) && owners.get(a.ref) !== owners.get(b.ref)),
    onCross(...points) {
      const at = intersection(...points);
      if (!G.pointInRect(at, G.rect(0, 0, ctx.board.width, ctx.board.height))) return;
      const key = cellOfPoint(at, ctx.board);
      cells.set(key, (cells.get(key) || 0) + 1);
    }
  });
  const gaps = [];
  const edge = distances(ctx, parts, { gaps, directions }).距板边;
  lines.sort((a,b) => b.d-a.d);
  const longest = lines.slice(0,5);
  const dense = [...cells].sort((a,b) => b[1]-a[1]).slice(0,3);
  // 比较位号集合而非数量；安装孔不属于摆放对象，顺序、面和坐标不影响集合。
  const placedRefs = ctx.partList.filter(p => p.place && p.kind !== 'mountingHole').map(p => p.id).sort();
  const view = { ctx, stats, placedRefs, lines, longest, gaps, edge, dense, missing, invalid, directions, errors, owners, zoom };
  return { stats, placedRefs, image: render(view), summary: opts => describe(view, opts) };
}

function describe({ ctx, stats, placedRefs, lines, longest, gaps, edge, dense, errors, missing, owners }, { previous, number, note } = {}) {
  const last = previous?.已摆器件;
  const changed = Array.isArray(last) && (last.length !== placedRefs.length || last.some((ref, i) => ref !== placedRefs[i]));
  const value = key => {
    const v = stats[key];
    if (changed) return v;
    if (!Array.isArray(last) || !Number.isFinite(previous[key])) return `${v}（上次未知）`;
    const d = round(v - previous[key]);
    return `${v}（${d > 0 ? '+' : ''}${d}）`;
  };
  const text = [
    `${errors ? `错误 ${errors} 项` : '合法'}${number ? ` · 摆放历史/${number}.json` : ''}${missing.length ? ` · 未摆 ${missing.length} 个` : ''} · 长度单位 mil`,
    `${owners ? '块间' : ''}飞线总长：非地 ${value('非地飞线')}，地 ${value('地飞线')}；交叉 ${value('飞线交叉')}，背面器件 ${value('背面器件')}${changed ? '（已摆器件不同，不比较）' : '（括号为较上次检查变化）'}`,
    `最长非地飞线${longest.length ? '：' : '：无'}`,
    ...longest.map(({a,b,d},i) => `#${i+1} ${a.net}  ${pin(a)} ↔ ${pin(b)}  ${round(d)} mil`)
  ];
  for (const net of new Set([...ctx.powerUp, ...ctx.layout.powerPaths.map(p => p.net)])) {
    const wires = lines.filter(w => w.a.net === net);
    const max = wires[0]; // lines 已按长度降序
    text.push(`电源 ${net} ${owners ? '块间' : ''}飞线总长 ${round(wires.reduce((sum, w) => sum + w.d, 0))} mil，最长 ${max ? `${pin(max.a)} ↔ ${pin(max.b)} ${round(max.d)} mil` : '无'}`);
  }
  for (const xtal of [false, true]) {
    const far = gaps.filter(g => g.xtal === xtal).sort((a,b) => (b.gap ?? -1)-(a.gap ?? -1)).slice(0,4);
    const items = far.map(g => `${g.key} → ${g.pin ? `${g.pin} ${g.gap}` : '未知'}`);
    text.push(`${xtal ? '晶振及负载 → 时钟脚' : '去耦 → 电源脚'}（最远）：${items.join('；') || '未知'}`);
  }
  const edges = ctx.partList.filter(p => Object.hasOwn(edge, p.id)).map(({ id, kind }) => {
    const facing = edge[`${id}朝外`];
    const front = edge[`${id}操作侧本体间距`];
    const note = kind === 'header' && edge[id] > 100 ? '（不在板边）'
      : kind === 'connector' && front > 0 ? `（前沿缩在板内 ${front} mil）` : '';
    return `${id} ${edge[id]}${note}${facing === false ? '（未朝最近板边）' : facing === true ? '（朝外）' : '（朝向未知）'}`;
  });
  text.push(`接口、开关、排针距最近板边：${edges.join('；') || '未知'}`);
  text.push(`交叉最密格子：${dense.map(([key,n]) => `${key} ${n} 次`).join('，') || '无'}`);
  if (note) text.push(note);
  return text.join('\n');
}

function render({ ctx, stats, lines, longest, missing, invalid, directions, errors, owners, zoom }) {
  const { width: W, height: H, cornerRadius } = ctx.board;
  const blocks = Object.entries(ctx.design.meta.wishboard.floorplan.blocks).map(([id,b]) => ({ id, bbox: G.rectFromBBox(b.bbox) }));
  const placed = ctx.partList.filter(p => p.bbox && p.kind !== 'mountingHole');
  const bounds = G.unionRect([G.rect(0,0,W,H), ...placed.map(p => p.bbox), ...blocks.map(b => b.bbox)]);
  const scale = Math.min(2, 1480/G.rectWidth(bounds), 1000/G.rectHeight(bounds));
  const view = previewViewport(ctx.board, zoom ? { zoom } : { bounds, margin: 42/scale, scale });
  const { X, Y, L, viewRect: vr, svgW, svgH } = view;
  const width = Math.max(1024, svgW), left = (width-svgW)/2;
  const unplaced = [];
  for (const ref of missing) {
    if (!unplaced.length || (unplaced.at(-1).length + ref.length + 2)*11 > width-130) unplaced.push(ref);
    else unplaced[unplaced.length-1] += `、${ref}`;
  }
  const height = svgH + 84 + unplaced.length*23;
  const status = errors ? `${errors} 项错误` : '合法';
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, Microsoft YaHei, sans-serif" fill="#18334a">`,
    `<rect width="100%" height="100%" fill="#fff"/>`,
    `<rect width="100%" height="50" fill="#163348"/>`,
    `<text x="22" y="32" fill="white" font-size="20" font-weight="700">${owners ? '功能块摆放' : '器件摆放'}　${esc(view.zoomLabel || '整板')}　·　${status}</text>`,
    `<text x="${width-22}" y="31" text-anchor="end" fill="#e6f5ff" font-size="16">${owners ? '块间' : ''}非地飞线 ${stats.非地飞线} mil　交叉 ${stats.飞线交叉}　背面 ${stats.背面器件}　|　网格 ${view.cellSize} mil</text>`,
    `<g transform="translate(${left},50)">`
  ];
  const rect = b => `x="${X(b.x1)}" y="${Y(b.y2)}" width="${L(b.x2-b.x1)}" height="${L(b.y2-b.y1)}"`;
  const halo = 'stroke="white" stroke-width="3" paint-order="stroke" stroke-linejoin="round"';
  if (zoom) out.push(`<clipPath id="area"><rect ${rect(vr)}/></clipPath><g clip-path="url(#area)">`);
  out.push(`<rect ${rect(G.rect(0,0,W,H))} rx="${L(cornerRadius || 0)}" fill="#f4f9fc" stroke="#334960" stroke-width="2"/>`);
  drawGrid(out, view);
  drawKeepouts(out, view, ctx);
  for (const h of ctx.design.meta.wishboard.floorplan.holes) {
    out.push(`<circle cx="${X(h.at[0])}" cy="${Y(h.at[1])}" r="${L(h.pad/2)}" fill="#9caeba"/>`,
      `<circle cx="${X(h.at[0])}" cy="${Y(h.at[1])}" r="${L(h.drill/2)}" fill="white" stroke="#435973"/>`);
  }
  const labels = [], centers = [];
  for (const { id, bbox } of blocks) {
    const c = invalid.has(id) ? colors.error : '#425b7b';
    out.push(`<rect data-block="${esc(id)}" ${rect(bbox)} stroke="${c}" stroke-width="2.5" stroke-dasharray="8 4" fill="${c}" fill-opacity="0.04"/>`);
    const nearTop = Y(bbox.y2) - Y(vr.y2) < 20;
    labels.push(`<text x="${X(bbox.x1)+5}" y="${Y(bbox.y2)+(nearTop ? 18 : -4)}" font-size="16" font-weight="700" fill="${c}" ${halo}>${esc(id)}</text>`);
  }
  for (const p of placed) {
    const b = p.bbox, back = ctx.design.meta.wishboard.bottomParts?.[p.id];
    const c = back ? colors.bottom : colors.top;
    const bad = invalid.has(owners ? owners.get(p.id) : p.id);
    const x = X((b.x1+b.x2)/2), y = Y((b.y1+b.y2)/2);
    out.push(`<rect data-ref="${esc(p.id)}" ${rect(b)} stroke="${bad ? colors.error : c}" stroke-width="${bad ? 4 : 1.6}" fill="${c}" fill-opacity="0.075"/>`);
    for (const q of p.pads) {
      out.push(`<rect data-pad="${esc(pin(q))}" ${rect(q.rect)} rx="2" fill="${c}" fill-opacity="0.54"/>`);
      if (q.hole) out.push(`<circle cx="${X(q.x)}" cy="${Y(q.y)}" r="${L(q.hole/2)}" fill="white"/>`);
      if (q.num === '1') labels.push(`<circle data-pin1="${esc(p.id)}" cx="${X(q.x)}" cy="${Y(q.y)}" r="4" fill="#152e42" stroke="white" stroke-width="1.5"/>`);
    }
    const dir = directions.get(p.id);
    if (dir) {
      const [dx,dy] = G.DIRS[dir];
      const len = dx ? L(G.rectWidth(b)) : L(G.rectHeight(b));
      labels.push(`<path data-facing="${dir}" transform="translate(${x+dx*len/2},${y-dy*len/2}) rotate(${Math.atan2(-dy,dx)*180/Math.PI})" d="M-19 -3 H-7 V-8 L7 0 L-7 8 V3 H-19Z" fill="#132f47" stroke="white" stroke-width="1.5"/>`);
    }
    const size = Math.max(10, Math.min(16, L(G.rectWidth(b))/(p.id.length*0.65)));
    // 同坐标重叠时错开位号，不改变框、焊盘或飞线的位置。
    let labelY = y;
    while (centers.some(m => Math.abs(m.x-x) < 15 && Math.abs(m.y-labelY) < 15)) labelY += 18;
    centers.push({ x, y: labelY });
    labels.push(`<text x="${x}" y="${labelY+size*0.34}" text-anchor="middle" font-size="${size}" font-weight="700" fill="${bad ? colors.error : '#152e42'}" ${halo}>${esc(p.id)}</text>`);
  }
  const badges = [];
  for (const line of [...lines].reverse()) {
    const { a,b } = line, rank = longest.indexOf(line)+1;
    const power = ctx.powerUp.has(a.net), c = power ? colors.power : colors.signal;
    const sw = (power ? 2.5 : 1.15) + (rank ? 1.8 : 0);
    out.push(`<line data-wire="${rank}" x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(b.x)}" y2="${Y(b.y)}" stroke="${c}" stroke-width="${sw}" opacity="${rank ? 0.95 : 0.68}"><title>${esc(`${a.net} ${pin(a)} ↔ ${pin(b)} ${round(line.d)} mil`)}</title></line>`);
    if (!rank) continue;
    const points = [0.5,0.38,0.62,0.26,0.74,0.15,0.85].map(t => [X(a.x+(b.x-a.x)*t),Y(a.y+(b.y-a.y)*t)]);
    const [x,y] = points.find(([x,y]) => x >= X(vr.x1) && x <= X(vr.x2) && y >= Y(vr.y2) && y <= Y(vr.y1) && centers.every(m => Math.hypot(m.x-x,m.y-y)>25) && badges.every(m => Math.hypot(m.x-x,m.y-y)>27)) || points[0];
    badges.push({ x,y,rank,c });
  }
  out.push(...labels);
  for (const { x,y,rank,c } of badges) {
    out.push(`<circle cx="${x}" cy="${y}" r="12" fill="${c}" stroke="white" stroke-width="2"/>`,
      `<text x="${x}" y="${y+5}" fill="white" font-size="15" font-weight="700" text-anchor="middle">${rank}</text>`);
  }
  if (zoom) out.push('</g>');
  drawAxes(out, view, 13);
  out.push('</g>');
  const footer = svgH+60;
  const legend = [['top','正面'],['bottom','背面'],['power','电源'],['signal','信号'],['error','错误框']];
  legend.forEach(([key,label],i) => out.push(`<text x="${22+i*83}" y="${footer}" font-size="15" fill="${colors[key]}" font-weight="700">■ ${label}</text>`));
  out.push(`<text x="450" y="${footer}" font-size="15">● 1 脚　箭头：板边方向　橙虚线：禁布区　数字：最长 5 根　地网不画</text>`);
  unplaced.forEach((s,i) => out.push(`<text x="22" y="${footer+25+i*23}" font-size="15" fill="${colors.error}">${i ? '' : '未摆：'}${esc(s)}</text>`));
  out.push('</svg>');
  return { svg: out.join('\n')+'\n', width, height };
}

export function writePlacement(image, base) {
  // 先移除上一张 PNG，浏览器不可用时不能留下与本次 SVG 不符的旧图。
  const png = `${base}.png`;
  const { svgPath } = writePreviewFiles(image, base, { png: false });
  try {
    fs.rmSync(png, { force: true });
    const result = svgToPng(svgPath, png, image);
    if (result.ok) return '';
    fs.rmSync(png, { force: true });
    return result.reason;
  } catch (e) {
    return `生成 PNG 失败，仅输出 SVG：${e.message}`;
  }
}
