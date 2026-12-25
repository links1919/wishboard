// 给模型看的布线预览（任务 04d1 第 7 节）：
//   1. 整板图：带编号的 250 mil 粗网格、非地过孔标注、短跳线高亮、最差位置排名徽章、手动/工具走线区分、可选拥挤图叠加；
//   2. 局部放大图（--zoom @C3:F4）：标出走线 tN、过孔 vN、焊盘 Ref.Pin 编号；
//   3. 文字清单：与放大图对应，列出区域内的走线、过孔、焊盘、器件外框、禁布区（带编号、网络、层、来源和坐标）；
//   4. PNG 转换：检测本机 Edge / Chrome 无头模式转换，无浏览器时仅出 SVG 并在报告说明（零第三方依赖）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as G from '../geom/index.js';
import { buildContext } from '../lint/context.js';
import { measureRouting } from '../metrics/routing.js';
import { findHotspots } from './hotspots.js';
import { resolveProvenance, routesHash } from './provenance.js';
import { checkRoutePlan } from './plan.js';
import {
  DEFAULT_GRID_CELL, colToLetters, boardGridDims, parseRegion,
  trackId, segId, viaId, cellOfPoint
} from './ref.js';
import { copperLayers, innerPlan, layerName, layerTag } from '../geom/layers.js';

// 内层两色避开顶层红、底层蓝和过孔的绿紫。
const LAYER_COLORS = { 1: '#d33', 2: '#2b6cb0', 15: '#8a9a0b', 16: '#c026d3' };
const LABEL_COLORS = { 1: '#9b2c2c', 2: '#1a365d', 15: '#545e04', 16: '#86198f' };

// 定板阶段只有用途。已有铺铜清单时，预览以清单里的网络和轮廓为准。
function previewPlan(design) {
  const plan = innerPlan(design), pours = design.meta?.layout?.pours;
  if (Array.isArray(pours)) for (const [id, row] of plan) {
    if (!pours.some(p => p.net === row.net && (p.layers ?? [p.layer]).includes(id))) row.net = null;
  }
  return plan;
}

