// 几何比较（任务 04 第 3 节第 3 步、V6）：构建时导出的 geometry（官方 build.js --geometry）与第 4 步缓存的 geometry.json 逐个焊盘比较。
// 差异超过 0.1 mil 的列出来，并指出是哪个功能块的几何缓存（blocks/<块>/block.json 的 geometry）。
// 另外核对钻孔：官方 --geometry 对库器件不输出钻孔，所以钻孔以构建出的工程为准（构建后回读的焊盘），
// 缓存里没有钻孔、工程里是通孔的焊盘单独列出（holesMissing），见 holes.js。

export const TOLERANCE_MIL = 0.1;

const num = (v) => (typeof v === 'number' ? v : Number(v));
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 位号 → { inst, block }：由 design.meta.wishboard.refMap（"实例.块内位号" → 全局位号）和 instances 反查。 */
export function refOwners(design) {
  const wb = (design && design.meta && design.meta.wishboard) || {};
  const refMap = wb.refMap || {};
  const inst = wb.instances || {};
  const out = {};
  for (const [k, ref] of Object.entries(refMap)) {
    const i = k.indexOf('.');
    const id = i > 0 ? k.slice(0, i) : k;
    const local = i > 0 ? k.slice(i + 1) : null;
    out[ref] = { inst: id, local, block: inst[id] ? inst[id].block : null };
  }
  return out;
}

const holeSize = (h) => {
  if (h === null || h === undefined) return 0;
  if (typeof h === 'number') return h;
  if (Array.isArray(h)) return num(h[1]) || 0;
  return num(h.width || h.diameter) || 0;
};

/**
 * @param {{footprints: Array}} built  build.js --geometry 的输出
 * @param {{footprints: Array}} cached 第 4 步缓存的 geometry.json
 * @param {object} [design] design.json（用来把位号对到功能块）
 * @returns {{ ok, tolerance, footprints, pads, diffs, missing, extra, byBlock, summary }}
 */
export function compareGeometry(built, cached, design = null, { tolerance = TOLERANCE_MIL } = {}) {
  const owners = refOwners(design);
  const b = new Map((built.footprints || []).map((f) => [String(f.ref), f]));
  const c = new Map((cached.footprints || []).map((f) => [String(f.ref), f]));
  const diffs = [];
  const missing = [];
  const extra = [];
  let pads = 0;
  const own = (ref) => owners[ref] || { inst: null, block: null };
  for (const [ref, fc] of c) {
    const fb = b.get(ref);
    if (!fb) { missing.push({ ref, what: '构建出的 geometry 里没有这个器件', ...own(ref) }); continue; }
    const bp = new Map((fb.pads || []).map((p) => [String(p.num), p]));
    const cp = new Map((fc.pads || []).map((p) => [String(p.num), p]));
    for (const [n, p] of cp) {
      const q = bp.get(n);
      if (!q) { missing.push({ ref, num: n, what: '构建出的 geometry 里没有这个焊盘', ...own(ref) }); continue; }
      pads += 1;
      const fields = [
        ['x', num(p.at[0]), num(q.at[0])],
        ['y', num(p.at[1]), num(q.at[1])],
        ['width', num(p.width), num(q.width)],
        ['height', num(p.height), num(q.height)]
      ];
      for (const [field, cv, bv] of fields) {
        const d = Math.abs(cv - bv);
        if (!(d <= tolerance)) diffs.push({ ref, num: n, field, cached: cv, built: bv, delta: r3(d), ...own(ref) });
      }
      // 官方 --geometry 对库器件不输出钻孔（焊盘都写成 layer 1）；缓存里的钻孔是从构建出的工程写回的（holes.js），
      // 所以只有构建出的 geometry 也带钻孔时才比较层和孔径
      const builtKnowsHole = q.hole !== undefined || num(q.layer) === 12;
      if (builtKnowsHole || (p.hole === undefined && num(p.layer || 1) !== 12)) {
        if (num(p.layer || 1) !== num(q.layer || 1)) diffs.push({ ref, num: n, field: 'layer', cached: p.layer, built: q.layer, delta: null, ...own(ref) });
        const hc = holeSize(p.hole); const hb = holeSize(q.hole);
        if (Math.abs(hc - hb) > tolerance) diffs.push({ ref, num: n, field: 'hole', cached: hc, built: hb, delta: r3(Math.abs(hc - hb)), ...own(ref) });
      }
    }
    for (const n of bp.keys()) if (!cp.has(n)) extra.push({ ref, num: n, what: '缓存的 geometry.json 里没有这个焊盘', ...own(ref) });
  }
  for (const ref of b.keys()) if (!c.has(ref)) extra.push({ ref, what: '缓存的 geometry.json 里没有这个器件', ...own(ref) });
  const byBlock = {};
  for (const d of [...diffs, ...missing, ...extra]) {
    const k = d.block || '（不属于任何功能块）';
    byBlock[k] = (byBlock[k] || 0) + 1;
  }
  const ok = !diffs.length && !missing.length && !extra.length;
  return {
    ok, tolerance, footprints: c.size, pads, diffs, missing, extra, byBlock,
    summary: ok
      ? `几何缓存可靠：${c.size} 个器件、${pads} 个焊盘逐个比较，差异都不超过 ${tolerance} mil`
      : `几何缓存有 ${diffs.length + missing.length + extra.length} 处差异（> ${tolerance} mil 或缺项）：${Object.entries(byBlock).map(([k, n]) => `${k} ${n} 处`).join('，')}`
  };
}
