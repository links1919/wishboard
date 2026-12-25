// 多方案并行布线与确定性择优（任务 04e 第 3 节）：
//   - 用 worker_threads 并行跑 1～8 套写死在 src/route/params.js 中的参数方案；
//   - 并行数按处理器数与可用内存自动决定（也可由 opts.concurrency 指定），但绝不影响最终结果；
//   - 选择规则：从第 1 个（默认参数）开始按固定顺序比较，仅当后一个相对当前最优是“更好”（better）时才替换；
//     “持平”（same）和“需要判断”（mixed）都不替换；
//   - 与最终选中版互为“需要判断”的方案（去重相同 routesHash）按固定顺序最多留 2 个作为备选版。
import os from 'node:os';
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { InputError } from '../lint/load.js';
import { ROUTE_VARIANTS } from './params.js';
import { routeDesign } from './router.js';
import { measureRouting, compactRoutingMetrics } from '../metrics/routing.js';
import { compareRouting } from '../metrics/compare.js';
import { innerPlaneText } from '../metrics/planes.js';
import { routesHash } from './provenance.js';

const WORKER_URL = new URL('./variant-worker.js', import.meta.url);

export const MAX_VARIANTS = ROUTE_VARIANTS.length;

/** 校验方案数量（1..MAX_VARIANTS），返回整数。 */
export function normalizeVariantCount(n, fallback = 1) {
  if (n === undefined || n === null) return fallback;
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > MAX_VARIANTS) {
    throw new InputError(`--variants 要是 1～${MAX_VARIANTS} 之间的整数，收到 ${n}`);
  }
  return v;
}

/** 根据处理器数与可用内存决定并行度（不影响结果）。 */
export function autoConcurrency(taskCount, requested = null) {
  if (taskCount <= 1) return 1;
  if (requested !== undefined && requested !== null) {
    const req = Number(requested);
    if (!Number.isInteger(req) || req < 1) {
      throw new InputError(`concurrency 要是 ≥ 1 的整数，收到 ${requested}`);
    }
    return Math.max(1, Math.min(taskCount, req));
  }
  const cpus = Math.max(1, (os.cpus() || []).length);
  const cpuCap = cpus <= 2 ? cpus : Math.max(1, cpus - 2);
  const freeMB = Math.floor(os.freemem() / (1024 * 1024));
  // 每个布线 worker 预留 ~300 MB 内存余量（至少跑 1 个）
  const memCap = Math.max(1, Math.floor(freeMB / 300));
  return Math.max(1, Math.min(taskCount, cpuCap, memCap));
}

function mergeParams(baseParams, variantParams) {
  const out = { ...(baseParams || {}), ...(variantParams || {}) };
  if ((baseParams && baseParams.cost) || (variantParams && variantParams.cost)) {
    out.cost = { ...((baseParams && baseParams.cost) || {}), ...((variantParams && variantParams.cost) || {}) };
  }
  if ((baseParams && baseParams.via) || (variantParams && variantParams.via)) {
    out.via = { ...((baseParams && baseParams.via) || {}), ...((variantParams && variantParams.via) || {}) };
  }
  return out;
}

/** 构造可跨 worker_threads 结构化克隆的 routeOpts（剔除不可克隆的函数回调）。 */
function cloneableRouteOpts(opts) {
  const {
    variants,
    concurrency,
    tryOption,
    onProgress,
    ...rest
  } = opts || {};
  return rest;
}

function summarizeMetricsOneLine(m) {
  const p1 = (m.planes || []).find((p) => p.layer === 1) || {};
  const p2 = (m.planes || []).find((p) => p.layer === 2) || {};
  const sz = (m.bends.smallSteps || 0) + (m.bends.zigzags || 0);
  const l1Live = p1.liveShare != null ? `${(p1.liveShare * 100).toFixed(1)}%` : '—';
  const l2Max = p2.maxShare != null ? `${(p2.maxShare * 100).toFixed(1)}%` : '—';
  return `非地过孔 ${m.vias.nonGnd}、短跳线 ${m.shortJumpers.count}、线长 ${Math.round(m.length.nonGnd_mil)} mil、弯 ${m.bends.total}（台阶+锯齿 ${sz}）、斜线超出总长 ${m.diagonals.excess_mil} mil、顶层接地 ${l1Live}(死铜${p1.deadCount ?? 0})、底层最大 ${l2Max}(死铜${p2.deadCount ?? 0})${innerPlaneText(m)}`;
}

