#!/usr/bin/env node
// 规模压力测试 S1、S2（任务 04b）：把基线板拼成更大的板，看 wish route 的布通率、耗时、内存随规模怎么增长。
//   S1：基线 2 × 2 拼板（约 124 个器件）；S2：3 × 3 拼板（约 279 个器件）。
//   拼法：基线 runs/2026-12-06_opus-5.5_555/design/（31 个器件、24 个网络）复制 N 份，相邻两份之间留 5 mm；
//         第 1 份保持原名，其余各份的位号、网络名加后缀 _2、_3 …（GND 共用一个网络，其余网络各自独立）；
//         删掉全部走线和过孔、补两面 GND 铺铜声明、trace-width 生成线宽（同 B3 的准备），然后 wish route 默认参数从头布线，不调参。
//   限制（要在报告里说清）：这个测试只放大了“尺寸”（器件数、网络数、网格数），没有放大“密度”——每一份的局部拥挤程度和基线一样，
//         布通率高不代表在更拥挤的大板上也能布通；拆线重布的相互牵连、A* 展开数触顶等问题在更密的板上才会出现。
//   wish route 本来拒绝 100 × 100 mm 以上的板（设计上的限制）；S1 是 101 × 61 mm、S2 是 154 × 94 mm，所以这里用 allowLargeBoard 取消上限（只在本脚本里）。
//   每个规模在单独的子进程里跑：单次布线超过 --timeout-min（默认 15 分钟）就杀掉子进程，报告到当时为止布完了几个网络。
// 用法：node tools/bench-scale.js [S1,S2] [--timeout-min 15] [--json] [--md <文件>]      （npm run bench:scale）
// 不在 npm test 里（太慢）。不修改基线目录里的任何文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { routeDesign } from '../src/route/router.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { runLint } from '../src/lint/index.js';
import { loadRules, DEFAULT_RULES } from '../src/lint/load.js';
import { planNetWidths, applyPlan } from '../src/metrics/trace-width.js';
import { routesHash } from './routes-hash.js';

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), '..');
const BASELINE = path.join(ROOT, 'runs', '2026-12-06_opus-5.5_555', 'design');
const GAP_MIL = 5 / 0.0254; // 5 mm
export const SCALES = { S1: { nx: 2, ny: 2 }, S2: { nx: 3, ny: 3 } };
const clone = (v) => JSON.parse(JSON.stringify(v));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 拼板：基线 nx × ny 份。返回 { design, geometry, tiles }。 */
export function tileDesign(base, geometry, nx, ny, gap = GAP_MIL) {
  const W = base.board.width; const H = base.board.height;
  const ground = new Set(Object.entries(base.powers || {}).filter(([, v]) => v === 'down').map(([k]) => k));
  if (!ground.size) ground.add('GND');
  const out = { name: `${base.name || 'baseline'}-${nx}x${ny}`, meta: { ...clone(base.meta || {}) }, powers: {}, parts: [], board: { width: r3(nx * W + (nx - 1) * gap), height: r3(ny * H + (ny - 1) * gap), layers: 2 }, pcb: { mode: 'routed', rules: clone(base.pcb.rules || {}), place: {}, tracks: [], vias: [] } };
  const fps = [];
  let k = 0;
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      k += 1;
      const sfx = k === 1 ? '' : `_${k}`;
      const dx = i * (W + gap); const dy = j * (H + gap);
      const netName = (n) => (n === undefined || n === null || ground.has(n) || /^NC$/i.test(String(n)) ? n : `${n}${sfx}`);
      for (const [net, kind] of Object.entries(base.powers || {})) out.powers[netName(net)] = kind;
      for (const p of base.parts) {
        const q = clone(p);
        q.id = `${p.id}${sfx}`;
        q.pins = Object.fromEntries(Object.entries(p.pins || {}).map(([n, net]) => [n, netName(net)]));
        out.parts.push(q);
        const pl = base.pcb.place[p.id];
        if (Array.isArray(pl)) out.pcb.place[q.id] = [r3(pl[0] + dx), r3(pl[1] + dy), pl[2] || 0];
      }
      for (const f of geometry.footprints) {
        const g = clone(f);
        g.ref = `${f.ref}${sfx}`;
        for (const pd of g.pads || []) if (pd.net !== undefined && pd.net !== null) pd.net = netName(pd.net);
        fps.push(g);
      }
    }
  }
  return { design: out, geometry: { ...clone(geometry), footprints: fps, parts: undefined }, tiles: k };
}

