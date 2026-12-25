// 草稿的统计和页面图。合法、交叉和正式摆放用同一套代码；在单独的线程里跑，不卡页面。
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { connectivity } from '../drc-lite/check.js';
import { load } from '../exam/pack.js';
import { wireDetails } from '../exam/metrics.js';
import { buildContext } from '../lint/context.js';
import { layerStack } from '../route/preview.js';
import { currentBoard } from '../stages/current.js';
import { read } from '../util/atomic.js';
import { evaluate, pageOf } from './place.js';
import { airwires } from './pcb.js';

// 导入的 PCB 没有考场那套封装数据，把草稿的位置和走线套在当前板上。
function onBoard(dir, place) {
  const { design, geometry } = currentBoard(dir);
  design.pcb.place = { ...design.pcb.place, ...Object.fromEntries(place.map(r => [r.ref, [r.x, r.y, r.rot]])) };
  const ex = { design, geometry }, ctx = buildContext(ex), groundLines = [];
  const { stats, lines } = wireDetails(ctx, { ground: groundLines });
  return { rows: place, ex, ctx, lines, groundLines, errors: [], notes: [], invalid: new Set(), missing: [], legal: true, stats: { cross: stats.飞线交叉 } };
}

export function drawSketch({ dir, place, tracks, vias }) {
  const ev = read(path.join(dir, '进度.json'))?.已有PCB ? onBoard(dir, place) : evaluate(load(dir), place);
  const { ex: { design, geometry }, ctx } = ev, ground = n => ctx.isGround(n);
  Object.assign(design.pcb, { tracks, vias });
  const { svg, margin, width, height, info } = pageOf(dir, null, ev, { rawSha: '', history: { cursor: 0, states: [''] } });
  let { lines, ground: groundLines } = info, open = null;
  if (tracks.length || vias.length) {
    // 布过线就只画还没连上的。
    const conn = connectivity(design, geometry);
    open = conn.unconnected.length;
    const left = airwires(conn, ctx.pads.map(p => ({ ref: p.ref, num: p.num, center: p.at })));
    lines = left.filter(l => !ground(l.net));
    groundLines = left.filter(l => ground(l.net));
  }
  const slim = l => ({ pair: l.pair, power: l.power });
  // 没摆的器件单独报数，不混进错误里。
  const errors = ev.errors.length - ev.missing.length;
  return { svg, margin, width, height, layers: layerStack(design), parts: info.parts.map(({ ref, bbox }) => ({ ref, bbox })),
    lines: lines.map(slim), ground: groundLines.map(slim), bad: info.bad, errors: info.errors.filter(e => e.at).map(e => e.text).slice(0, 20),
    stats: { cross: ev.stats.cross, vias: open === null ? null : vias.filter(v => !ground(v.net)).length, groundVias: vias.filter(v => ground(v.net)).length,
      open, errors, legal: !errors, missing: ev.missing.length } };
}

parentPort?.on('message', job => {
  try { parentPort.postMessage(drawSketch(job)); } catch (e) { parentPort.postMessage({ error: e.message || '画不出来' }); }
});