/**
 * 确定性择优 + 挑出最多 2 个备选版。
 * items 必须已按方案清单顺序 0..N-1 排列。
 */
export function selectBestVariant(items, { concurrency, wall_ms }) {
  // 1. 从第 1 个开始按固定顺序比较，仅当 better 才替换
  let bestIdx = 0;
  for (let i = 1; i < items.length; i += 1) {
    const cmp = compareRouting(items[bestIdx].metrics, items[i].metrics);
    if (cmp.verdict === 'better') bestIdx = i;
  }
  const base = items[0];
  const winner = items[bestIdx];

  // 2. 与第 1 个方案比较、与最终选中版比较
  const vsDefaultList = items.map((it, i) => (i === 0 ? null : compareRouting(base.metrics, it.metrics)));
  const vsWinnerList = items.map((it, i) => (i === bestIdx ? null : compareRouting(winner.metrics, it.metrics)));

  // 3. 在与最终版互为“需要判断”（mixed）且布线指纹不同的方案里，按“非地过孔 + 短跳线”从少到多取前 2 个（数量相同按清单顺序）
  const mixedCandidates = [];
  const seenHashes = new Set([winner.routesHash]);
  for (let i = 0; i < items.length; i += 1) {
    if (i === bestIdx) continue;
    const cmp = vsWinnerList[i];
    if (!cmp || cmp.verdict !== 'mixed') continue;
    if (seenHashes.has(items[i].routesHash)) continue;
    seenHashes.add(items[i].routesHash);
    mixedCandidates.push(i);
  }
  const altScore = (idx) => {
    const m = items[idx].metrics;
    return (m && m.vias ? m.vias.nonGnd : Infinity) + (m && m.shortJumpers ? m.shortJumpers.count : 0);
  };
  mixedCandidates.sort((a, b) => altScore(a) - altScore(b) || a - b);
  const alternatives = mixedCandidates.slice(0, 2).map((i) => ({
    index: i,
    id: items[i].variant.id,
    name: items[i].variant.name,
    rationale: items[i].variant.rationale,
    params: items[i].variant.params,
    routesHash: items[i].routesHash,
    design: items[i].result.design,
    report: items[i].result.report,
    metrics: items[i].metrics,
    vsWinner: vsWinnerList[i],
    vsDefault: vsDefaultList[i],
    summary: summarizeMetricsOneLine(items[i].metrics)
  }));
  const altIndices = new Set(alternatives.map((a) => a.index));

  const variantsReport = {
    count: items.length,
    concurrency,
    wall_ms,
    winnerIndex: bestIdx,
    winnerId: winner.variant.id,
    winnerName: winner.variant.name,
    alternatives: alternatives.map((a) => ({
      index: a.index,
      id: a.id,
      name: a.name,
      routesHash: a.routesHash,
      vsWinner: {
        verdict: a.vsWinner.verdict,
        verdict_cn: a.vsWinner.verdict_cn,
        decidedByTier: a.vsWinner.decidedByTier,
        decidedByName: a.vsWinner.decidedByName
      },
      summary: a.summary
    })),
    items: items.map((it, i) => ({
      index: i,
      id: it.variant.id,
      name: it.variant.name,
      rationale: it.variant.rationale,
      params: it.variant.params,
      ok: it.result.ok,
      selected: i === bestIdx,
      alternative: altIndices.has(i),
      routesHash: it.routesHash,
      elapsed_ms: it.elapsed_ms,
      vsDefault: i === 0
        ? { verdict: 'base', verdict_cn: '基准' }
        : {
          verdict: vsDefaultList[i].verdict,
          verdict_cn: vsDefaultList[i].verdict_cn,
          decidedByTier: vsDefaultList[i].decidedByTier,
          decidedByName: vsDefaultList[i].decidedByName
        },
      vsWinner: i === bestIdx
        ? { verdict: 'winner', verdict_cn: '选中' }
        : {
          verdict: vsWinnerList[i].verdict,
          verdict_cn: vsWinnerList[i].verdict_cn,
          decidedByTier: vsWinnerList[i].decidedByTier,
          decidedByName: vsWinnerList[i].decidedByName
        },
      metrics: compactRoutingMetrics(it.metrics)
    }))
  };

  // 把多方案报告挂到获胜方案的 report 上，不改变 winner.design 的逐字节内容
  const outReport = {
    ...winner.result.report,
    elapsed_ms: wall_ms,
    variants: variantsReport
  };
  return {
    ...winner.result,
    report: outReport,
    metrics: winner.metrics,
    routesHash: winner.routesHash,
    alternatives,
    allVariants: items
  };
}