/** 同 B3 的准备：补两面 GND 铺铜声明、trace-width 生成线宽。 */
function prep(design) {
  const d = clone(design);
  const W = d.board.width; const H = d.board.height;
  const gnd = Object.entries(d.powers || {}).filter(([, v]) => v === 'down').map(([k]) => k);
  d.meta = d.meta || {};
  d.meta.layout = { ...(d.meta.layout || {}), pours: gnd.map((net) => ({ net, layers: [1, 2], outline: [0, 0, W, H], note: '规模压力测试：两面地铜声明' })) };
  const plan = planNetWidths(d);
  if (!plan.ok) throw new Error(`trace-width 失败：${plan.error}`);
  return applyPlan(d, plan);
}

// ---------------------------------------------------------------- 子进程：跑一个规模
function child(argv) {
  const get = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const id = get('--one');
  const progressFile = get('--progress');
  const resultFile = get('--result');
  const spec = SCALES[id];
  if (!spec) throw new Error(`没有规模 ${id}`);
  const base = readJson(path.join(BASELINE, 'design.json'));
  const geometry = readJson(path.join(BASELINE, 'geometry-v2.json'));
  const tiled = tileDesign(base, geometry, spec.nx, spec.ny);
  const design = prep(tiled.design);
  const info = { id, tiles: tiled.tiles, parts: design.parts.length, boardMm: [r1(design.board.width * 0.0254), r1(design.board.height * 0.0254)] };
  let peak = 0;
  let lastT = 0; let lastExpanded = 0;
  const t0 = Date.now();
  const r = routeDesign(design, tiled.geometry, {
    stripTracks: true, stitch: true, context: 'standalone', allowLargeBoard: true,
    onProgress: (e) => {
      const rss = process.memoryUsage().rss;
      if (rss > peak) peak = rss;
      lastT = Date.now() - t0; lastExpanded = e.expanded;
      fs.appendFileSync(progressFile, `${JSON.stringify({ ...e, t_ms: Date.now() - t0, rssMB: Math.round(rss / 1048576) })}\n`);
    }
  });
  const routeMs = Date.now() - t0;
  const st = r.report.stats;
  const phase1 = {
    ...info, status: 'routed', route_ms: routeMs, router_elapsed_ms: r.report.elapsed_ms,
    nets: { total: st.nets_total, already: st.nets_already, routed: st.nets_routed, failed: st.nets_failed },
    need: st.nets_total - st.nets_already, route_vias: st.route_vias, fanout_vias: st.fanout_vias, stitch_vias: st.stitch_vias,
    routes_hash: routesHash(r.design), length_mil: st.length_mil, ripup_rounds: r.report.ripups.length, ripups_ok: r.report.ripups.filter((x) => x.ok).length,
    net_loop_ms: lastT, expanded_total: lastExpanded, post_ms: routeMs - lastT, expansion_limit_hits: st.expansion_limit_hits, optimization_rounds: (r.report.optimization.rounds || []).length,
    failures: r.report.failures.map((f) => ({ net: f.net, why: (f.blockages || []).map((b) => b.text).slice(0, 2) })),
    peak_rss_mb: Math.round(Math.max(peak, process.resourceUsage().maxRSS * 1024) / 1048576)
  };
  fs.writeFileSync(resultFile, JSON.stringify(phase1));
  // 第二阶段：drc-lite、连通性、routing 类 lint（可能很慢，父进程单独计时）
  const t1 = Date.now();
  const drc = runDrcLite(r.design, tiled.geometry);
  const conn = connectivity(r.design, tiled.geometry);
  const drcMs = Date.now() - t1;
  const t2 = Date.now();
  const rulesDoc = loadRules(DEFAULT_RULES);
  const routingRules = { ...rulesDoc, rules: rulesDoc.rules.filter((x) => x.category === 'routing') };
  const lint = runLint({ design: r.design, geometry: tiled.geometry, rulesDoc: routingRules });
  const lintMs = Date.now() - t2;
  const phase2 = {
    ...phase1, status: 'done', drc_errors: drc.errors.length, drc_ms: drcMs, unconnected: conn.unconnected.length,
    lint_routing: { ...lint.summary.counts, rules: routingRules.rules.length, ms: lintMs, notPass: lint.results.filter((x) => x.status === 'fail' || x.status === 'unknown').map((x) => `${x.id}:${x.status}`) },
    peak_rss_mb: Math.round(Math.max(peak, process.resourceUsage().maxRSS * 1024) / 1048576)
  };
  fs.writeFileSync(resultFile, JSON.stringify(phase2));
}