/** 看板的图层清单，从上到下；双层板返回 null（页面保持原样）。 */
export function layerStack(design) {
  const plan = previewPlan(design);
  if (!plan.size) return null;
  return copperLayers(design).map((id) => {
    const row = plan.get(id);
    const use = row ? row.net || (row.tracks ? '走线' : '未用') : '';
    const title = row ? `${layerName(id)}（${layerTag(id)}）：${row.net ? '整层铺 ' + row.net : '不铺整层铜'}；自动布线${row.tracks ? '可走' : '不走'}这层` : '';
    return { id, name: layerName(id), use, title, ...(row && { net: row.net, tracks: row.tracks }) };
  });
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n1 = (v) => Math.round(v * 10) / 10;
const r1 = (v) => G.round(v, 1);

function rectsOverlap(a, b, pad = 0) {
  return !(a.x2 < b.x1 - pad || a.x1 > b.x2 + pad || a.y2 < b.y1 - pad || a.y1 > b.y2 + pad);
}

function trackIntersectsRect(t, rect) {
  const pts = t.points || [];
  const half = (Number(t.width) || 10) / 2;
  for (let i = 1; i < pts.length; i += 1) {
    if (G.segRectDist(pts[i - 1], pts[i], rect) <= half + 1e-6) return true;
  }
  return false;
}

/** 布线图和摆放图共用同一个板坐标变换、格子与轴标。 */
export function previewViewport(board, opts = {}) {
  const cellSize = opts.gridCell || DEFAULT_GRID_CELL;
  const { W, H, cols, rows } = boardGridDims(board, cellSize);

  let viewRect = { x1: 0, y1: 0, x2: W, y2: H };
  let isZoom = false;
  let zoomLabel = '';
  if (opts.zoom) {
    isZoom = true;
    if (typeof opts.zoom === 'object' && !Array.isArray(opts.zoom) && opts.zoom.x1 !== undefined) {
      viewRect = {
        x1: Math.max(0, opts.zoom.x1),
        y1: Math.max(0, opts.zoom.y1),
        x2: Math.min(W, opts.zoom.x2),
        y2: Math.min(H, opts.zoom.y2)
      };
      zoomLabel = `[${r1(viewRect.x1)},${r1(viewRect.y1)},${r1(viewRect.x2)},${r1(viewRect.y2)}]`;
    } else {
      const reg = parseRegion(opts.zoom, board, { cellSize });
      viewRect = reg.rect;
      zoomLabel = reg.label;
    }
  }

  // 整板摆放图也要容纳板框以外的错误器件；局部图始终按原板坐标裁剪。
  if (!isZoom && opts.bounds) viewRect = opts.bounds;
  const vw = Math.max(50, viewRect.x2 - viewRect.x1);
  const vh = Math.max(50, viewRect.y2 - viewRect.y1);
  const scale = opts.scale || (isZoom ? Math.min(2.2, Math.max(0.9, 900 / Math.max(vw, vh))) : Math.min(0.8, Math.max(0.35, 1100 / Math.max(W, H))));
  const M = opts.margin ?? (isZoom ? 45 : 70); // 四周留白（mil）
  const X = (x) => n1((x - viewRect.x1 + M) * scale);
  const Y = (y) => n1((viewRect.y2 - y + M) * scale);
  const L = (v) => n1(v * scale);

  const svgW = Math.ceil((vw + 2 * M) * scale);
  const svgH = Math.ceil((vh + 2 * M) * scale) + 28;
  return { cellSize, W, H, cols, rows, viewRect, isZoom, zoomLabel, vw, vh, X, Y, L, svgW, svgH };
}

export function drawGrid(out, { W, H, cols, rows, cellSize, viewRect, X, Y }) {
  // 粗网格线（250 mil）
  for (let c = 0; c <= cols; c += 1) {
    const gx = Math.min(W, c * cellSize);
    if (gx >= viewRect.x1 - 1 && gx <= viewRect.x2 + 1) {
      out.push(`<line x1="${X(gx)}" y1="${Y(viewRect.y1)}" x2="${X(gx)}" y2="${Y(viewRect.y2)}" stroke="#9aa" stroke-width="0.6" stroke-dasharray="3 3"/>`);
    }
  }
  for (let r = 0; r <= rows; r += 1) {
    const gy = Math.min(H, r * cellSize);
    if (gy >= viewRect.y1 - 1 && gy <= viewRect.y2 + 1) {
      out.push(`<line x1="${X(viewRect.x1)}" y1="${Y(gy)}" x2="${X(viewRect.x2)}" y2="${Y(gy)}" stroke="#9aa" stroke-width="0.6" stroke-dasharray="3 3"/>`);
    }
  }
}

export function drawKeepouts(out, { viewRect, X, Y, L }, ctx) {
  // 禁布区
  for (const k of ctx.layout.keepouts || []) {
    if (!k.rect || !rectsOverlap(k.rect, viewRect)) continue;
    if (k.kind === 'mounting' || k.shape === 'circle') continue;
    const layer = ctx.board.layers === 4 && k.layers.length === 1 ? ` data-layer="${k.layers[0]}"` : '';
    if (k.polygon) {
      out.push(`<polygon${layer} points="${k.polygon.map((q) => `${X(q[0])},${Y(q[1])}`).join(' ')}" fill="#f6e05e" fill-opacity="0.12" stroke="#c80" stroke-dasharray="4 3"/>`);
    } else {
      const r = k.rect;
      out.push(`<rect${layer} x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="#f6e05e" fill-opacity="0.12" stroke="#c80" stroke-dasharray="4 3"/>`);
    }
  }
  const holes = ctx.design.meta?.wishboard?.floorplan?.holes || [];
  for (const hh of holes) out.push(`<circle cx="${X(hh.at[0])}" cy="${Y(hh.at[1])}" r="${L(hh.r)}" fill="none" stroke="#c80" stroke-dasharray="4 3"/>`);
}

export function drawAxes(out, { W, H, cols, rows, cellSize, viewRect, X, Y }, fsAxis = 10, below = 14) {
  for (let c = 0; c < cols; c += 1) {
    const cx1 = c * cellSize;
    const cx2 = Math.min(W, (c + 1) * cellSize);
    if (cx2 <= viewRect.x1 || cx1 >= viewRect.x2) continue;
    const midX = (Math.max(cx1, viewRect.x1) + Math.min(cx2, viewRect.x2)) / 2;
    const lbl = colToLetters(c);
    out.push(`<text x="${X(midX)}" y="${Y(viewRect.y2) - 6}" font-size="${fsAxis}" font-weight="600" text-anchor="middle" fill="#334">${lbl}</text>`);
    out.push(`<text x="${X(midX)}" y="${Y(viewRect.y1) + below}" font-size="${fsAxis}" font-weight="600" text-anchor="middle" fill="#334">${lbl}</text>`);
  }
  for (let r = 0; r < rows; r += 1) {
    const ry1 = r * cellSize;
    const ry2 = Math.min(H, (r + 1) * cellSize);
    if (ry2 <= viewRect.y1 || ry1 >= viewRect.y2) continue;
    const midY = (Math.max(ry1, viewRect.y1) + Math.min(ry2, viewRect.y2)) / 2;
    const lbl = String(r + 1);
    out.push(`<text x="${X(viewRect.x1) - 10}" y="${Y(midY) + 3.5}" font-size="${fsAxis}" font-weight="600" text-anchor="end" fill="#334">${lbl}</text>`);
    out.push(`<text x="${X(viewRect.x2) + 10}" y="${Y(midY) + 3.5}" font-size="${fsAxis}" font-weight="600" text-anchor="start" fill="#334">${lbl}</text>`);
  }
}

/**
 * 渲染整板或局部放大 SVG。
 * @param {{
 *   design: object,
 *   geometry: object,
 *   scale?: number,
 *   interactive?: boolean,
 *   title?: string,
 *   zoom?: string|number[]|{x1,y1,x2,y2}|null,
 *   congestion?: boolean,
 *   hotspots?: object|null,
 *   metrics?: object|null,
 *   gridCell?: number
 * }} opts
 */
export function renderRouteSvg(opts) {
  const { design, geometry, interactive } = opts;
  // 只有交互图带数据属性；位号、焊盘号可能包含引号，不能原样插进属性。
  const tag = (kind, id, layer = 0) => interactive
    ? ` data-kind="${kind}" data-id="${esc(id).replaceAll('"', '&quot;')}" data-layer="${Number(layer) || 0}"` : '';
  const ctx = buildContext({ design, geometry });
  const prov = resolveProvenance(design);
  const metrics = opts.metrics || (interactive ? { shortJumpers: { list: [] } } : measureRouting(design, geometry, { ctx, includeCongestion: !!opts.congestion }));
  const hotRes = opts.hotspots || (interactive ? {} : findHotspots(design, geometry, { ctx, metrics }));
  const view = previewViewport(ctx.board, opts);
  const { cellSize, W, H, viewRect, isZoom, zoomLabel, vw, vh, X, Y, L, svgW, svgH } = view;
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" font-family="sans-serif">`);
  if (!interactive) out.push(`<rect width="${svgW}" height="${svgH}" fill="#ffffff"/>`);

  // 裁剪区（局部放大时裁到视口）+ 规划箭头标记
  const clipId = 'board-clip';
  out.push(`<defs><clipPath id="${clipId}"><rect x="${X(viewRect.x1)}" y="${Y(viewRect.y2)}" width="${L(vw)}" height="${L(vh)}"/></clipPath>`
    + `<marker id="plan-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#b83280"/></marker></defs>`);

  // 解析可选的规划叠加层（通道、经过点、避让区、连接顺序）
  let compiledPlan = null;
  if (opts.plan) {
    if (opts.plan.entries && opts.plan.netRules) compiledPlan = opts.plan;
    else {
      const chk = checkRoutePlan(opts.plan, design, geometry, { ctx });
      if (chk.compiled) compiledPlan = chk.compiled;
    }
  }

  // 板框
  const cr = ctx.board.cornerRadius || 0;
  out.push(`<g clip-path="url(#${clipId})">`);
  const pointsOf = pts => pts.map(([x,y]) => `${X(x)},${Y(y)}`).join(' ');
  if (ctx.board.layers === 4 && cr.points) out.push(`<polygon points="${pointsOf(cr.points)}" fill="#eef5ea" stroke="#333" stroke-width="1.5"/>`);
  else out.push(`<rect x="${X(0)}" y="${Y(H)}" width="${L(W)}" height="${L(H)}"${cr > 0 ? ` rx="${L(cr)}" ry="${L(cr)}"` : ''} fill="#eef5ea" stroke="#333" stroke-width="1.5"/>`);

  // 可选拥挤图叠加
  if (opts.congestion && metrics.congestion) {
    for (const c of metrics.congestion.cells) {
      if (c.count <= 0) continue;
      const r = { x1: c.rect[0], y1: c.rect[1], x2: c.rect[2], y2: c.rect[3] };
      if (!rectsOverlap(r, viewRect)) continue;
      const ratio = Math.min(1.5, c.ratio);
      const fill = ratio >= 0.8 ? '#e53e3e' : ratio >= 0.5 ? '#dd6b20' : '#ecc94b';
      const opacity = n1(Math.min(0.45, 0.12 + ratio * 0.28));
      out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="${fill}" fill-opacity="${opacity}"/>`);
    }
  }

  // 内层整层铜只画一圈淡虚线，免得糊住外层；看板单看某一内层时再给它上淡底色。
  const inner = [...previewPlan(design)];
  inner.forEach(([id, { net }], i) => {
    if (!net) return;
    const d = 12 + i * 14;
    const pours = ctx.pourOf(net).filter(p => p.layers.includes(id));
    if (!pours.length) pours.push({ rect: G.rect(d, d, W - d, H - d) });
    for (const { rect: r, polygon } of pours) {
      const pts = polygon || (cr.points && r.x1 <= 0 && r.y1 <= 0 && r.x2 >= W && r.y2 >= H && cr.points);
      const tag = pts ? 'polygon' : 'rect';
      const shape = pts ? `points="${pointsOf(pts)}"` : `x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2-r.x1)}" height="${L(r.y2-r.y1)}"`;
      out.push(`<${tag} class="plane" data-layer="${id}" ${shape} fill="${LAYER_COLORS[id]}" fill-opacity="0" stroke="${LAYER_COLORS[id]}" stroke-opacity="0.6" stroke-width="${interactive ? 4 : 1.5}" stroke-dasharray="${interactive ? '22 16' : '9 6'}"><title>${esc(layerName(id) + ' 铺 ' + net)}</title></${tag}>`);
    }
  });

  drawGrid(out, view);

  drawKeepouts(out, view, ctx);

  // 器件外框
  const passiveKinds = new Set(['resistor', 'capacitor', 'inductor', 'ferrite', 'diode', 'fuse']);
  for (const p of ctx.partList) {
    if (!p.bbox || !rectsOverlap(p.bbox, viewRect)) continue;
    const b = p.bbox;
    const isPassive = passiveKinds.has(p.kind) && p.pads.length === 2;
    const fill = isPassive ? ' fill="#fffbe8" fill-opacity="0.68"' : ' fill="none"';
    const stroke = isPassive ? '#4a5568' : '#777';
    out.push(`<rect x="${X(b.x1)}" y="${Y(b.y2)}" width="${L(b.x2 - b.x1)}" height="${L(b.y2 - b.y1)}"${tag('part', p.id)}${fill} stroke="${stroke}" stroke-width="${isPassive ? '1' : '0.8'}"/>`);
  }

  // 短跳线高亮集合（底层/顶层过孔对及连线）
  const shortViaSet = new Set();
  for (const j of metrics.shortJumpers.list || []) {
    if (j.v1 && j.v1.index != null) shortViaSet.add(j.v1.index);
    if (j.v2 && j.v2.index != null) shortViaSet.add(j.v2.index);
  }

  // 规划底层叠加：通道（corridor）与避让区（avoid）画在走线下方，保持清晰可读
  if (compiledPlan) {
    for (const a of compiledPlan.avoid || []) {
      const isHard = a.mode === 'hard';
      const fill = isHard ? '#e53e3e' : '#dd6b20';
      const stroke = isHard ? '#9b2c2c' : '#c05621';
      for (const r of a.rects || []) {
        if (!rectsOverlap(r, viewRect)) continue;
        out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="${fill}" fill-opacity="${isHard ? '0.16' : '0.11'}" stroke="${stroke}" stroke-width="1.3" stroke-dasharray="${isHard ? '6 3' : '3 3'}"/>`);
        const lbl = `${isHard ? '禁入' : '避让'}${a.layer && a.layer !== 'any' ? `L${a.layer}` : ''}${a.netList ? `(${a.netList.slice(0, 2).join(',')})` : ''}`;
        out.push(`<text x="${X(r.x1) + 4}" y="${Y(r.y2) + 12}" font-size="9" font-weight="600" fill="${stroke}" stroke="#fff" stroke-width="2" paint-order="stroke">${esc(lbl)}</text>`);
      }
    }
    const drawCorridors = (rects, label) => {
      for (const r of rects || []) {
        if (!rectsOverlap(r, viewRect)) continue;
        out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="#319795" fill-opacity="0.11" stroke="#285e61" stroke-width="1.2" stroke-dasharray="6 4"/>`);
        out.push(`<text x="${X(r.x1) + 4}" y="${Y(r.y1) - 4}" font-size="9" font-weight="600" fill="#234e52" stroke="#fff" stroke-width="2" paint-order="stroke">${esc(label)}</text>`);
      }
    };
    for (const ne of compiledPlan.netEntries || []) {
      if (ne.corridorRects && ne.corridorRects.length) {
        drawCorridors(ne.corridorRects, `通道:${ne.nets.slice(0, 2).join(',')}${ne.nets.length > 2 ? '…' : ''}`);
      }
    }
    for (const ch of compiledPlan.chains || []) {
      for (const seg of ch.segments || []) {
        if (seg.explicit && seg.corridorRects && seg.corridorRects.length) {
          drawCorridors(seg.corridorRects, `链通道:${ch.net}(${seg.fromId}→${seg.toId})`);
        }
      }
    }
  }

  // 走线：底层在下、顶层在上；区分 tool / model / author
  const tracks = (design.pcb && design.pcb.tracks) || [];
  for (const layer of copperLayers(design).reverse()) {
    const baseColor = LAYER_COLORS[layer];
    if (ctx.board.layers === 4) (design.pcb?.fills || []).forEach((f, i) => {
      if (f.layer !== layer) return;
      const attrs = tag('fill', 'f' + (i + 1), layer) + ` points="${pointsOf(f.points)}"`;
      out.push(f.width ? `<polyline${attrs} fill="none" stroke="${baseColor}" stroke-width="${L(f.width)}" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<polygon${attrs} fill="${baseColor}" fill-opacity="0.55"/>`);
    });
    tracks.forEach((t, ti) => {
      if ((Number(t.layer) || 1) !== layer) return;
      if (!trackIntersectsRect(t, viewRect)) return;
      const src = prov.tracks[ti] || 'author';
      const pts = t.points || [];
      if (pts.length < 2) return;
      const dStr = pts.map((p) => `${X(p[0])},${Y(p[1])}`).join(' ');
      const sw = Math.max(1.2, L(Number(t.width) || 10));
      if (interactive) {
        out.push(`<g${tag('track', trackId(ti), layer)} fill="none" stroke="${baseColor}" stroke-linecap="round" stroke-width="${sw}">`);
        for (let i = 1; i < pts.length; i++) {
          const [a, b] = [pts[i - 1], pts[i]];
          out.push(`<line data-segment="${segId(ti, i - 1)}" x1="${X(a[0])}" y1="${Y(a[1])}" x2="${X(b[0])}" y2="${Y(b[1])}"/>`);
        }
        out.push('</g>');
      } else if (src === 'author') {
        // 作者手画线：深色外描边 + 实芯
        out.push(`<polyline points="${dStr}" fill="none" stroke="#1a202c" stroke-opacity="0.85" stroke-width="${n1(sw + 2.4)}" stroke-linecap="round" stroke-linejoin="round"/>`);
        out.push(`<polyline points="${dStr}" fill="none" stroke="${baseColor}" stroke-opacity="0.95" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`);
      } else if (src === 'model') {
        // 模型画的线：亮青色外描边 + 实芯 + 虚线中轴
        out.push(`<polyline points="${dStr}" fill="none" stroke="#00a3c4" stroke-opacity="0.9" stroke-width="${n1(sw + 2.6)}" stroke-linecap="round" stroke-linejoin="round"/>`);
        out.push(`<polyline points="${dStr}" fill="none" stroke="${baseColor}" stroke-opacity="0.92" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`);
        out.push(`<polyline points="${dStr}" fill="none" stroke="#ffffff" stroke-opacity="0.75" stroke-width="${n1(Math.max(0.8, sw * 0.25))}" stroke-dasharray="4 3" stroke-linecap="round"/>`);
      } else {
        // 工具自动走线：半透明实线
        out.push(`<polyline points="${dStr}" fill="none" stroke="${baseColor}" stroke-opacity="0.72" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
    });
  }

  // 短跳线连线高亮（醒目亮橙色虚线框出短跳线两个过孔之间的连线）
  for (const j of metrics.shortJumpers.list || []) {
    if (interactive) continue;
    const r = G.rectOfPoints([j.v1.at, j.v2.at]);
    if (!rectsOverlap(r, viewRect, 20)) continue;
    out.push(`<line x1="${X(j.v1.at[0])}" y1="${Y(j.v1.at[1])}" x2="${X(j.v2.at[0])}" y2="${Y(j.v2.at[1])}" stroke="#ff5500" stroke-width="3" stroke-dasharray="5 3" stroke-opacity="0.9"/>`);
  }

  // 焊盘
  for (const p of ctx.pads) {
    if (!rectsOverlap(p.rect, viewRect)) continue;
    const r = p.rect;
    if (interactive) out.push(`<g${tag('pad', p.ref + '.' + p.num, p.layers.length === 1 ? p.layers[0] : 0)}>`);
    const fill = p.tht ? '#b8860b' : p.layers[0] === 2 ? '#4f86d6' : '#e8a33d';
    out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="${fill}" fill-opacity="0.88"/>`);
    if (p.hole) out.push(`<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${L(p.hole / 2)}" fill="#fff"/>`);
    if (interactive) out.push('</g>');
  }

  // 过孔（标出非地过孔，短跳线过孔加亮橙外环）
  const vias = (design.pcb && design.pcb.vias) || [];
  vias.forEach((v, vi) => {
    const rad = (Number(v.diameter) || 24) / 2;
    const vr = { x1: v.at[0] - rad, y1: v.at[1] - rad, x2: v.at[0] + rad, y2: v.at[1] + rad };
    if (!rectsOverlap(vr, viewRect, 15)) return;
    const isGnd = ctx.isGround(v.net);
    const isShort = shortViaSet.has(vi);
    if (interactive) out.push(`<g${tag('via', viaId(vi))} data-ground="${isGnd}">`);
    if (isShort) {
      out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${n1(L(rad) + 4)}" fill="none" stroke="#ff5500" stroke-width="2.2"/>`);
    } else if (!isGnd) {
      out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${n1(L(rad) + 2.2)}" fill="none" stroke="#805ad5" stroke-width="1.4"/>`);
    }
    out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${L(rad)}" fill="${isGnd ? '#2f855a' : '#9f7aea'}"/>`);
    out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${L((Number(v.drill) || 12) / 2)}" fill="#fff"/>`);
    if (interactive) out.push('</g>');
  });

  // 器件位号
  const fsPart = interactive ? 25 : Math.max(8, Math.min(14, L(32)));
  for (const p of ctx.partList) {
    if (!p.bbox || !rectsOverlap(p.bbox, viewRect)) continue;
    const b = p.bbox;
    out.push(`<text${tag('label', p.id)} x="${X((b.x1 + b.x2) / 2)}" y="${Y((b.y1 + b.y2) / 2) + fsPart / 3}" font-size="${fsPart}" font-weight="600" text-anchor="middle" fill="#111" stroke="#fff" stroke-width="2.4" paint-order="stroke">${esc(p.id)}</text>`);
  }

  // 局部放大图专用：标出走线 tN、过孔 vN、焊盘 Ref.Pin 编号（整板图不标，免得看不清）
  if (isZoom || interactive) {
    if (interactive) out.push('<g class="numbers">');
    const fsLabel = Math.max(8, Math.min(11, L(14)));
    tracks.forEach((t, ti) => {
      if (!trackIntersectsRect(t, viewRect)) return;
      const pts = t.points || [];
      if (pts.length < 2) return;
      // 找落在视口内的一段中点来放编号
      let anchor = null;
      for (let i = 1; i < pts.length; i += 1) {
        const mid = [(pts[i - 1][0] + pts[i][0]) / 2, (pts[i - 1][1] + pts[i][1]) / 2];
        if (G.pointInRect(mid, viewRect, 5)) { anchor = mid; break; }
      }
      if (!anchor) anchor = pts[0];
      out.push(`<text${tag('label', trackId(ti), t.layer)} x="${X(anchor[0])}" y="${Y(anchor[1]) - 3}" font-size="${fsLabel}" font-weight="700" text-anchor="middle" fill="${LABEL_COLORS[t.layer] || LABEL_COLORS[1]}" stroke="#fff" stroke-width="2.2" paint-order="stroke">${trackId(ti)}</text>`);
    });
    vias.forEach((v, vi) => {
      if (!G.pointInRect(v.at, viewRect, 10)) return;
      out.push(`<text${interactive ? ` data-ground="${ctx.isGround(v.net)}"` : ''} x="${X(v.at[0]) + 7}" y="${Y(v.at[1]) - 5}" font-size="${fsLabel}" font-weight="700" fill="#553c9a" stroke="#fff" stroke-width="2.2" paint-order="stroke">${viaId(vi)}</text>`);
    });
    for (const p of ctx.pads) {
      if (!G.pointInRect(p.at, viewRect, 5)) continue;
      out.push(`<text${tag('label', p.ref + '.' + p.num, p.layers.length === 1 ? p.layers[0] : 0)} x="${X(p.x)}" y="${Y(p.y) + fsLabel / 3}" font-size="${Math.max(7, fsLabel - 1)}" text-anchor="middle" fill="#4a3000" stroke="#fff" stroke-width="1.8" paint-order="stroke">${esc(`${p.ref}.${p.num}`)}</text>`);
    }
    if (interactive) out.push('</g>');
  } else {
    // 整板图：最差位置排名徽章 #1..#10
    for (const h of hotRes.hotspots || []) {
      const hx = X(h.at[0]);
      const hy = Y(h.at[1]);
      const badgeColor = h.tier === 1 ? '#c53030' : h.tier === 2 ? '#dd6b20' : '#d69e2e';
      out.push(`<circle cx="${hx}" cy="${hy}" r="9" fill="${badgeColor}" stroke="#fff" stroke-width="1.6"/>`);
      out.push(`<text x="${hx}" y="${hy + 3.5}" font-size="9.5" font-weight="700" text-anchor="middle" fill="#fff">${h.rank}</text>`);
    }
  }

  // 规划顶层叠加：连接顺序（chains 虚线箭头）与经过点（waypoints 菱形标号）
  if (compiledPlan) {
    for (const ch of compiledPlan.chains || []) {
      for (let i = 0; i < ch.pads.length - 1; i += 1) {
        const pA = ch.pads[i].at;
        const pB = ch.pads[i + 1].at;
        const r = G.rectOfPoints([pA, pB]);
        if (!rectsOverlap(r, viewRect, 20)) continue;
        out.push(`<line x1="${X(pA[0])}" y1="${Y(pA[1])}" x2="${X(pB[0])}" y2="${Y(pB[1])}" stroke="#b83280" stroke-width="1.8" stroke-dasharray="6 4" stroke-opacity="0.85" marker-end="url(#plan-arrow)"/>`);
        const mx = (pA[0] + pB[0]) / 2; const my = (pA[1] + pB[1]) / 2;
        out.push(`<text x="${X(mx)}" y="${Y(my) - 4}" font-size="9" font-weight="700" text-anchor="middle" fill="#97266d" stroke="#fff" stroke-width="2" paint-order="stroke">${esc(`${ch.net}#${i + 1}`)}</text>`);
      }
    }
    const drawWp = (pt, label) => {
      if (!G.pointInRect(pt, viewRect, 15)) return;
      const px = X(pt[0]); const py = Y(pt[1]);
      out.push(`<polygon points="${px},${py - 6} ${px + 6},${py} ${px},${py + 6} ${px - 6},${py}" fill="#38a169" fill-opacity="0.9" stroke="#fff" stroke-width="1.4"/>`);
      out.push(`<text x="${px + 8}" y="${py + 3}" font-size="9" font-weight="700" fill="#22543d" stroke="#fff" stroke-width="2" paint-order="stroke">${esc(label)}</text>`);
    };
    for (const ne of compiledPlan.netEntries || []) {
      (ne.waypoints || []).forEach((wp, wi) => drawWp(wp, `${ne.nets[0]}·W${wi + 1}`));
    }
    for (const ch of compiledPlan.chains || []) {
      for (const seg of ch.segments || []) {
        (seg.waypoints || []).forEach((wp, wi) => drawWp(wp, `${ch.net}·W${wi + 1}`));
      }
    }
  }

  out.push('</g>');

  // 视口外框与网格行列坐标标签（A, B, C... / 1, 2, 3...）
  out.push(`<rect x="${X(viewRect.x1)}" y="${Y(viewRect.y2)}" width="${L(vw)}" height="${L(vh)}" fill="none" stroke="#444" stroke-width="1"/>`);
  if (interactive) drawAxes(out, view, 28, 32);
  else drawAxes(out, view);

  // 图例
  const titleText = opts.title ? `${esc(opts.title)}　` : '';
  const zoomText = isZoom ? `局部 ${esc(zoomLabel)}　` : `整板 ${n1(W)}×${n1(H)} mil（网格 ${cellSize} mil）　`;
  const legend = `${titleText}${zoomText}红:顶层 蓝:底层 | 实线:tool 青边白虚芯:model 黑边:author | 紫圈:非地孔 橙虚线:短跳线${!isZoom ? ' 编号圆:最差位置' : ''}${compiledPlan ? ' | 青框:通道 红/橙框:避让 绿菱:经过点 紫箭:链顺序' : ''}${opts.congestion ? ' 热力格:拥挤度' : ''}`;
  // 四层板多一行内层图例，原图例那行不动。
  const extra = !interactive && inner.length ? 16 : 0;
  if (!interactive) out.push(`<text x="8" y="${svgH - 9}" font-size="10.5" fill="#333">${legend}</text>`);
  if (extra) {
    const notes = inner.map(([id, { net }]) => `<tspan fill="${LAYER_COLORS[id]}" font-weight="700">■ ${layerName(id)}</tspan><tspan> ${esc(net ? '铺 ' + net + '（虚线圈）' : '不铺铜')}　</tspan>`);
    out.push(`<text x="8" y="${svgH + 6}" font-size="10.5" fill="#333">${notes.join('')}</text>`);
    out[0] = out[0].replace(/height="\d+" viewBox="0 0 (\d+) \d+"/, `height="${svgH + extra}" viewBox="0 0 $1 ${svgH + extra}"`);
    out[1] = out[1].replace(`height="${svgH}"`, `height="${svgH + extra}"`);
  }
  out.push('</svg>');
  return { svg: `${out.join('\n')}\n`, width: svgW, height: svgH + extra, viewRect };
}

/**
 * 与局部放大图对应的文字清单（任务 04d1 第 7.3 节）：
 * 列出区域内的走线、过孔、焊盘、器件外框、禁布区（带编号、网络、层、来源和坐标）。
 */
export function regionInventory(design, geometry, zoomSpec, { gridCell = DEFAULT_GRID_CELL } = {}) {
  const ctx = buildContext({ design, geometry });
  const prov = resolveProvenance(design);
  let rect;
  let label;
  if (zoomSpec && typeof zoomSpec === 'object' && !Array.isArray(zoomSpec) && zoomSpec.x1 !== undefined) {
    rect = zoomSpec;
    label = `[${r1(rect.x1)},${r1(rect.y1)},${r1(rect.x2)},${r1(rect.y2)}]`;
  } else {
    const reg = parseRegion(zoomSpec, ctx.board, { cellSize: gridCell });
    rect = reg.rect;
    label = reg.label;
  }

  const tracks = [];
  ((design.pcb && design.pcb.tracks) || []).forEach((t, ti) => {
    if (!trackIntersectsRect(t, rect)) return;
    const pts = (t.points || []).map((p) => [r1(p[0]), r1(p[1])]);
    const segments = [];
    for (let si = 0; si < pts.length - 1; si += 1) {
      if (G.segRectDist(t.points[si], t.points[si + 1], rect) <= (Number(t.width) || 10) / 2 + 1e-6) {
        segments.push({ id: segId(ti, si), from: pts[si], to: pts[si + 1], length_mil: r1(G.dist(t.points[si], t.points[si + 1])) });
      }
    }
    tracks.push({
      id: trackId(ti),
      net: t.net || null,
      layer: t.layer,
      width: t.width,
      source: prov.tracks[ti] || 'author',
      points: pts,
      segments
    });
  });

  const vias = [];
  ((design.pcb && design.pcb.vias) || []).forEach((v, vi) => {
    const rad = (Number(v.diameter) || 24) / 2;
    if (!G.pointInRect(v.at, rect, rad)) return;
    vias.push({
      id: viaId(vi),
      net: v.net || null,
      source: prov.vias[vi] || 'author',
      at: [r1(v.at[0]), r1(v.at[1])],
      diameter: v.diameter,
      drill: v.drill,
      cell: cellOfPoint(v.at, ctx.board, gridCell)
    });
  });

  const pads = ctx.pads
    .filter((p) => rectsOverlap(p.rect, rect))
    .map((p) => ({
      id: `${p.ref}.${p.num}`,
      ref: p.ref,
      num: String(p.num),
      net: p.net || null,
      layers: p.layers,
      at: [r1(p.x), r1(p.y)],
      rect: [r1(p.rect.x1), r1(p.rect.y1), r1(p.rect.x2), r1(p.rect.y2)]
    }))
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));

  const parts = ctx.partList
    .filter((p) => p.bbox && rectsOverlap(p.bbox, rect))
    .map((p) => ({
      ref: p.id,
      kind: p.kind,
      bbox: [r1(p.bbox.x1), r1(p.bbox.y1), r1(p.bbox.x2), r1(p.bbox.y2)]
    }))
    .sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));

  const keepouts = (ctx.layout.keepouts || [])
    .filter((k) => k.rect && rectsOverlap(k.rect, rect))
    .map((k, i) => ({
      id: k.id || `ko${i + 1}`,
      kind: k.kind || 'keepout',
      reason: k.reason || null,
      prohibit: k.prohibit || [],
      layers: k.layers || copperLayers(design),
      rect: [r1(k.rect.x1), r1(k.rect.y1), r1(k.rect.x2), r1(k.rect.y2)]
    }));

  return {
    routesHash: routesHash(design),
    region: label,
    rect: [r1(rect.x1), r1(rect.y1), r1(rect.x2), r1(rect.y2)],
    tracks,
    vias,
    pads,
    parts,
    keepouts
  };
}

