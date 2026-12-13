// 走线与过孔来源记录（任务 04d1 第 4 节：保护手动走线）。
// 三种来源：
//   - tool：wish route 自动生成（重新运行 wish route 时可以替换）
//   - model：模型通过 wish route edit（draw）亲自画的线
//   - author：作者在客户端画的线、功能块/板模板自带的线、指纹不匹配或旧文件无法核对的线
// 手动走线 = model 和 author，除非明确允许（--release / --strip-tracks / route edit 点名），自动布线绝不删除或挪动。
import { createHash } from 'node:crypto';
import * as G from '../geom/index.js';
import { trackId, viaId } from './ref.js';
export { routesHash } from '../../tools/routes-hash.js';

export const PROVENANCE_VERSION = 1;
export const SOURCES = new Set(['tool', 'model', 'author']);
export const isManualSource = (src) => src === 'model' || src === 'author';

const r3 = (v) => Math.round(Number(v) * 1000) / 1000;

/** 计算单条走线的几何+属性指纹（SHA-256 前 16 位）。 */
export function trackFingerprint(t) {
  const canon = {
    net: t.net ?? null,
    layer: Number(t.layer) === 2 ? 2 : 1,
    width: r3(t.width || 0),
    points: (t.points || []).map((p) => [r3(p[0]), r3(p[1])])
  };
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 16);
}

/** 计算单个过孔的几何+属性指纹（SHA-256 前 16 位）。 */
export function viaFingerprint(v) {
  const canon = {
    net: v.net ?? null,
    at: [r3(v.at[0]), r3(v.at[1])],
    diameter: r3(v.diameter || 0),
    drill: r3(v.drill || 0)
  };
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 16);
}

/** 为当前 design.pcb.tracks / vias 生成完整的 provenance 记录对象。 */
export function buildProvenance(tracks, vias, trackSources, viaSources) {
  return {
    version: PROVENANCE_VERSION,
    tracks: (tracks || []).map((t, i) => ({
      source: SOURCES.has(trackSources[i]) ? trackSources[i] : 'author',
      fp: trackFingerprint(t)
    })),
    vias: (vias || []).map((v, i) => ({
      source: SOURCES.has(viaSources[i]) ? viaSources[i] : 'author',
      fp: viaFingerprint(v)
    }))
  };
}

/** 把 provenance 写入 design.meta.wishboard.routing.provenance（不修改其他字段）。 */
export function writeProvenance(design, trackSources, viaSources) {
  design.meta = design.meta || {};
  design.meta.wishboard = design.meta.wishboard || {};
  design.meta.wishboard.routing = design.meta.wishboard.routing || {};
  const tracks = (design.pcb && design.pcb.tracks) || [];
  const vias = (design.pcb && design.pcb.vias) || [];
  design.meta.wishboard.routing.provenance = buildProvenance(tracks, vias, trackSources, viaSources);
  return design.meta.wishboard.routing.provenance;
}

/**
 * 读取并校验 design 里每条走线、每个过孔的来源。
 * - 有新格式 provenance：逐条核对指纹；先按同下标匹配，下标偏移时按指纹池匹配；
 *   哪一条对不上就只把那一条标为 author 并记告警，其余条目的来源不受影响（不因改一条锁死全部）。
 * - 旧文件没有 provenance 指纹：保守将无法核对的走线/过孔算作 author，绝不误删。
 * @param {object} design
 * @returns {{
 *   tracks: Array<'tool'|'model'|'author'>,
 *   vias: Array<'tool'|'model'|'author'>,
 *   warnings: string[],
 *   legacy: boolean,
 *   mismatches: Array<{ kind: 'track'|'via', id: string, index: number, net: string|null }>
 * }}
 */