/** 异步并行多方案布线（worker_threads）。variants=1 时直接本线程调用 routeDesign，零开销且逐字节保持原行为。 */
export async function routeVariants(design, geometry, opts = {}) {
  const count = normalizeVariantCount(opts.variants, 1);
  if (count <= 1) {
    const r = routeDesign(design, geometry, opts);
    return { ...r, alternatives: [] };
  }
  const chosen = ROUTE_VARIANTS.slice(0, count);
  const concurrency = autoConcurrency(chosen.length, opts.concurrency);
  const baseOpts = cloneableRouteOpts(opts);
  const t0 = Date.now();
  const items = new Array(chosen.length);

  let next = 0;
  async function runWorker() {
    while (true) {
      const idx = next;
      next += 1;
      if (idx >= chosen.length) break;
      const variant = chosen[idx];
      const msg = await new Promise((resolve, reject) => {
        const w = new Worker(WORKER_URL, {
          workerData: { index: idx, variant, design, geometry, routeOpts: baseOpts }
        });
        let settled = false;
        w.on('message', (m) => {
          settled = true;
          if (!m.ok) reject(new Error(m.error || 'variant worker failed'));
          else resolve(m);
        });
        w.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
        w.on('exit', (code) => {
          if (!settled && code !== 0) reject(new Error(`variant worker #${idx} exited with code ${code}`));
        });
      });
      items[idx] = msg;
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  const wall_ms = Date.now() - t0;
  const picked = selectBestVariant(items, { concurrency, wall_ms });

  // 若获胜方案仍未布通且调用方提供了 tryOption（如流水线失败试选项），按获胜方案参数在主线程跑一次含 tryOption 的诊断
  if (!picked.ok && typeof opts.tryOption === 'function') {
    const winVariant = chosen[picked.report.variants.winnerIndex];
    const retry = routeDesign(design, geometry, {
      ...opts,
      variantIndex: picked.report.variants.winnerIndex,
      params: mergeParams(opts.params, winVariant.params)
    });
    return {
      ...retry,
      report: { ...retry.report, elapsed_ms: wall_ms, variants: picked.report.variants },
      alternatives: picked.alternatives
    };
  }
  return picked;
}

/**
 * 同步并行多方案布线（供同步接口如 exam/run、exam/score 使用）。
 * 当 variants > 1 时同样使用 worker_threads 并行，借助 SharedArrayBuffer + Atomics.wait 同步汇合。
 */
export function routeVariantsSync(design, geometry, opts = {}) {
  const count = normalizeVariantCount(opts.variants, 1);
  if (count <= 1) {
    const r = routeDesign(design, geometry, opts);
    return { ...r, alternatives: [] };
  }
  const chosen = ROUTE_VARIANTS.slice(0, count);
  const concurrency = autoConcurrency(chosen.length, opts.concurrency);
  const baseOpts = cloneableRouteOpts(opts);
  const t0 = Date.now();
  const items = new Array(chosen.length);

  // 分批并行（每批最多 concurrency 个 worker），完全同步返回且零共享状态
  for (let start = 0; start < chosen.length; start += concurrency) {
    const batch = chosen.slice(start, start + concurrency);
    const signal = new SharedArrayBuffer(4);
    const view = new Int32Array(signal);
    const ports = [];
    const workers = [];
    for (let k = 0; k < batch.length; k += 1) {
      const idx = start + k;
      const ch = new MessageChannel();
      ports.push({ idx, port: ch.port1 });
      const w = new Worker(WORKER_URL, {
        workerData: { index: idx, variant: batch[k], design, geometry, routeOpts: baseOpts, port: ch.port2, signal },
        transferList: [ch.port2]
      });
      workers.push(w);
    }
    while (Atomics.load(view, 0) < batch.length) {
      const cur = Atomics.load(view, 0);
      if (cur >= batch.length) break;
      Atomics.wait(view, 0, cur, 200);
    }
    let firstErr = null;
    for (const { idx, port } of ports) {
      const env = receiveMessageOnPort(port);
      port.close();
      const msg = env && env.message;
      if (!msg || !msg.ok) {
        if (!firstErr) firstErr = new Error((msg && msg.error) || `variant worker #${idx} returned no message`);
      } else {
        items[idx] = msg;
      }
    }
    for (const w of workers) w.terminate();
    if (firstErr) throw firstErr;
  }

  const wall_ms = Date.now() - t0;
  const picked = selectBestVariant(items, { concurrency, wall_ms });
  if (!picked.ok && typeof opts.tryOption === 'function') {
    const winVariant = chosen[picked.report.variants.winnerIndex];
    const retry = routeDesign(design, geometry, {
      ...opts,
      variantIndex: picked.report.variants.winnerIndex,
      params: mergeParams(opts.params, winVariant.params)
    });
    return {
      ...retry,
      report: { ...retry.report, elapsed_ms: wall_ms, variants: picked.report.variants },
      alternatives: picked.alternatives
    };
  }
  return picked;
}

/** 格式化多方案对比表（追加在 wish route 报告末尾）。 */
export function formatVariantsSummary(variantsReport) {
  if (!variantsReport || variantsReport.count <= 1) return '';
  const L = [];
  L.push(`多方案布线：共 ${variantsReport.count} 个方案（并行度 ${variantsReport.concurrency}，总耗时 ${(variantsReport.wall_ms / 1000).toFixed(1)} s），选中 #${variantsReport.winnerIndex + 1} ${variantsReport.winnerId}（${variantsReport.winnerName}）`);
  L.push('  方案 | 布通/DRC | 非地过孔 | 短跳线 | 非地线长 | 弯(台阶+锯齿) | 斜线超出总长(mil) | 顶层接地%(死铜) | 底层最大%(死铜) | 相对默认 | 结果');
  for (const it of variantsReport.items) {
    const m = it.metrics;
    const p1 = (m.planes || []).find((p) => p.layer === 1) || {};
    const p2 = (m.planes || []).find((p) => p.layer === 2) || {};
    const l1 = p1.liveShare != null ? `${(p1.liveShare * 100).toFixed(1)}%(${p1.deadCount ?? 0})` : '—';
    const l2 = p2.maxShare != null ? `${(p2.maxShare * 100).toFixed(1)}%(${p2.deadCount ?? 0})` : '—';
    const sz = (m.bends.smallSteps || 0) + (m.bends.zigzags || 0);
    const vsBase = it.index === 0 ? '基准' : `${it.vsDefault.verdict_cn}${it.vsDefault.decidedByName ? `(${it.vsDefault.decidedByName})` : ''}`;
    const tag = it.selected ? '★选中' : it.alternative ? '备选' : (it.vsWinner ? it.vsWinner.verdict_cn : '');
    const routed = `${m.connectivity.routed}/${m.connectivity.total}/${m.drc.errors}`;
    L.push(`  #${it.index + 1} ${it.id} | ${routed} | ${m.vias.nonGnd} | ${m.shortJumpers.count} | ${Math.round(m.length.nonGnd_mil)} | ${m.bends.total}(${sz}) | ${m.diagonals.excess_mil} | ${l1} | ${l2} | ${vsBase} | ${tag}${innerPlaneText(m)}`);
  }
  if (variantsReport.alternatives && variantsReport.alternatives.length) {
    L.push(`  备选版（与选中版互为“需要判断”，供 review pick 挑选）：${variantsReport.alternatives.map((a) => `#${a.index + 1} ${a.id}（${a.summary}）`).join('；')}`);
  }
  return L.join('\n');
}