/** 格式化区域文字清单。 */
export function formatRegionInventory(inv) {
  const L = [`区域清单 ${inv.region}（矩形 [${inv.rect.join(', ')}] mil${inv.routesHash ? `，routesHash ${inv.routesHash}` : ''}）：`];
  L.push(`  走线（${inv.tracks.length} 条）：`);
  for (const t of inv.tracks) {
    const segs = t.segments.map((s) => `${s.id}:(${s.from.join(',')})→(${s.to.join(',')})`).join(' ');
    L.push(`    ${t.id} | ${t.net || '无网'} | 层${t.layer} | 宽${t.width} | ${t.source} | ${segs}`);
  }
  L.push(`  过孔（${inv.vias.length} 个）：`);
  for (const v of inv.vias) {
    L.push(`    ${v.id} | ${v.net || '无网'} | ${v.source} | (${v.at.join(',')}) | D=${v.diameter}/${v.drill}`);
  }
  L.push(`  焊盘（${inv.pads.length} 个）：`);
  for (const p of inv.pads) {
    L.push(`    ${p.id} | ${p.net || 'NC'} | 层[${p.layers.join(',')}] | 中心(${p.at.join(',')}) | 框[${p.rect.join(',')}]`);
  }
  L.push(`  器件外框（${inv.parts.length} 个）：`);
  for (const p of inv.parts) {
    L.push(`    ${p.ref}（${p.kind}）| 框[${p.bbox.join(',')}]`);
  }
  if (inv.keepouts.length) {
    L.push(`  禁布区（${inv.keepouts.length} 处）：`);
    for (const k of inv.keepouts) {
      L.push(`    ${k.id}（${k.kind}${k.reason ? `：${k.reason}` : ''}）| 禁[${k.prohibit.join(',')}] | 框[${k.rect.join(',')}]`);
    }
  }
  return L.join('\n');
}

