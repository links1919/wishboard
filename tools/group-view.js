import { previewViewport, drawAxes, drawGrid } from '../src/route/preview.js';
import { writePlacement } from '../src/placement/view.js';

const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const color = i => `hsl(${25 + (i * 137.508) % 307} 78% 35%)`;
const red = '#e20a25';

// 正背面分栏，均为从正面向下看的板坐标；跨面连线指向另一面的主件投影。
export function drawGroups(ctx, groups, score, title, base) {
  const rows = new Map(score.明细.map(r => [r.位号, r]));
  const colors = new Map(groups.主件.map((id, i) => [id, color(i)]));
  groups.独立小组.forEach((g, i) => g.成员.forEach(id => colors.set(id, color(groups.主件.length + i))));
  const back = id => !!ctx.meta.wishboard?.bottomParts?.[id];
  const sides = ctx.partList.some(p => back(p.id)) ? [false, true] : [false];
  const { width: w, height: h, cornerRadius } = ctx.board;
  const scale = Math.min(2, 1750 / w, 2400 / h);
  const view = previewViewport(ctx.board, { scale, margin: 44 / scale });
  const { X, Y, L, svgW, svgH } = view;
  const width = Math.max(1100, svgW * sides.length), height = svgH + 114;
  const rect = b => `x="${X(b.x1)}" y="${Y(b.y2)}" width="${L(b.x2-b.x1)}" height="${L(b.y2-b.y1)}"`;
  const center = b => [X((b.x1 + b.x2) / 2), Y((b.y1 + b.y2) / 2)];
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Microsoft YaHei, sans-serif" fill="#16334c">`,
    '<rect width="100%" height="100%" fill="white"/><rect width="100%" height="58" fill="#15354a"/>',
    `<text x="26" y="38" font-size="24" font-weight="bold" fill="white">${esc(title)}</text>`,
    '<text x="26" y="85" font-size="17">粗框：主件　同色：同组（待定按首选）　虚线：待定　灰：没分组　红框：未命中　红线：错误首选及其目标（含跨面投影）</text>'];
  for (const bottom of sides) {
    const labels = [], lines = [];
    out.push(`<g transform="translate(${(width - svgW * sides.length) / 2 + (bottom ? svgW : 0)},110)">`,
      `<text x="${X(0)}" y="15" font-size="18" font-weight="bold">${bottom ? '背面 · 正面透视' : '正面'}</text>`,
      `<rect x="${X(0)}" y="${Y(h)}" width="${L(w)}" height="${L(h)}" rx="${L(cornerRadius)}" fill="#f5f8fc" stroke="#47576d" stroke-width="2"/>`);
    drawGrid(out, view);
    drawAxes(out, view);
    for (const p of ctx.partList) {
      if (!p.bbox || back(p.id) !== bottom) continue;
      const row = rows.get(p.id), [x, y] = center(p.bbox);
      const wrong = row && !row.命中 && row.状态 !== '没分组';
      const c = wrong ? red : colors.get(row?.首选) || colors.get(p.id) || '#7f8893';
      const dash = row?.状态 === '待定' ? 'stroke-dasharray="7 4"' : '';
      out.push(`<rect ${rect(p.bbox)} fill="${c}" fill-opacity="0.13" stroke="${c}" stroke-width="${row ? 2.8 : 5}" ${dash}/>`);
      for (const q of p.pads) out.push(`<rect ${rect(q.rect)} fill="${c}" fill-opacity="0.43"/>`);
      const target = row?.首选 && ctx.parts.get(row.首选);
      if (target?.bbox && !row.首选正确) {
        const [tx, ty] = center(target.bbox);
        lines.push(`<path d="M${x} ${y} L${tx} ${ty}" stroke="${red}" stroke-width="1.6"/>`,
          `<circle cx="${tx}" cy="${ty}" r="5" fill="${red}"/>`);
        if (bottom !== back(target.id)) lines.push(`<text x="${tx+6}" y="${ty-6}" font-size="16" fill="${red}">${esc(target.id)}</text>`);
      }
      const size = Math.max(11, Math.min(row ? 18 : 23, L(p.bbox.x2 - p.bbox.x1) / (p.id.length * 0.65)));
      labels.push(`<text x="${x}" y="${y+size/3}" text-anchor="middle" font-size="${size}" font-weight="bold" fill="${c}" stroke="white" stroke-width="3.5" paint-order="stroke">${esc(p.id)}</text>`);
    }
    out.push(...lines, ...labels, '</g>');
  }
  out.push('</svg>');
  const error = writePlacement({ width, height, svg: out.join('\n') }, base);
  if (error) throw Error(error);
}
