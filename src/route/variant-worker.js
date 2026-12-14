// 多方案布线工作线程（任务 04e 第 3 节）：在独立 worker_threads 中运行单套参数的 routeDesign + measureRouting。
// 每次运行不共享任何可变状态，保证并行数不影响最终结果。
import { parentPort, workerData } from 'node:worker_threads';
import { routeDesign } from './router.js';
import { measureRouting, compactRoutingMetrics } from '../metrics/routing.js';
import { routesHash } from './provenance.js';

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

function sendResult(payload) {
  if (workerData.port) {
    workerData.port.postMessage(payload);
    if (workerData.signal) {
      const view = new Int32Array(workerData.signal);
      Atomics.add(view, 0, 1);
      Atomics.notify(view, 0);
    }
    workerData.port.close();
  } else if (parentPort) {
    parentPort.postMessage(payload);
  }
}

try {
  const { index, variant, design, geometry, routeOpts } = workerData;
  const params = mergeParams(routeOpts.params, variant.params);
  const t0 = Date.now();
  const r = routeDesign(design, geometry, { ...routeOpts, params, variantIndex: index });
  const elapsed_ms = Date.now() - t0;
  const metrics = compactRoutingMetrics(measureRouting(r.design, geometry, { includeCongestion: false }));
  const hash = routesHash(r.design);
  sendResult({
    ok: true,
    index,
    variant,
    result: {
      ok: r.ok,
      design: r.design,
      autoTracks: r.autoTracks,
      autoVias: r.autoVias,
      autoTeardrops: r.autoTeardrops,
      meta: r.meta,
      report: r.report
    },
    metrics,
    routesHash: hash,
    elapsed_ms
  });
} catch (err) {
  sendResult({
    ok: false,
    index: workerData.index,
    error: err && err.stack ? err.stack : String(err)
  });
}