// ---------------------------------------------------------------- 无头浏览器 SVG → PNG（零第三方依赖）

/** 查找本机可用的 Edge 或 Chrome 可执行文件路径；未找到返回 null。 */
export function findHeadlessBrowser() {
  if (process.env.WISH_NO_BROWSER === '1') return null;
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    ]
    : process.platform === 'darwin'
      ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      ]
      : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge'
      ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * 用本机 Edge/Chrome 无头模式把 SVG 转为 PNG。找不到浏览器时不报错，返回 { ok: false, reason }。
 * @param {string} svgPath 已写出的 SVG 文件路径
 * @param {string} pngPath 目标 PNG 文件路径
 * @param {{ width?: number, height?: number }} [size]
 */
export function svgToPng(svgPath, pngPath, { width = 1200, height = 900 } = {}) {
  const browser = findHeadlessBrowser();
  if (!browser) return { ok: false, reason: '未检测到本机 Edge 或 Chrome，仅输出 SVG' };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-png-'));
  try {
    const svgContent = fs.readFileSync(svgPath, 'utf8');
    const htmlPath = path.join(tmpDir, 'render.html');
    const w = Math.max(200, Math.ceil(width));
    const h = Math.max(200, Math.ceil(height));
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden;width:${w}px;height:${h}px;}svg{display:block;width:${w}px;height:${h}px;}</style></head><body>${svgContent}</body></html>`;
    fs.writeFileSync(htmlPath, html, 'utf8');
    fs.mkdirSync(path.dirname(path.resolve(pngPath)), { recursive: true });
    const absPng = path.resolve(pngPath);
    const profileDir = path.join(tmpDir, 'profile');
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-component-update',
      '--disable-background-networking',
      `--user-data-dir=${profileDir}`,
      '--hide-scrollbars',
      `--window-size=${w},${h}`,
      `--screenshot=${absPng}`,
      pathToFileURL(htmlPath).href
    ];
    const proc = spawnSync(browser, args, {
      timeout: 25000, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir }
    });
    if (proc.status !== 0 || !fs.existsSync(absPng)) {
      return { ok: false, reason: `无头浏览器转换 PNG 失败（exit=${proc.status}），仅输出 SVG` };
    }
    return { ok: true, browser: path.basename(browser), pngPath: absPng };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* 浏览器退出后可能仍短暂占用文件，清理失败不覆盖截图结果。 */ }
  }
}

/** 写出一套预览（SVG + 可选 PNG），返回产物路径与状态说明。 */
export function writePreviewFiles(svgResult, basePathNoExt, { png = true } = {}) {
  const svgPath = `${basePathNoExt}.svg`;
  fs.mkdirSync(path.dirname(path.resolve(svgPath)), { recursive: true });
  fs.writeFileSync(svgPath, svgResult.svg, 'utf8');
  if (!png) return { svgPath, pngPath: null, pngNote: '未请求 PNG' };
  const pngPath = `${basePathNoExt}.png`;
  const r = svgToPng(svgPath, pngPath, { width: svgResult.width, height: svgResult.height });
  return {
    svgPath,
    pngPath: r.ok ? pngPath : null,
    pngNote: r.ok ? `已用 ${r.browser} 生成 PNG` : r.reason
  };
}