// ---------------------------------------------------------------- 父进程：起子进程、计时、超时
function runOne(id, timeoutMin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wish-scale-${id}-`));
  const progressFile = path.join(dir, 'progress.jsonl');
  const resultFile = path.join(dir, 'result.json');
  fs.writeFileSync(progressFile, '');
  return new Promise((resolve) => {
    const t0 = Date.now();
    const proc = spawn(process.execPath, [HERE, '--one', id, '--progress', progressFile, '--result', resultFile], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
    const lastProgress = () => {
      const lines = fs.readFileSync(progressFile, 'utf8').split('\n').filter(Boolean);
      const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
      const rss = lines.reduce((m, l) => Math.max(m, JSON.parse(l).rssMB || 0), 0);
      return { last, rss, count: lines.length };
    };
    let killed = false;
    const timer = setInterval(() => {
      const res = read(resultFile);
      const limit = res ? 2 * timeoutMin : timeoutMin; // 布线阶段 timeoutMin 分钟；布完后 drc/lint 再给同样的时间
      if ((Date.now() - t0) / 60000 > limit && !killed) { killed = true; proc.kill(); }
    }, 2000);
    proc.on('exit', (code) => {
      clearInterval(timer);
      const res = read(resultFile);
      const pr = lastProgress();
      let out;
      if (res && res.status === 'done') out = res;
      else if (res) out = { ...res, status: killed ? 'lint-timeout' : 'lint-failed', note: killed ? `布线完成，drc-lite / lint 超过 ${timeoutMin} 分钟被终止` : stderr.slice(0, 500) };
      else if (killed) {
        const sp = SCALES[id];
        out = { id, status: 'timeout', note: `布线超过 ${timeoutMin} 分钟被终止`, tiles: sp.nx * sp.ny, nets_done: pr.last ? pr.last.done : 0, nets_total_in_pass: pr.last ? pr.last.total : null, last_net: pr.last ? pr.last.net : null, pass: pr.last ? pr.last.pass : null, ripRounds: pr.last ? pr.last.ripRounds : null, elapsed_ms: Date.now() - t0, peak_rss_mb: pr.rss };
      } else out = { id, status: 'error', note: `子进程退出码 ${code}：${stderr.slice(0, 800)}` };
      out.wall_ms = Date.now() - t0;
      out.progress_events = pr.count;
      fs.rmSync(dir, { recursive: true, force: true });
      resolve(out);
    });
  });
}

export function formatScale(list) {
  const L = [];
  L.push('| 规模 | 器件 | 板子 mm | 布通 / 需要布 | 布线耗时 | 内存峰值 | 非 GND 换层过孔 | GND 过孔（扇出 + 缝合） | drc-lite | routing 类 lint（不通过 / 无法判断） | 拆线重布轮数 | A* 展开数触顶 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const b of list) {
    if (b.status === 'timeout') { L.push(`| ${b.id} | ${b.tiles * 31} | — | 超时：布完 ${b.nets_done} / ${b.nets_total_in_pass ?? '?'} 个网络（第 ${b.pass !== null ? b.pass + 1 : '?'} 遍，停在 ${b.last_net ?? '—'}） | > ${(b.elapsed_ms / 60000).toFixed(1)} min | ${b.peak_rss_mb} MB | — | — | — | — | ${b.ripRounds ?? '—'} | — |`); continue; }
    if (b.status === 'error') { L.push(`| ${b.id} | — | — | 出错：${String(b.note).replace(/\n/g, ' ')} | | | | | | | | |`); continue; }
    const lint = b.lint_routing ? `${b.lint_routing.fail} / ${b.lint_routing.unknown}（共 ${b.lint_routing.rules} 条）` : '—';
    L.push(`| ${b.id} | ${b.parts} | ${b.boardMm.join(' × ')} | ${b.nets.routed} / ${b.need}${b.nets.failed ? `（失败 ${b.nets.failed}）` : ''} | ${(b.route_ms / 1000).toFixed(1)} s | ${b.peak_rss_mb} MB | ${b.route_vias} | ${b.fanout_vias} + ${b.stitch_vias} | ${b.drc_errors ?? '—'} | ${lint} | ${b.ripup_rounds}（成功 ${b.ripups_ok}） | ${b.expansion_limit_hits} |`);
  }
  for (const b of list) {
    if (b.note && b.status !== 'timeout') L.push('', `${b.id}：${b.note}`);
    if (b.net_loop_ms !== undefined) L.push('', `${b.id} 耗时分段：逐网络布线（含拆线重布）${(b.net_loop_ms / 1000).toFixed(1)} s，布完后的优化轮 / GND 扇出 / 缝合 / 输出前复核 / 报告 ${(b.post_ms / 1000).toFixed(1)} s；A* 展开状态总数 ${b.expanded_total}；routes_hash ${b.routes_hash}；drc-lite ${b.drc_ms ?? '—'} ms，routing 类 lint ${b.lint_routing ? b.lint_routing.ms : '—'} ms`);
    if (b.failures && b.failures.length) L.push('', `${b.id} 没布通：${b.failures.map((f) => `${f.net}（${f.why.join('；')}）`).join('、')}`);
    if (b.lint_routing && b.lint_routing.notPass.length) L.push('', `${b.id} routing 类 lint 不通过/无法判断：${b.lint_routing.notPass.join('、')}`);
  }
  return L.join('\n');
}

async function main(argv) {
  const named = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--timeout-min' && argv[i - 1] !== '--md');
  const ids = (named || 'S1,S2').split(',').map((s) => s.trim().toUpperCase());
  const ti = argv.indexOf('--timeout-min');
  const timeoutMin = ti >= 0 ? Number(argv[ti + 1]) : 15;
  if (!(timeoutMin > 0)) throw new Error('--timeout-min 要大于 0');
  const list = [];
  for (const id of ids) {
    if (!SCALES[id]) throw new Error(`没有规模 ${id}（可选 ${Object.keys(SCALES).join('、')}）`);
    process.stderr.write(`${id}：开始（${SCALES[id].nx} × ${SCALES[id].ny} 拼板，超时 ${timeoutMin} 分钟）…\n`);
    const b = await runOne(id, timeoutMin);
    process.stderr.write(`${id}：${b.status}，${(b.wall_ms / 1000).toFixed(0)} s\n`);
    list.push(b);
  }
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
  else process.stdout.write(`${formatScale(list)}\n`);
  const mi = argv.indexOf('--md');
  if (mi >= 0 && argv[mi + 1]) fs.writeFileSync(argv[mi + 1], `${formatScale(list)}\n`, 'utf8');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === HERE;
if (isMain) {
  if (process.argv.includes('--one')) { try { child(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.stack || e.message}\n`); process.exit(2); } }
  else main(process.argv.slice(2)).catch((e) => { process.stderr.write(`错误：${e.stack || e.message}\n`); process.exit(2); });
}