export function resolveProvenance(design) {
  const tracks = (design && design.pcb && Array.isArray(design.pcb.tracks)) ? design.pcb.tracks : [];
  const vias = (design && design.pcb && Array.isArray(design.pcb.vias)) ? design.pcb.vias : [];
  const routing = design && design.meta && design.meta.wishboard && design.meta.wishboard.routing;
  const prov = routing && routing.provenance;
  const warnings = [];
  const mismatches = [];

  if (!prov || !Array.isArray(prov.tracks) || !Array.isArray(prov.vias)) {
    const hasLegacyAuto = !!(routing && routing.auto && (routing.auto.tracks || routing.auto.vias));
    if (hasLegacyAuto && (tracks.length || vias.length)) {
      warnings.push('旧文件缺少逐条走线指纹（仅含旧版 auto 范围记录），为防误删手动走线，现有走线与过孔均按 author 保护（可用 --release 或 --strip-tracks 显式放开）');
    }
    return {
      tracks: tracks.map(() => 'author'),
      vias: vias.map(() => 'author'),
      warnings,
      legacy: true,
      mismatches
    };
  }

  const matchList = (items, entries, fpFn, kind, idFn) => {
    const out = new Array(items.length).fill(null);
    const usedEntry = new Uint8Array(entries.length);
    const fps = items.map(fpFn);

    // 1. 优先同下标精确匹配
    for (let i = 0; i < items.length; i += 1) {
      const e = entries[i];
      if (e && e.fp === fps[i] && SOURCES.has(e.source)) {
        out[i] = e.source;
        usedEntry[i] = 1;
      }
    }

    // 2. 剩余条目按指纹池匹配（处理中间插入/删除导致的下标平移）
    const pool = new Map();
    for (let j = 0; j < entries.length; j += 1) {
      if (usedEntry[j]) continue;
      const e = entries[j];
      if (!e || !e.fp || !SOURCES.has(e.source)) continue;
      if (!pool.has(e.fp)) pool.set(e.fp, []);
      pool.get(e.fp).push(e.source);
    }
    for (let i = 0; i < items.length; i += 1) {
      if (out[i] !== null) continue;
      const bucket = pool.get(fps[i]);
      if (bucket && bucket.length) {
        out[i] = bucket.shift();
      } else {
        out[i] = 'author';
        const id = idFn(i);
        mismatches.push({ kind, id, index: i, net: items[i].net ?? null });
      }
    }
    return out;
  };

  const trackSources = matchList(tracks, prov.tracks, trackFingerprint, 'track', trackId);
  const viaSources = matchList(vias, prov.vias, viaFingerprint, 'via', viaId);

  if (mismatches.length) {
    const preview = mismatches.slice(0, 6).map((m) => `${m.id}${m.net ? `(${m.net})` : ''}`).join('、');
    warnings.push(`${mismatches.length} 条走线/过孔与来源指纹不匹配（${preview}${mismatches.length > 6 ? ' …' : ''}），已单独按 author 保护，其余条目来源不变`);
  }

  return { tracks: trackSources, vias: viaSources, warnings, legacy: false, mismatches };
}

// ---------------------------------------------------------------- readback 线段级来源核对

const SEG_TOL = 0.5; // mil：客户端读回后坐标舍入容差
const WIDTH_TOL = 0.5; // mil

/** 判断线段 a→b 是否被一组同网、同层、同线宽的旧线段覆盖（处理客户端重拼/切分）。 */
function segmentCoveredBy(a, b, oldSegs) {
  const len = G.dist(a, b);
  if (len < 1e-6) return { covered: true, sources: new Set() };
  const ux = (b[0] - a[0]) / len;
  const uy = (b[1] - a[1]) / len;

  // 收集共线且在容差范围内的旧线段投影区间 [t0, t1] ∈ [0, len]
  const intervals = [];
  for (const o of oldSegs) {
    // 方向共线检查：两点到直线 a→b 的垂直距离均 ≤ SEG_TOL
    const d1 = Math.abs((o.a[0] - a[0]) * uy - (o.a[1] - a[1]) * ux);
    const d2 = Math.abs((o.b[0] - a[0]) * uy - (o.b[1] - a[1]) * ux);
    if (d1 > SEG_TOL || d2 > SEG_TOL) continue;
    const p1 = (o.a[0] - a[0]) * ux + (o.a[1] - a[1]) * uy;
    const p2 = (o.b[0] - a[0]) * ux + (o.b[1] - a[1]) * uy;
    const lo = Math.max(0, Math.min(p1, p2) - SEG_TOL);
    const hi = Math.min(len, Math.max(p1, p2) + SEG_TOL);
    if (hi > lo + 1e-6) intervals.push({ lo, hi, source: o.source });
  }
  if (!intervals.length) return { covered: false, sources: new Set() };
  intervals.sort((x, y) => x.lo - y.lo || y.hi - x.hi);

  let reach = 0;
  const sources = new Set();
  for (const iv of intervals) {
    if (iv.lo > reach + SEG_TOL) return { covered: false, sources };
    if (iv.hi > reach) {
      reach = iv.hi;
      sources.add(iv.source);
    }
    if (reach >= len - SEG_TOL) return { covered: true, sources };
  }
  return { covered: reach >= len - SEG_TOL, sources };
}

