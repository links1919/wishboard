// 仅为间距拒绝生成候选。不修改原 edits、不替用户提交；候选必须重新通过整组 edit 和板级复核。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const round = n => Math.round(n * 1000) / 1000;
const delta = (a, b) => [b[0] - a[0], b[1] - a[1]];
const distance = (a, b) => Math.hypot(...delta(a, b));
const parallel = ([x, y]) => x === 0 || y === 0 || Math.abs(Math.abs(x) - Math.abs(y)) < 0.001;
const shift = (a, d) => [round(a[0] + d[0]), round(a[1] + d[1])];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];

// 让原来的相邻线段沿自身方向伸缩，取它与平移后直线的交点。
function corner(a, neighbor, dir, move) {
  if (!Array.isArray(neighbor)) return shift(a, move);
  const leg = delta(a, neighbor);
  const det = cross(leg, dir);
  if (!det) return shift(a, move);
  const t = cross(move, dir) / det;
  return shift(a, leg.map(v => v * t));
}

function candidate(doc, original, failure, err, move) {
  const next = structuredClone(doc);
  const op = next.edits[failure.opIndex];
  const moved = new Map();
  if (err.segment) {
    const i = err.segment - 1;
    const dir = delta(err.from, err.to);
    moved.set(String(err.from), corner(err.from, op.points[i-1], dir, move));
    moved.set(String(err.to), corner(err.to, op.points[i+2], dir, move));
  } else moved.set(String(err.at), shift(err.at, move));
  // 共享端点（含分在不同 draw 中的过孔和走线）同步移动。字符串锚点不改写。
  for (const [i, item] of next.edits.entries()) {
    if (item.op !== 'draw' || item.net !== op.net) continue;
    const old = original.edits[i];
    for (const [j, v] of (item.vias || []).entries()) {
      v.at = moved.get(String(v.at)) || v.at;
      if (distance(old.vias[j].at, v.at) > 6.000001) return null;
    }
    for (const [j, pt] of (item.points || []).entries()) {
      if (!Array.isArray(pt)) continue;
      const q = item.points[j] = moved.get(String(pt)) || pt;
      if (distance(old.points[j], q) > 6.000001) return null;
      const prev = item.points[j-1];
      if (Array.isArray(prev) && (!parallel(delta(prev, q)) || distance(prev, q) < 0.001)) return null;
    }
  }
  return next;
}

function signed(doc) {
  const copy = structuredClone(doc);
  const digest = createHash('sha256').update(JSON.stringify(copy)).digest('hex');
  copy.edits[0].reason += ` [WishBoard 修正:${digest}]`;
  return JSON.stringify(copy, null, 2) + '\n';
}

function save(file, doc) {
  const target = path.join(path.dirname(file), `${path.parse(file).name}-修正.json`);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st) fs.writeFileSync(target, signed(doc), { flag: 'wx' });
  else {
    if (!st.isFile() || st.nlink !== 1) return null;
    const old = fs.readFileSync(target, 'utf8');
    const prev = JSON.parse(old);
    prev.edits[0].reason = prev.edits[0].reason.replace(/ \[WishBoard 修正:[a-f0-9]{64}\]$/, '');
    if (old !== signed(prev)) return null;
    // 只替换目录项，不跟随链接写入。
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, signed(doc), { flag: 'wx' });
    try { fs.renameSync(temp, target); } finally { fs.rmSync(temp, { force: true }); }
  }
  return path.basename(target);
}

export function suggestEdit(file, original, failures, validate) {
  if (typeof file !== 'string') return null;
  let doc = original, remaining = 32;
  const moves = [];
  while (remaining > 0) {
    const f = failures[0], e = f?.errors[0];
    if (f?.op !== 'draw' || !['clearance', 'edge'].includes(e?.kind) || e.shortBy_mil > 6) return null;
    const [x, y] = e.segment ? delta(e.from, e.to).map(Math.sign) : [0, 0];
    const dirs = e.segment ? [[-y,x],[y,-x]] : [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]];
    let progress = false;
    outer: for (const d of new Set([Math.max(0.1, e.shortBy_mil), Math.min(6, e.shortBy_mil + 0.1), 2, 4, 6])) {
      if (d < e.shortBy_mil) continue;
      for (const dir of dirs) {
        const move = dir.map(v => round(v * d / Math.hypot(...dir)));
        const next = candidate(doc, original, f, e, move);
        if (!next || JSON.stringify(next) === JSON.stringify(doc)) continue;
        if (--remaining < 0) return null;
        const result = validate(next);
        const errs = result.report.failures || [];
        if (!result.ok && (!errs.length || errs.some(g => g.opIndex === f.opIndex && g.errors.some(h => h.segment === e.segment && h.viaIndex === e.viaIndex)))) continue;
        moves.push(`第 ${f.opIndex+1} 条${e.segment ? `线段 ${e.segment}` : `过孔 ${e.viaIndex}`} 平移 (${move.join(', ')})，${round(Math.hypot(...move))} mil`);
        if (result.ok) {
          if (result.metricsAfter.drc.errors || result.metricsAfter.connectivity.unconnected.some(n => !result.metricsBefore.connectivity.unconnected.includes(n))) return null;
          try {
            const name = save(file, next);
            return name ? { file: name, moves, text: `建议（未执行）：${name}；${moves.join('；')}` } : null;
          } catch { return null; } // 同名非工具文件或不可写：保留原拒绝说明
        }
        progress = true;
        failures = errs;
        doc = next;
        break outer;
      }
    }
    if (!progress) break;
  }
  return null;
}
