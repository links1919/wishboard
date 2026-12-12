#!/usr/bin/env node
// 由 design.json + geometry.json 画 PCB 俯视示意图（SVG）：板框、器件外框、焊盘、走线（顶层红、底层蓝）、过孔、
// 安装孔禁布圆、禁布区和位号。只用于人工检查布局，不是制造文件；几何与 lint、drc-lite 用的是同一套（src/lint/context.js）。
//
// 用法：node tools/preview-svg.js --design design.json --geometry geometry.json [--out preview.svg] [--scale 0.5] [--title 文字]
//       node tools/preview-svg.js --board 555-breathing-typec --spec cases/01-555-breathing-typec/golden/spec.json --out boards/555-breathing-typec/preview.svg
//       （--board：先按板模板合成、展开，再画；boards/555-breathing-typec/preview.svg 就是这样生成的）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildContext } from '../src/lint/context.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard } from '../src/boards/index.js';
import { compose } from '../src/compose/index.js';
import { expand } from '../src/floorplan/expand.js';
import { routeDesign } from '../src/route/router.js';
import { autoRoutes } from '../src/pipeline/impl/route.js';

/** 按板模板合成并展开（有待布线网络时由 wish route 自动布线；日期固定，输出与运行日期无关）。 */
export function boardDesign(boardId, spec) {
  const library = loadLibrary();
  const b = loadBoard(boardId);
  const composed = compose({ spec, blocksDoc: b.blocks, library });
  if (!composed.design) throw new Error(`合成失败：${composed.issues.map((i) => i.msg).join('；')}`);
  const now = new Date('2026-12-08T00:00:00Z');
  const baseTracks = (b.routes && b.routes.tracks ? b.routes.tracks : []).filter((t) => !t.auto);
  const baseVias = (b.routes && b.routes.vias ? b.routes.vias : []).filter((v) => !v.auto);
  const baseTds = (b.routes && b.routes.teardrops ? b.routes.teardrops : []).filter((t) => !t.auto);
  const baseRoutes = { version: 1, tracks: baseTracks, vias: baseVias, ...(baseTds.length ? { teardrops: baseTds } : {}) };
  let ex = expand({ composed, floorplan: b.floorplan, routes: baseRoutes, intent: b.intent, library, spec, now, stitch: false });
  if (ex.ok && ex.pending.length > 0) {
    const layers = b.floorplan && b.floorplan.routing && b.floorplan.routing.layers ? b.floorplan.routing.layers : undefined;
    const r = routeDesign(ex.design, ex.geometry, { floorplan: b.floorplan, spec, layers, context: 'pipeline' });
    if (!r.ok) throw new Error(`自动布线失败：${r.report.failures.map((f) => f.net).join('、')}`);
    const auto = autoRoutes(r);
    const allTds = [...baseTds, ...(auto.teardrops || [])];
    const merged = {
      version: 1,
      tracks: [...baseTracks, ...auto.tracks],
      vias: [...baseVias, ...auto.vias],
      ...(allTds.length ? { teardrops: allTds } : {})
    };
    ex = expand({ composed, floorplan: b.floorplan, routes: merged, intent: b.intent, library, spec, now, stitch: true, trim: true, routingMeta: r.meta });
  } else {
    ex = expand({ composed, floorplan: b.floorplan, routes: baseRoutes, intent: b.intent, library, spec, now, stitch: true, trim: true });
  }
  return { design: ex.design, geometry: ex.geometry, board: b };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n1 = (v) => Math.round(v * 10) / 10;

/**
 * @param {{design, geometry, scale?: number, title?: string}} o
 * @returns {string} SVG 文本
 */
export function previewSvg({ design, geometry, scale = 0.5, title = '' }) {
  const ctx = buildContext({ design, geometry });
  const W = ctx.board.width; const H = ctx.board.height;
  const M = 60; // 四周留白（mil）
  const X = (x) => n1((x + M) * scale);
  const Y = (y) => n1((H - y + M) * scale);
  const L = (v) => n1(v * scale);
  const out = [];
  const w = X(W + M); const h = n1((H + 2 * M) * scale) + 24;
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="sans-serif">`);
  out.push(`<rect width="${w}" height="${h}" fill="#ffffff"/>`);
  // 板框
  const cr = ctx.board.cornerRadius || 0;
  out.push(`<rect x="${X(0)}" y="${Y(H)}" width="${L(W)}" height="${L(H)}"${cr > 0 ? ` rx="${L(cr)}" ry="${L(cr)}"` : ''} fill="#e9f2e4" stroke="#333" stroke-width="1.5"/>`);
  // 禁布区
  for (const k of ctx.layout.keepouts || []) {
    if (!k.rect) continue;
    const r = k.rect;
    if (k.kind === 'mounting' || k.shape === 'circle') continue;
    if (k.polygon) { out.push(`<polygon points="${k.polygon.map((q) => `${X(q[0])},${Y(q[1])}`).join(' ')}" fill="none" stroke="#c80" stroke-dasharray="4 3"/>`); continue; }
    out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="none" stroke="#c80" stroke-dasharray="4 3"/>`);
  }
  const holes = (design.meta && design.meta.wishboard && design.meta.wishboard.floorplan && design.meta.wishboard.floorplan.holes) || [];
  for (const hh of holes) out.push(`<circle cx="${X(hh.at[0])}" cy="${Y(hh.at[1])}" r="${L(hh.r)}" fill="none" stroke="#c80" stroke-dasharray="4 3"/>`);
  // 器件外框（无源两脚件加浅底色，便于直观看出成排对齐）
  const passiveKinds = new Set(['resistor', 'capacitor', 'inductor', 'ferrite', 'diode', 'fuse']);
  for (const p of ctx.partList) {
    if (!p.bbox) continue;
    const b = p.bbox;
    const isPassive = passiveKinds.has(p.kind) && p.pads.length === 2;
    const fill = isPassive ? ' fill="#fffbe8" fill-opacity="0.72"' : ' fill="none"';
    const stroke = isPassive ? '#4a5568' : '#777';
    out.push(`<rect x="${X(b.x1)}" y="${Y(b.y2)}" width="${L(b.x2 - b.x1)}" height="${L(b.y2 - b.y1)}"${fill} stroke="${stroke}" stroke-width="${isPassive ? '1' : '0.8'}"/>`);
  }
  // 底层走线在下，顶层在上
  for (const layer of [2, 1]) {
    const color = layer === 1 ? '#d33' : '#36c';
    for (const s of ctx.segments.filter((q) => q.layer === layer)) {
      out.push(`<line x1="${X(s.a[0])}" y1="${Y(s.a[1])}" x2="${X(s.b[0])}" y2="${Y(s.b[1])}" stroke="${color}" stroke-opacity="0.75" stroke-width="${L(s.width)}" stroke-linecap="round"/>`);
    }
  }
  // 焊盘
  for (const p of ctx.pads) {
    const r = p.rect;
    const fill = p.tht ? '#b8860b' : p.layers[0] === 2 ? '#4f86d6' : '#e8a33d';
    out.push(`<rect x="${X(r.x1)}" y="${Y(r.y2)}" width="${L(r.x2 - r.x1)}" height="${L(r.y2 - r.y1)}" fill="${fill}" fill-opacity="0.85"/>`);
    if (p.hole) out.push(`<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${L(p.hole / 2)}" fill="#fff"/>`);
  }
  // 过孔
  for (const v of ctx.vias) {
    out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${L(v.diameter / 2)}" fill="${ctx.isGround(v.net) ? '#2a7' : '#a5c'}"/>`);
    out.push(`<circle cx="${X(v.at[0])}" cy="${Y(v.at[1])}" r="${L(v.drill / 2)}" fill="#fff"/>`);
  }
  // 位号（带白描边，压在红蓝走线和焊盘上仍清晰可读）
  const fs0 = Math.max(8, L(36));
  for (const p of ctx.partList) {
    if (!p.bbox) continue;
    const b = p.bbox;
    out.push(`<text x="${X((b.x1 + b.x2) / 2)}" y="${Y((b.y1 + b.y2) / 2) + fs0 / 3}" font-size="${fs0}" font-weight="600" text-anchor="middle" fill="#111" stroke="#fff" stroke-width="2.4" paint-order="stroke">${esc(p.id)}</text>`);
  }
  const legend = `${title ? `${esc(title)}　` : ''}${n1(W)} × ${n1(H)} mil　红：顶层走线　蓝：底层走线　${ctx.pads.some((p) => !p.tht && p.layers[0] === 2) ? '蓝色焊盘：背面器件　' : ''}绿点：GND 过孔　紫点：其他过孔　虚线：禁布`;
  out.push(`<text x="6" y="${h - 8}" font-size="11" fill="#333">${legend}</text>`);
  out.push('</svg>');
  return `${out.join('\n')}\n`;
}

function main(argv) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const d = get('--design'); const g = get('--geometry'); const bid = get('--board');
  let design; let geometry; let title = get('--title') || '';
  if (bid) {
    const specFile = get('--spec');
    if (!specFile) { console.error('--board 需要同时给 --spec <spec.json>'); return 2; }
    ({ design, geometry } = boardDesign(bid, JSON.parse(fs.readFileSync(specFile, 'utf8'))));
    title = title || `L1 板模板 ${bid}`;
  } else if (d && g) {
    design = JSON.parse(fs.readFileSync(d, 'utf8'));
    geometry = JSON.parse(fs.readFileSync(g, 'utf8'));
  } else { console.error('用法：node tools/preview-svg.js --design design.json --geometry geometry.json | --board <板 id> --spec spec.json [--out preview.svg] [--scale 0.5] [--title 文字]'); return 2; }
  const svg = previewSvg({ design, geometry, scale: Number(get('--scale')) || 0.5, title });
  const out = get('--out');
  if (out) fs.writeFileSync(out, svg); else process.stdout.write(svg);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