/**
 * readback 更新来源记录（任务 04d1 第 4.2.2 节）：
 * - 读回的线段与原来某条走线在网络、层、线宽、位置上都一致的，沿用原来的来源；
 * - 其余都算 author；
 * - 按线段比较（不按整条折线比较），过孔按位置/网络/尺寸比较。
 */
export function matchReadbackProvenance(oldDesign, newTracks, newVias) {
  const oldProv = resolveProvenance(oldDesign);
  const oldTracks = (oldDesign && oldDesign.pcb && oldDesign.pcb.tracks) || [];
  const oldVias = (oldDesign && oldDesign.pcb && oldDesign.pcb.vias) || [];

  // 旧走线拆成线段，按 net|layer 分桶
  const oldSegBuckets = new Map();
  oldTracks.forEach((t, ti) => {
    const src = oldProv.tracks[ti] || 'author';
    const pts = t.points || [];
    const layer = Number(t.layer) === 2 ? 2 : 1;
    const width = Number(t.width) || 0;
    const key = `${t.net || ''}|${layer}`;
    if (!oldSegBuckets.has(key)) oldSegBuckets.set(key, []);
    const bucket = oldSegBuckets.get(key);
    for (let i = 1; i < pts.length; i += 1) {
      if (G.dist(pts[i - 1], pts[i]) < 1e-6) continue;
      bucket.push({ a: pts[i - 1], b: pts[i], width, source: src });
    }
  });

  const trackSources = (newTracks || []).map((t) => {
    const pts = t.points || [];
    if (pts.length < 2) return 'author';
    const layer = Number(t.layer) === 2 ? 2 : 1;
    const width = Number(t.width) || 0;
    const bucket = (oldSegBuckets.get(`${t.net || ''}|${layer}`) || []).filter((o) => Math.abs(o.width - width) <= WIDTH_TOL);
    if (!bucket.length) return 'author';
    const allSources = new Set();
    for (let i = 1; i < pts.length; i += 1) {
      if (G.dist(pts[i - 1], pts[i]) < 1e-6) continue;
      const cov = segmentCoveredBy(pts[i - 1], pts[i], bucket);
      if (!cov.covered) return 'author';
      for (const s of cov.sources) allSources.add(s);
    }
    if (allSources.size === 1) return [...allSources][0];
    // 如果一条读回折线拼接了 tool 和 author/model，保守归为 author（或含 author 优先 author，其次 model）
    if (allSources.has('author')) return 'author';
    if (allSources.has('model')) return 'model';
    return 'tool';
  });

  const viaSources = (newVias || []).map((v) => {
    for (let i = 0; i < oldVias.length; i += 1) {
      const ov = oldVias[i];
      if ((ov.net || null) !== (v.net || null)) continue;
      if (G.dist(ov.at, v.at) > SEG_TOL) continue;
      if (Math.abs((Number(ov.diameter) || 0) - (Number(v.diameter) || 0)) > WIDTH_TOL) continue;
      if (Math.abs((Number(ov.drill) || 0) - (Number(v.drill) || 0)) > WIDTH_TOL) continue;
      return oldProv.vias[i] || 'author';
    }
    return 'author';
  });

  return { trackSources, viaSources };
}
