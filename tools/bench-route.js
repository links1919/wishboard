#!/usr/bin/env node
// 布线基准（任务 03c～03g）：B1、B2、B3、T1。结果写进 docs/route-bench.md（文字分析人工写，数字由本脚本给出）。
//   B1：用例 01 的 L2 回放（golden/floorplan.json，55 × 40 mm，与 L1 模板的平面布局不同），第 7 步由 wish route 布 4 个块间网络；
//       对比 L1 板模板（54 × 37 mm，自 03g 起也由 wish route 布块间走线）。两边器件位置不同，lint 的差异同时来自布局和走线；
//   B2：L1 板模板的平面布局，去掉人工走线由 wish route 布块间走线（自 03g 起与 L1 一致）；
//   B3：基线 runs/2026-12-06_opus-5.5_555/design/ 复制到临时目录 → 删掉全部走线和过孔 → 补两面 GND 铺铜声明 →
//       trace-width 生成线宽 → 从头布全部网络（保留焊盘里的导热过孔；声明了地铜，布完补 GND 缝合过孔）；
//       对比基线（同样补铺铜和线宽声明后再 lint），两边器件位置完全相同。
//   T1：基线临时副本 → 补铺铜与线宽声明（同 B3）→ wish tidy 整理无源件摆放 → 删全部走线后 wish route 从头重布。
//   总线长两边按同一组网络算：不含地网络（工具不给 GND 走线，靠铺铜和扇出连通）；对比一栏的全部线长写在脚注里。
// 用法：node tools/bench-route.js [B1,B2,B3,T1] [--no-img] [--json] [--md]
//   默认四个都跑，预览图写到 docs/img/。B1～B3、T1 也在 npm test 里跑（test/route-pipeline.test.js，带阈值断言）。
// 不修改基线目录里的任何文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as G from '../src/geom/index.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard } from '../src/boards/index.js';
import { compose } from '../src/compose/index.js';
import { expand } from '../src/floorplan/expand.js';
import { checkFloorplan } from '../src/floorplan/check.js';
import { makeTrial } from '../src/pipeline/impl/trial.js';
import { routeDesign } from '../src/route/router.js';
import { autoRoutes } from '../src/pipeline/impl/route.js';
import { replayCase } from '../src/cases/replay.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { runLint } from '../src/lint/index.js';
import { buildContext } from '../src/lint/context.js';
import { inspectDiagonals, inspectShortJumpers, inspectRouteBends, inspectTeeJunctions, inspectDeadEnds } from '../src/lint/routing.js';
import { loadRules, DEFAULT_RULES } from '../src/lint/load.js';
import { planNetWidths, applyPlan } from '../src/metrics/trace-width.js';
import { tidyDesign, NEW_RULE_IDS } from '../src/tidy/index.js';
import { previewSvg } from './preview-svg.js';
import { routesHash } from './routes-hash.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOARD = '555-breathing-typec';
const GOLDEN = path.join(ROOT, 'cases', '01-555-breathing-typec', 'golden');
const SPEC = path.join(GOLDEN, 'spec.json');
const BASELINE = path.join(ROOT, 'runs', '2026-12-06_opus-5.5_555', 'design');
const NOW = new Date('2026-12-08T00:00:00Z');
const BEAUTY_RULE_IDS = new Set(['WL-RTE-016', 'WL-RTE-017', 'WL-RTE-018']);
const clone = (v) => JSON.parse(JSON.stringify(v));
const r1 = (v) => Math.round(v * 10) / 10;
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

/**
 * 一组走线里 ≤ 91° 的拐角数：折线内部的拐点，以及两条走线首尾相接（同网络同层，恰好两条臂）的点。
 * 拐点落在同网络焊盘铜里的不算（与 lint WL-RTE-010 的豁免一致）；pads 来自 buildContext。
 */
export function sharpCount(tracks, pads = []) {
  const inPad = (net, layer, e) => pads.some((p) => p.net === net && p.layers.includes(layer) && G.pointInRect(e, p.rect, 0.01));
  let n = 0;
  const ends = new Map();
  for (const t of tracks) {
    const p = t.points;
    for (let i = 1; i + 1 < p.length; i += 1) { const a = G.cornerAngle(p[i - 1], p[i], p[i + 1]); if (a !== null && a <= 91 && !inPad(t.net, t.layer, p[i])) n += 1; }
    for (const [e, q] of [[p[0], p[1]], [p[p.length - 1], p[p.length - 2]]]) {
      const k = `${t.net}|${t.layer}|${e[0].toFixed(3)},${e[1].toFixed(3)}`;
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push(q);
    }
  }
  for (const [k, qs] of ends) {
    if (qs.length !== 2) continue;
    const [net, layer, xy] = k.split('|');
    const e = xy.split(',').map(Number);
    const a = G.cornerAngle(qs[0], e, qs[1]);
    if (a !== null && a <= 91 && !inPad(net, Number(layer), e)) n += 1;
  }
  return n;
}

function lintOf(design, geometry) {
  const rulesDoc = loadRules(DEFAULT_RULES);
  const rulesNo14 = { ...rulesDoc, rules: rulesDoc.rules.filter((r) => r.id !== 'WL-RTE-014') };
  const rulesNo15 = { ...rulesDoc, rules: rulesDoc.rules.filter((r) => r.id !== 'WL-RTE-015') };
  const rulesNoBeauty = { ...rulesDoc, rules: rulesDoc.rules.filter((r) => !BEAUTY_RULE_IDS.has(r.id)) };
  const rulesNoNew = { ...rulesDoc, rules: rulesDoc.rules.filter((r) => !NEW_RULE_IDS.has(r.id)) };
  const rep = runLint({ design, geometry, rulesDoc });
  const repNo14 = runLint({ design, geometry, rulesDoc: rulesNo14 });
  const repNo15 = runLint({ design, geometry, rulesDoc: rulesNo15 });
  const repNoBeauty = runLint({ design, geometry, rulesDoc: rulesNoBeauty });
  const repNoNew = runLint({ design, geometry, rulesDoc: rulesNoNew });
  const s = rep.summary;
  const cat = new Map(rulesDoc.rules.map((r) => [r.id, r]));
  return {
    passRate: s.passRate,
    passRateNo14: repNo14.summary.passRate,
    passRateNo15: repNo15.summary.passRate,
    passRateNoBeauty: repNoBeauty.summary.passRate,
    passRateNoNew: repNoNew.summary.passRate,
    counts: s.counts,
    mustFail: rep.results.filter((r) => r.severity === 'must' && r.status === 'fail').map((r) => r.id),
    mustUnknown: rep.results.filter((r) => r.severity === 'must' && r.status === 'unknown').map((r) => r.id),
    status: Object.fromEntries(rep.results.map((r) => [r.id, r.status])),
    sev: Object.fromEntries(rep.results.map((r) => [r.id, r.severity])),
    evidence: Object.fromEntries(rep.results.map((r) => [r.id, r.evidence || []])),
    rule: (id) => cat.get(id)
  };
}

/**
 * 逐条规则的差异。B2、B3 两边的器件位置完全相同，差异只可能来自走线和过孔；B1 两边的平面布局不同，差异同时来自布局和走线。
 * diff：结论不同的规则；common：两边都不通过或都无法判断的规则，routing 标记它是不是走线类规则（routing 类，或 WL-MECH-004）。
 */
function ruleDiff(a, b) {
  const diff = [];
  const common = [];
  for (const id of Object.keys(a.status)) {
    const rule = a.rule(id);
    const row = { id, title: rule.title, severity: (a.sev && a.sev[id]) || rule.severity, category: rule.category, auto: a.status[id], cmp: b.status[id], routing: rule.category === 'routing' || id === 'WL-MECH-004' };
    if (a.status[id] !== b.status[id]) diff.push(row);
    else if (['fail', 'unknown'].includes(a.status[id])) common.push(row);
  }
  return { diff, common };
}

/** 完全落在同网络焊盘铜里的过孔（导热过孔）。 */
function inPadVias(vias, pads) {
  return (vias || []).filter((v) => Array.isArray(v.at) && pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -(Number(v.diameter) || 24) / 2)));
}

function beautyStats(ctx) {
  const b = inspectRouteBends(ctx);
  const t = inspectTeeJunctions(ctx);
  return {
    beauty: { bends: b.totalBends, smallSteps: b.smallSteps.length, zigzags: b.zigzags.length, simplifiable: b.simplifiable.length },
    tees: { total: t.tees.length, covered: t.covered.length, missing: t.uncovered.length }
  };
}

/** 死头、T 形接头和泪滴声明的“清理前 → 清理后”：做过清理（expand 的 trim）的板用清理时记下的数字，没做过的两头相同。 */
function trimStats(t, ctx) {
  const dead = inspectDeadEnds(ctx).deadEnds.length;
  const tees = inspectTeeJunctions(ctx).tees.length;
  const declared = (ctx.layout.teardrops || []).length;
  return {
    deadEnds: t ? t.deadEnds : { before: dead, after: dead },
    tees: t ? t.tees : { before: tees, after: tees },
    teardrops: t ? t.teardrops : { before: declared, after: declared },
    trimmed: t ? t.trimmed : []
  };
}

function summary(name, { design, geometry, report, autoTracks, autoVias, cmp, cmpTracks, cmpVias, elapsed, note, samePlacement = true, stitchVias = null, trim = null, cmpTrim = null }) {
  const drc = runDrcLite(design, geometry);
  const conn = connectivity(design, geometry);
  const lint = lintOf(design, geometry);
  const lintCmp = lintOf(cmp.design, cmp.geometry);
  const need = report.stats.nets_total - report.stats.nets_already;
  const routeT = autoTracks.filter((t) => t.kind !== 'fanout');
  const ctx = buildContext({ design, geometry });
  const pads = ctx.pads;
  const cmpCtx = buildContext({ design: cmp.design, geometry: cmp.geometry });
  const cmpPads = cmpCtx.pads;
  const len = (ts) => r1(ts.reduce((x, t) => x + G.polylineLength(t.points), 0));
  const cmpSame = cmpTracks.filter((t) => !cmpCtx.isGround(t.net));
  const diagMax = report.diagMax || ctx.layout.diagMax || 50;
  const dAuto = inspectDiagonals(autoTracks, pads, { diagMax });
  const dCmp = inspectDiagonals(cmpTracks, cmpPads, { diagMax });
  const jAuto = inspectShortJumpers(ctx);
  const jCmp = inspectShortJumpers(cmpCtx);
  const bAuto = beautyStats(ctx);
  const bCmp = beautyStats(cmpCtx);
  const allNonGndVias = ctx.vias.filter((v) => v.net && !ctx.isGround(v.net) && !inPadVias([v], pads).length).length;
  return {
    name, note,
    nets: { need, routed: report.stats.nets_routed, failed: report.meta ? report.meta.failed : report.nets.filter((n) => n.status === 'failed').map((n) => n.net), unconnected: conn.unconnected },
    samePlacement,
    length_mil: len(routeT),
    vias: {
      route: autoVias.filter((v) => v.kind !== 'fanout' && v.kind !== 'stitch').length,
      nonGndTotal: allNonGndVias,
      fanout: autoVias.filter((v) => v.kind === 'fanout').length,
      stitch: stitchVias ?? autoVias.filter((v) => v.kind === 'stitch').length
    },
    shortJumpers: jAuto.suspicious.length,
    shortJumperList: jAuto.suspicious.map((j) => ({ net: j.net, length: r1(j.length), v1: j.v1.at, v2: j.v2.at })),
    corners_90: sharpCount(routeT, pads),
    diagonals: { count: dAuto.diagCount, max_mil: r1(dAuto.maxDiag), over_diagMax: dAuto.tooLong.length, non45: dAuto.non45.length, diagMax, exceptions: report.diagExceptions || [] },
    beauty: bAuto.beauty,
    tees: bAuto.tees,
    trim: trimStats(trim, ctx),
    drc_errors: drc.errors.length,
    lint: {
      pass: lint.passRate.pass, of: lint.passRate.of, ratio: lint.passRate.ratio,
      no14: { pass: lint.passRateNo14.pass, of: lint.passRateNo14.of, ratio: lint.passRateNo14.ratio },
      no15: { pass: lint.passRateNo15.pass, of: lint.passRateNo15.of, ratio: lint.passRateNo15.ratio },
      noBeauty: { pass: lint.passRateNoBeauty.pass, of: lint.passRateNoBeauty.of, ratio: lint.passRateNoBeauty.ratio },
      noNew: { pass: lint.passRateNoNew.pass, of: lint.passRateNoNew.of, ratio: lint.passRateNoNew.ratio },
      newRules: Object.fromEntries([...NEW_RULE_IDS].map((id) => [id, lint.status[id]])),
      status: lint.status,
      mustFail: lint.mustFail, mustUnknown: lint.mustUnknown
    },
    elapsed_ms: elapsed,
    ripups: report.ripups.length,
    optimization: report.optimization || { rounds: [], totalImprovements: 0, viasSaved: 0, costSaved: 0 },
    detours: report.detours,
    failures: report.failures,
    cmp: {
      length_mil: len(cmpSame), length_all_mil: len(cmpTracks),
      vias: cmpVias, shortJumpers: jCmp.suspicious.length, corners_90: sharpCount(cmpTracks, cmpPads),
      diagonals: { count: dCmp.diagCount, max_mil: r1(dCmp.maxDiag), over_diagMax: dCmp.tooLong.length, non45: dCmp.non45.length, diagMax },
      beauty: bCmp.beauty,
      tees: bCmp.tees,
      trim: trimStats(cmpTrim, cmpCtx),
      drc_errors: runDrcLite(cmp.design, cmp.geometry).errors.length,
      lint: {
        pass: lintCmp.passRate.pass, of: lintCmp.passRate.of, ratio: lintCmp.passRate.ratio,
        no14: { pass: lintCmp.passRateNo14.pass, of: lintCmp.passRateNo14.of, ratio: lintCmp.passRateNo14.ratio },
        no15: { pass: lintCmp.passRateNo15.pass, of: lintCmp.passRateNo15.of, ratio: lintCmp.passRateNo15.ratio },
        noBeauty: { pass: lintCmp.passRateNoBeauty.pass, of: lintCmp.passRateNoBeauty.of, ratio: lintCmp.passRateNoBeauty.ratio },
        noNew: { pass: lintCmp.passRateNoNew.pass, of: lintCmp.passRateNoNew.of, ratio: lintCmp.passRateNoNew.ratio },
        newRules: Object.fromEntries([...NEW_RULE_IDS].map((id) => [id, lintCmp.status[id]])),
        mustFail: lintCmp.mustFail, mustUnknown: lintCmp.mustUnknown
      }
    },
    ...(() => { const d = ruleDiff(lint, lintCmp); return { diff: d.diff, common: d.common }; })(),
    evidence: { auto: lint.evidence, cmp: lintCmp.evidence },
    routes_hash: routesHash(design),
    design, geometry, cmpDesign: cmp.design
  };
}

/** L1 板模板展开后的设计（若板模板 routes.json 为空则由 wish route 自动布线），以及块间走线的折线。 */
export function humanBoard() {
  const spec = readJson(SPEC);
  const library = loadLibrary();
  const b = loadBoard(BOARD);
  const composed = compose({ spec, blocksDoc: b.blocks, library });
  const baseTracks = (b.routes && b.routes.tracks ? b.routes.tracks : []).filter((t) => !t.auto);
  const baseVias = (b.routes && b.routes.vias ? b.routes.vias : []).filter((v) => !v.auto);
  const baseTds = (b.routes && b.routes.teardrops ? b.routes.teardrops : []).filter((t) => !t.auto);
  const baseRoutes = { version: 1, tracks: baseTracks, vias: baseVias, ...(baseTds.length ? { teardrops: baseTds } : {}) };
  let ex = expand({ composed, floorplan: b.floorplan, routes: baseRoutes, intent: b.intent, library, spec, now: NOW, stitch: false });
  let tracks;
  let vias;
  if (ex.pending.length > 0) {
    const r = routeDesign(ex.design, ex.geometry, { floorplan: b.floorplan, spec, context: 'pipeline' });
    const auto = autoRoutes(r);
    const allTds = [...baseTds, ...(auto.teardrops || [])];
    const merged = {
      version: 1,
      tracks: [...baseTracks, ...auto.tracks],
      vias: [...baseVias, ...auto.vias],
      ...(allTds.length ? { teardrops: allTds } : {})
    };
    ex = expand({ composed, floorplan: b.floorplan, routes: merged, intent: b.intent, library, spec, now: NOW, stitch: true, trim: true, routingMeta: r.meta });
    tracks = r.autoTracks.filter((t) => t.kind !== 'fanout');
    vias = r.autoVias.filter((v) => v.kind !== 'fanout' && v.kind !== 'stitch').length;
  } else {
    ex = expand({ composed, floorplan: b.floorplan, routes: baseRoutes, intent: b.intent, library, spec, now: NOW, stitch: true, trim: true });
    const anchors = ex.design.meta.wishboard.anchors;
    const end = (e) => (Array.isArray(e) ? e : anchors[e]);
    tracks = baseTracks.map((t) => ({ net: t.net, layer: t.layer, width: t.width, points: [end(t.from), ...(t.via || []), end(t.to)] }));
    vias = baseVias.length;
  }
  return { design: ex.design, geometry: ex.geometry, tracks, vias, spec, library, board: b, composed, trim: ex.trim };
}

/** B1 的 golden 平面布局在第 5 步产生的 FP-A01 提示（先试布再提示）：返回提示原文、试布次数和耗时。 */
function b1AlignHint(spec, library) {
  const blocksDoc = readJson(path.join(GOLDEN, 'blocks.json'));
  const floorplan = readJson(path.join(GOLDEN, 'floorplan.json'));
  const composed = compose({ spec, blocksDoc, library });
  let runs = 0;
  const real = makeTrial({ composed, library, spec });
  const trial = (f) => { runs += 1; return real(f); };
  const t0 = Date.now();
  const r = checkFloorplan({ floorplan, composed, library, spec, trial });
  const ms = Date.now() - t0;
  return { runs, ms, hints: r.issues.filter((i) => i.code === 'FP-A01').map((i) => `${i.msg}。${i.fix}`) };
}

/** B1：用例 01 的 L2 回放，第 7 步由 wish route 布线。 */
export async function benchB1() {
  const t0 = Date.now();
  const r = await replayCase('01', { level: 'L2', keep: true, now: NOW.toISOString() });
  try {
    if (r.stopped.step !== 'build') throw new Error(`B1：L2 回放停在 ${r.stopped.step}（${r.stopped.text}），没有跑到 build`);
    const design = readJson(path.join(r.work, 'design.json'));
    const geometry = readJson(path.join(r.work, 'geometry.json'));
    const report = readJson(path.join(r.work, 'reports', 'route.json'));
    const a = design.meta.wishboard.routing.auto;
    const autoTracks = design.pcb.tracks.slice(a.tracks.from, a.tracks.from + a.tracks.count).map((t, i) => ({ ...t, kind: report.fanout.added.length && i >= a.tracks.count - report.fanout.added.length ? 'fanout' : 'route' }));
    const autoVias = design.pcb.vias.slice(a.vias.from, a.vias.from + a.vias.count).map((v) => ({ ...v, kind: report.fanout.added.some((f) => f.at[0] === v.at[0] && f.at[1] === v.at[1]) ? 'fanout' : 'route' }));
    const h = humanBoard();
    const fp = design.meta.wishboard.floorplan;
    const align = b1AlignHint(h.spec, h.library);
    return summary('B1', {
      design, geometry, report, autoTracks, autoVias, cmp: h, cmpTracks: h.tracks, cmpVias: h.vias, samePlacement: false, trim: report.trim || null, cmpTrim: h.trim,
      stitchVias: design.pcb.vias.length - (a.vias.from + a.vias.count),
      elapsed: report.elapsed_ms,
      note: `平面布局 golden/floorplan.json：板子 ${r1(design.board.width / 39.37)} × ${r1(design.board.height / 39.37)} mm，${Object.entries(fp.blocks).map(([k, v]) => `${k} (${v.x}, ${v.y})${v.rot ? ` rot ${v.rot}` : ''}`).join('、')}；对比对象为 L1 板模板（54 × 37 mm，自 03g 起同样由 wish route 自动布线）。L2 回放全程 ${Date.now() - t0} ms（第 1～7 步），其中布线 ${report.elapsed_ms} ms；第 5 步 FP-A01 先试布再提示：试布 ${align.runs} 次，多出 ${align.ms} ms${align.hints.length ? `，提示：${align.hints.join(' ｜ ')}` : '，没有提示'}`
    });
  } finally {
    fs.rmSync(path.dirname(r.work), { recursive: true, force: true });
  }
}

/** B2：L1 板模板的平面布局，由 wish route 布块间走线（自 03g 起与 L1 模板一致）。 */
export function benchB2() {
  const h = humanBoard();
  const { spec, library, board: b, composed } = h;
  const ex1 = expand({ composed, floorplan: b.floorplan, routes: null, intent: b.intent, library, spec, now: NOW, stitch: false });
  const r = routeDesign(ex1.design, ex1.geometry, { floorplan: b.floorplan, spec, context: 'pipeline' });
  const auto = autoRoutes(r);
  const ex2 = expand({ composed, floorplan: b.floorplan, routes: { version: 1, ...auto }, intent: b.intent, library, spec, now: NOW, stitch: true, trim: true, routingMeta: r.meta });
  return summary('B2', {
    design: ex2.design, geometry: ex2.geometry, report: r.report, autoTracks: r.autoTracks, autoVias: r.autoVias,
    stitchVias: ex2.design.pcb.vias.length - ex1.design.pcb.vias.length - r.autoVias.length,
    cmp: h, cmpTracks: h.tracks, cmpVias: h.vias, trim: ex2.trim, cmpTrim: h.trim, elapsed: r.report.elapsed_ms, note: `布线 ${r.report.elapsed_ms} ms`
  });
}

/** B3 两边共同的准备：补两面 GND 铺铜声明，trace-width 生成线宽。 */
function prepB3(design) {
  const d = clone(design);
  const W = d.board.width; const H = d.board.height;
  const gnd = Object.entries(d.powers || {}).filter(([, v]) => v === 'down').map(([k]) => k);
  d.meta = d.meta || {};
  d.meta.layout = { ...(d.meta.layout || {}), pours: gnd.map((net) => ({ net, layers: [1, 2], outline: [0, 0, W, H], note: '基准 B3：两边都补同样的两面地铜声明' })) };
  const plan = planNetWidths(d);
  if (!plan.ok) throw new Error(`B3：trace-width 失败：${plan.error}`);
  return { design: applyPlan(d, plan), plan };
}

/** B3：基线从头重布（在临时副本上）。 */
export function benchB3() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-bench-b3-'));
  try {
    for (const f of ['design.json', 'geometry-v2.json']) fs.copyFileSync(path.join(BASELINE, f), path.join(tmp, f));
    const base = readJson(path.join(tmp, 'design.json'));
    const geometry = readJson(path.join(tmp, 'geometry-v2.json'));
    const cmp = prepB3(base);
    const mine = prepB3(base);
    const r = routeDesign(mine.design, geometry, { stripTracks: true, stitch: true, context: 'standalone' });
    const cmpThermal = inPadVias(cmp.design.pcb.vias, buildContext({ design: cmp.design, geometry }).pads).length;
    const kept = inPadVias(r.design.pcb.vias, buildContext({ design: r.design, geometry }).pads).length;
    const out = summary('B3', {
      design: r.design, geometry, report: r.report, autoTracks: r.autoTracks, autoVias: r.autoVias,
      cmp: { design: cmp.design, geometry }, cmpTracks: cmp.design.pcb.tracks, cmpVias: (cmp.design.pcb.vias || []).length - cmpThermal,
      elapsed: r.report.elapsed_ms, note: `布线 ${r.report.elapsed_ms} ms；焊盘里的导热过孔两边都保留（工具 ${kept} 个、基线 ${cmpThermal} 个），不计入过孔数；线宽声明：${mine.plan.changes.length} 处（${mine.plan.changes.map((c) => `${c.target} ${c.to.width != null ? `${c.to.width} mil` : `归入 ${c.to.class}`}`).join('、')}）`
    });
    out.widthPlan = mine.plan.changes;
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** T1：基线临时副本 → 补铺铜与线宽声明（同 B3）→ wish tidy 整理摆放 → 删全部走线后 wish route 从头重布。 */
export function benchT1() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-bench-t1-'));
  try {
    for (const f of ['design.json', 'geometry-v2.json']) fs.copyFileSync(path.join(BASELINE, f), path.join(tmp, f));
    const base = readJson(path.join(tmp, 'design.json'));
    const geometry = readJson(path.join(tmp, 'geometry-v2.json'));
    const cmp = prepB3(base);
    const mine = prepB3(base);
    const tTidy0 = Date.now();
    const tidied = tidyDesign(mine.design, geometry, {});
    const tidyMs = Date.now() - tTidy0;
    const r = routeDesign(tidied.design, geometry, { stripTracks: true, stitch: true, context: 'standalone' });
    const cmpThermal = inPadVias(cmp.design.pcb.vias, buildContext({ design: cmp.design, geometry }).pads).length;
    const kept = inPadVias(r.design.pcb.vias, buildContext({ design: r.design, geometry }).pads).length;
    const out = summary('T1', {
      design: r.design, geometry, report: r.report, autoTracks: r.autoTracks, autoVias: r.autoVias,
      cmp: { design: cmp.design, geometry }, cmpTracks: cmp.design.pcb.tracks, cmpVias: (cmp.design.pcb.vias || []).length - cmpThermal,
      samePlacement: false,
      elapsed: r.report.elapsed_ms,
      note: `wish tidy ${(tidyMs / 1000).toFixed(2)} s（整理组 ${tidied.report.summary.groupsTotal}：采纳 ${tidied.report.summary.accepted}、未变 ${tidied.report.summary.unchanged}、放弃 ${tidied.report.summary.rejected}）+ wish route ${r.report.elapsed_ms} ms；焊盘里导热过孔保留（工具 ${kept} 个、基线 ${cmpThermal} 个），不计入过孔数`
    });
    out.tidy_ms = tidyMs;
    out.tidyReport = tidied.report;
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}


// ---------------------------------------------------------------- B5：用户手工板对照（只在设置了 WISHBOARD_USER_REF 时运行）
//   WISHBOARD_USER_REF（或 --user-ref）= 作者手工布线的标准答案工程（.epro2）。路径只从环境变量/参数来，仓库里不出现用户工程的路径、坐标和数字；
//   所有产物（报告、预览图）写到 --report-dir（或 WISHBOARD_USER_REPORT；都没有时写到工程文件所在目录的“报告”子目录），不进仓库。
//   做法：wish import（--netlist pcb：作者的铜属于 PCB 的网表）→ 作者的板：保留器件位置/正反面、圆角板框、安装孔、禁布区、两面 GND 铺铜声明，
//   线宽按作者实际用法声明；工具的板：同一份设计删掉全部走线和过孔，用默认参数跑 wish route（含 GND 扇出和缝合过孔），不调参。
//   两边都跑全部 lint 规则和 drc-lite；对比表同 B3。
export const COPY_REF_HELP = '再设置 WISHBOARD_USER_COPY=<copy.epro2 的路径>（或 --user-copy <路径>），B5 会顺带检查 copy 的原理图网表是否和标准答案的 PCB 网表一致';

/**
 * copy（没有 PCB，给被测模型看的那份）的原理图网表 vs 标准答案 PCB 的 PAD_NET，按成员集合比。
 * 位号对应：copy 的原理图位号 ↔ 标准答案 PCB 位号，按 Unique ID。读用户文件，所以只放在 B5 里（需要 WISHBOARD_USER_REF）。
 * @returns {{ok, differing, matched, renamed, schNets, pcbNets, differences, schOnly, pcbOnly, inference, withoutInference}}
 */
export async function netlistCheckCopy({ copyRef, stdRef }) {
  const I = await import('../src/import/index.js');
  const read = (opts) => {
    const copy = I.openProject(copyRef);
    const std = I.openProject(stdRef);
    const sch = I.readSchematic(copy, opts);
    const pcb = I.readPcb(std, I.readSchematic(std, opts).lib);
    const refmap = I.buildRefMap(sch.parts, pcb.comps);
    const pcbNets = I.pcbNetlist(pcb, refmap);
    const cmp = I.compareNetlists(sch.nets, pcbNets.nets, { ignoreRefs: new Set([...refmap.schOnly, ...refmap.pcbOnly]) });
    return { sch, refmap, pcbNets, cmp };
  };
  const on = read({});
  const off = read({ labelAlias: 'none', powerAlias: 'none' });
  return {
    ok: on.cmp.ok, differing: on.cmp.differences.length, matched: on.cmp.matched, renamed: on.cmp.renamed, schNets: on.cmp.stats.schNets, pcbNets: on.cmp.stats.pcbNets,
    differences: on.cmp.differences, schOnly: on.refmap.schOnly, pcbOnly: on.refmap.pcbOnly, refRenamed: on.refmap.rows.filter((r) => !r.same).map((r) => ({ sch: r.sch, pcb: r.pcb })),
    inference: on.sch.inference, withoutInference: { differing: off.cmp.differences.length, descriptions: I.describeDifferences ? I.describeDifferences(off.cmp, 30) : [] }
  };
}

export function formatNetlistCheck(c) {
  const L = ['# B5：copy 的原理图网表 vs 标准答案的 PCB 网表（按成员集合）', '', '数字和网络名含用户工程信息，不进仓库。', ''];
  L.push(`- 原理图 ${c.schNets} 个网络，PCB ${c.pcbNets} 个；成员完全一致 **${c.matched}** 个（其中名字不同 ${c.renamed.length} 个）；不一致 **${c.differing}** 组。结论：${c.ok ? '**一致（0 组差别）**' : '**不一致**'}。`);
  L.push(`- 位号：copy 的原理图位号按 Unique ID 对应到标准答案 PCB 的位号；只在一边出现的器件：原理图 ${c.schOnly.join('、') || '无'}，PCB ${c.pcbOnly.join('、') || '无'}`);
  L.push(`- 位号不同的器件（原理图 → PCB）：${c.refRenamed.map((r) => `${r.sch} → ${r.pcb}`).join('、') || '无'}`);
  L.push(`- 用到的推断：标签别名 ${c.inference.labelAlias.length} 处、电源符号别名 ${c.inference.powerAlias.length} 处；关掉两个推断时不一致 ${c.withoutInference.differing} 组`, '');
  if (c.inference.labelAlias.length) L.push('标签别名：', '', ...c.inference.labelAlias.map((a) => `- ${a.names.join(' = ')}`), '');
  if (c.inference.powerAlias.length) L.push('电源符号别名：', '', ...c.inference.powerAlias.map((a) => `- 符号 ${a.flags.join('、')}：实例名 ${a.instance} 并入符号本身的 ${a.device}`), '');
  L.push('## 名字不同、成员相同的网络对照表（原理图名 → PCB 名）', '', '| 原理图 | PCB | 引脚数 |', '|---|---|---|', ...c.renamed.map((r) => `| ${r.sch} | ${r.pcb} | ${r.pins} |`), '');
  if (c.differences.length) {
    L.push('## 不一致的组', '');
    for (const d of c.differences) L.push(`- ${d.kind}：原理图 ${d.sch.map((n) => `${n.name}（${n.pins.join(' ')}）`).join('、') || '—'} ↔ PCB ${d.pcb.map((n) => `${n.name}（${n.pins.join(' ')}）`).join('、') || '—'}`);
    L.push('');
  }
  return `${L.join('\n')}\n`;
}

export const USER_REF_HELP = '设置环境变量 WISHBOARD_USER_REF=<标准答案.epro2 的路径>（或加参数 --user-ref <路径>）；报告目录用 --report-dir 或 WISHBOARD_USER_REPORT 指定';

/** 作者板的 design：按作者实际使用的线宽声明 nets（信号线 = 默认线宽的不写），铺铜等声明来自导入。 */
export function prepB5(design) {
  const d = clone(design);
  const imp = d.meta.wishboard.import;
  const def = Number(d.pcb.rules.trackWidth);
  d.nets = {};
  for (const [net, w] of Object.entries(imp.netWidths || {})) if (Number(w.main) !== def) d.nets[net] = { width: Number(w.main) };
  return d;
}

export async function benchB5({ ref = process.env.WISHBOARD_USER_REF, reportDir = process.env.WISHBOARD_USER_REPORT, copy = process.env.WISHBOARD_USER_COPY } = {}) {
  if (!ref) return null;
  const { importProject } = await import('../src/import/index.js');
  const { formatExplain } = await import('../src/route/index.js');
  const imp = importProject(ref, { netlist: 'pcb', allowNetlistDiff: true });
  const geometry = imp.geometry;
  const author = prepB5(imp.design);
  const mine = prepB5(imp.design);
  const authorCtx = buildContext({ design: author, geometry });
  const r = routeDesign(mine, geometry, { stripTracks: true, stitch: true, context: 'standalone' });
  const rssMB = Math.round(process.resourceUsage().maxRSS / 1024);
  const isGnd = (n) => authorCtx.isGround(n);
  const authorVias = author.pcb.vias || [];
  const authorNonGnd = authorVias.filter((v) => v.net && !isGnd(v.net)).length;
  const authorGnd = authorVias.filter((v) => v.net && isGnd(v.net)).length;
  const out = summary('B5', {
    design: r.design, geometry, report: r.report, autoTracks: r.autoTracks, autoVias: r.autoVias,
    cmp: { design: author, geometry }, cmpTracks: author.pcb.tracks, cmpVias: authorNonGnd,
    elapsed: r.report.elapsed_ms,
    note: `布线 ${r.report.elapsed_ms} ms；规则取作者工程里的设计规则（安全间距 ${author.pcb.rules.clearance} mil、默认线宽 ${author.pcb.rules.trackWidth} mil）；声明线宽：${Object.entries(author.nets).map(([n, w]) => `${n} ${w.width}`).join('、') || '无'} mil；GND 过孔 作者 ${authorGnd} 个 / 工具 ${r.report.stats.fanout_vias + r.report.stats.stitch_vias} 个（扇出 ${r.report.stats.fanout_vias} + 缝合 ${r.report.stats.stitch_vias}）`
  });
  out.extra = {
    peakRssMB: rssMB, routeMs: r.report.elapsed_ms, gndVias: { author: authorGnd, tool: r.report.stats.fanout_vias + r.report.stats.stitch_vias },
    routesHash: routesHash(r.design), nonGndViasAuthor: authorNonGnd, expansionLimitHits: r.report.stats.expansion_limit_hits,
    declaredWidths: author.nets, rules: author.pcb.rules, netlist: { source: 'pcb', schVsPcb: imp.report.netlist.comparison ? imp.report.netlist.comparison.stats : null },
    importCounts: imp.report.counts
  };
  // 对照：默认间距 10 mil（WishBoard 默认）下作者板的 drc-lite，以及工具在 10 mil 下重布
  const author10 = clone(author); author10.pcb.rules.clearance = 10;
  out.extra.authorDrcAt10 = runDrcLite(author10, geometry).errors.length;
  const mine10 = prepB5(imp.design); mine10.pcb.rules.clearance = 10;
  const r10 = routeDesign(mine10, geometry, { stripTracks: true, stitch: true, context: 'standalone' });
  out.extra.at10 = { routed: r10.report.stats.nets_routed, need: r10.report.stats.nets_total - r10.report.stats.nets_already, ms: r10.report.elapsed_ms, drc: r10.report.stats.drc_errors, nonGndVias: r10.report.stats.route_vias };
  // 没布通的网络：--explain 的原因
  out.explains = [];
  for (const f of r.report.failures) {
    const e = routeDesign(prepB5(imp.design), geometry, { stripTracks: true, stitch: true, context: 'standalone', explain: f.net });
    out.explains.push({ net: f.net, blockages: f.blockages.map((x) => x.text), explain: e.report.explain ? formatExplain(e.report.explain) : null });
  }
  // 作者板自己的 lint 不通过/无法判断（校准用）
  const rulesDoc = loadRules(DEFAULT_RULES);
  const rep = runLint({ design: author, geometry, rulesDoc });
  out.authorLint = rep.results.filter((x) => x.status === 'fail' || x.status === 'unknown').map((x) => ({ id: x.id, title: x.title, severity: x.severity, ...(x.severityDeclared ? { severityDeclared: x.severityDeclared } : {}), status: x.status, evidence: x.evidence || [], fix: x.fix || null }));
  // 工具板同样列出，并把 WL-SIG-006 的证据单独记下（晶振下方是否还有别的网络的走线）
  const repTool = runLint({ design: r.design, geometry, rulesDoc });
  out.toolLint = repTool.results.filter((x) => x.status === 'fail' || x.status === 'unknown').map((x) => ({ id: x.id, title: x.title, severity: x.severity, ...(x.severityDeclared ? { severityDeclared: x.severityDeclared } : {}), status: x.status, evidence: x.evidence || [], fix: x.fix || null }));
  out.extra.toolSig006 = (repTool.results.find((x) => x.id === 'WL-SIG-006') || {}).evidence || [];
  out.authorDesign = author;
  out.cmpDesign = author;
  if (reportDir === undefined || reportDir === null || reportDir === '') reportDir = path.join(path.dirname(path.resolve(ref)), '报告');
  fs.mkdirSync(reportDir, { recursive: true });
  const svg = (d, title) => previewSvg({ design: d, geometry, scale: 0.5, title });
  out.images = [path.join(reportDir, 'B5-作者手工布线.svg'), path.join(reportDir, 'B5-wish-route.svg')];
  fs.writeFileSync(out.images[0], svg(author, 'B5：作者手工布线（标准答案）'), 'utf8');
  fs.writeFileSync(out.images[1], svg(r.design, 'B5：wish route 默认参数从头布线'), 'utf8');
  fs.writeFileSync(path.join(reportDir, 'B5-lint-作者板.json'), JSON.stringify(out.authorLint, null, 2), 'utf8');
  fs.writeFileSync(path.join(reportDir, 'B5-lint-工具板.json'), JSON.stringify(out.toolLint, null, 2), 'utf8');
  fs.writeFileSync(path.join(reportDir, 'B5-wish-route-design.json'), JSON.stringify(r.design, null, 2), 'utf8');
  if (copy) {
    const nc = await netlistCheckCopy({ copyRef: copy, stdRef: ref });
    out.extra.copyNetlist = { ok: nc.ok, differing: nc.differing, matched: nc.matched, renamed: nc.renamed.length, withoutInferenceDiffering: nc.withoutInference.differing };
    out.netlistFile = path.join(reportDir, 'B5-网表比对.md');
    fs.writeFileSync(out.netlistFile, formatNetlistCheck(nc), 'utf8');
  }
  out.reportFile = path.join(reportDir, 'B5-报告.md');
  fs.writeFileSync(out.reportFile, formatB5(out), 'utf8');
  fs.writeFileSync(path.join(reportDir, 'B5-结果.json'), JSON.stringify((({ design, geometry: g, cmpDesign, authorDesign, evidence, ...x }) => x)(out), null, 2), 'utf8');
  return out;
}

export function formatB5(b) {
  const L = ['# B5：用户手工板对照（数字含用户工程信息，不进仓库）', '', formatBench([b]), ''];
  const x = b.extra;
  L.push('## 补充指标', '');
  L.push(`- 布线耗时 ${x.routeMs} ms；进程峰值 RSS ${x.peakRssMB} MB（process.resourceUsage().maxRSS，本进程内先导入再布一遍）；A* 展开数触顶 ${x.expansionLimitHits} 次`);
  L.push(`- GND 过孔：作者 ${x.gndVias.author} / 工具 ${x.gndVias.tool}；非 GND 过孔：作者 ${x.nonGndViasAuthor} / 工具 ${b.vias.nonGndTotal}`);
  L.push(`- 间距规则：作者工程 ${x.rules.clearance} mil；作者板在 10 mil（WishBoard 默认）下 drc-lite ${x.authorDrcAt10} 个错误；工具在 10 mil 下重布：布通 ${x.at10.routed} / ${x.at10.need}，${x.at10.ms} ms，drc-lite ${x.at10.drc}，非 GND 换层过孔 ${x.at10.nonGndVias}`);
  L.push(`- 网表：design.json 取自 PCB 的 PAD_NET；原理图 vs PCB 比对：${x.netlist.schVsPcb ? `一致 ${x.netlist.schVsPcb.matched} 个、不一致 ${x.netlist.schVsPcb.differing} 组` : '未比对'}`);
  L.push('', '## 没布通的网络（--explain）', '');
  if (!b.explains.length) L.push('全部布通。');
  for (const e of b.explains) L.push(`### ${e.net}`, '', ...e.blockages.map((t) => `- ${t}`), '', '```text', e.explain || '（无）', '```');
  L.push('', '## 作者板 lint 不通过 / 无法判断（校准 A/B/C/D 用）', '');
  for (const a of b.authorLint) L.push(`- ${a.id}（${a.severity}，${a.status === 'fail' ? '不通过' : '无法判断'}）${a.title}：${(a.evidence[0] || '').slice(0, 160)}`);
  L.push('', `预览图：${b.images.join('、')}`);
  return `${L.join('\n')}\n`;
}

const pct = (x) => (x === null ? '—' : `${(x * 100).toFixed(1)} %`);

export function formatBench(list) {
  const L = [];
  const nRules = loadRules(DEFAULT_RULES).rules.length; // 表头写实际条数，不写死
  L.push(`| 基准 | 布通 / 需要布 | 总线长 mil（不含地） | 非地过孔（换层 + 扇出 + 缝合） | 总弯数（小台阶 / 锯齿 / 可简化） | 死头（清理前 → 后） | T 形接头（泪滴声明）清理前 → 后 | 斜段数 / 最长 / 超限 | 90° | drc | lint（${nRules} 条 / 不含 016～018 为 ${nRules - BEAUTY_RULE_IDS.size} 条） | must 失败/未知 | 拆线 / 优化 | 布线耗时 |`);
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const deadTxt = (t) => `${t.deadEnds.before} → ${t.deadEnds.after}`;
  const teeTxt = (t) => `${t.tees.before}（${t.teardrops.before}）→ ${t.tees.after}（${t.teardrops.after}）`;
  for (const b of list) {
    const d = b.diagonals;
    const dc = b.cmp.diagonals;
    const bt = b.beauty;
    const btc = b.cmp.beauty;
    const optTxt = b.optimization ? `${b.optimization.totalImprovements} 次（省 ${b.optimization.viasSaved} 孔）` : '0 次';
    L.push(`| ${b.name} 工具 | ${b.nets.routed} / ${b.nets.need} | ${b.length_mil} | ${b.vias.nonGndTotal}（${b.vias.route} + ${b.vias.fanout} + ${b.vias.stitch}） | ${bt.bends}（${bt.smallSteps} / ${bt.zigzags} / ${bt.simplifiable}） | ${deadTxt(b.trim)} | ${teeTxt(b.trim)} | ${d.count} / ${d.max_mil} / ${d.over_diagMax}（${d.exceptions.length}） | ${b.corners_90} | ${b.drc_errors} | ${b.lint.pass}/${b.lint.of}（${pct(b.lint.ratio)}） / ${b.lint.noBeauty.pass}/${b.lint.noBeauty.of}（${pct(b.lint.noBeauty.ratio)}） | ${b.lint.mustFail.length} / ${b.lint.mustUnknown.length} | ${b.ripups} 轮 / ${optTxt} | ${(b.elapsed_ms / 1000).toFixed(2)} s |`);
    L.push(`| ${b.name} 对比 | — | ${b.cmp.length_mil}${b.cmp.length_all_mil !== b.cmp.length_mil ? '¹' : ''} | ${b.cmp.vias} | ${btc.bends}（${btc.smallSteps} / ${btc.zigzags} / ${btc.simplifiable}） | ${deadTxt(b.cmp.trim)} | ${teeTxt(b.cmp.trim)} | ${dc.count} / ${dc.max_mil} / ${dc.over_diagMax} | ${b.cmp.corners_90} | ${b.cmp.drc_errors} | ${b.cmp.lint.pass}/${b.cmp.lint.of}（${pct(b.cmp.lint.ratio)}） / ${b.cmp.lint.noBeauty.pass}/${b.cmp.lint.noBeauty.of}（${pct(b.cmp.lint.noBeauty.ratio)}） | ${b.cmp.lint.mustFail.length} / ${b.cmp.lint.mustUnknown.length} | — | — |`);
  }
  const foot = list.filter((b) => b.cmp.length_all_mil !== b.cmp.length_mil);
  if (foot.length) L.push('', `¹ 对比一栏的全部线长（含地网络的走线）：${foot.map((b) => `${b.name} ${b.cmp.length_all_mil} mil`).join('；')}。`);
  L.push('', 'B1、B2 的缝合过孔由流水线第 7 步在布线之后补（wish expand），对比对象展开时同样会补，对比一栏只数块间走线的过孔；总弯数与 T 形接头数按整板非地走线计。');
  for (const b of list) {
    L.push('');
    L.push(`${b.name}：${b.note}`);
    if (b.nets.unconnected.length) L.push(`  整板仍未连通：${b.nets.unconnected.join('、')}`);
    if (b.trim.trimmed.length) L.push(`  清理死头 ${b.trim.trimmed.length} 处（块内锚点引线没被布线用到）：${b.trim.trimmed.map((e) => `${e.net}${e.block ? `（${e.block} 块）` : ''}@(${e.at.join(', ')}) 第 ${e.pass} 轮 剪掉 ${e.removed_mil} mil${e.whole ? '（整条删除）' : ''}`).join('；')}`);
    if (b.detours.length) L.push(`  绕远：${b.detours.map((d) => `${d.net} ${d.ratio}`).join('、')}`);
    if (b.diagonals.exceptions.length) {
      L.push(`  斜线正交化例外（> ${b.diagonals.diagMax} mil）：${b.diagonals.exceptions.map((e) => `${e.net} 层 ${e.layer} (${e.from.join(', ')})→(${e.to.join(', ')}) ${e.length} mil（${e.reason}）`).join('；')}`);
    }
    if (!b.diff.length) L.push('  lint 逐条结论与对比对象完全相同');
    if (b.diff.length) L.push(b.samePlacement ? '  结论不同的规则（两边器件位置相同，差异都来自走线和过孔）：' : '  结论不同的规则（两边平面布局不同，差异来自布局和走线）：');
    for (const d of b.diff) L.push(`    ${d.id}（${d.severity}，${d.category}）${d.title}：工具 ${d.auto}，对比 ${d.cmp}`);
    if (b.common.length) L.push(`  两边都不通过或无法判断：${b.common.map((d) => `${d.id}（${d.severity}${d.routing ? '，走线类' : ''}，${d.auto === 'fail' ? '不通过' : '无法判断'}）`).join('、')}`);
    for (const f of b.failures) L.push(`  失败：${f.net}：${f.blockages.map((x) => x.text).join('；')}`);
  }
  return L.join('\n');
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

async function main(argv) {
  const userRef = argValue(argv, '--user-ref') || process.env.WISHBOARD_USER_REF;
  const reportDir = argValue(argv, '--report-dir') || process.env.WISHBOARD_USER_REPORT;
  const copyRef = argValue(argv, '--user-copy') || process.env.WISHBOARD_USER_COPY;
  const named = argv.find((a) => !a.startsWith('--') && a !== userRef && a !== reportDir && a !== copyRef);
  const which = (named || 'B1,B2,B3,T1').split(',').map((s) => s.trim().toUpperCase());
  if (!named && userRef) which.push('B5');
  const list = [];
  const imgs = [];
  for (const id of which) {
    const t0 = Date.now();
    if (id === 'B5' && !userRef) { process.stdout.write(`B5 跳过：没有用户工程。${USER_REF_HELP}\n`); continue; }
    const b = id === 'B1' ? await benchB1() : id === 'B2' ? benchB2() : id === 'B3' ? benchB3() : id === 'T1' ? benchT1() : id === 'B5' ? await benchB5({ ref: userRef, reportDir, copy: copyRef }) : null;
    if (!b) throw new Error(`没有基准 ${id}（可选 B1、B2、B3、T1、B5）`);
    b.wall_ms = Date.now() - t0;
    list.push(b);
    if (id === 'B5') { process.stdout.write(`B5 报告：${b.reportFile}\n`); continue; }
    if (!argv.includes('--no-img')) {
      const dir = path.join(ROOT, 'docs', 'img');
      fs.mkdirSync(dir, { recursive: true });
      if (id === 'T1') {
        fs.writeFileSync(path.join(dir, 'tidy-t1-routed.svg'), previewSvg({ design: b.design, geometry: b.geometry, scale: 0.55, title: 'T1：wish tidy 整理摆放 + wish route 从头重布' }), 'utf8');
        fs.writeFileSync(path.join(dir, 'tidy-t1-baseline.svg'), previewSvg({ design: b.cmpDesign, geometry: b.geometry, scale: 0.55, title: '基线原样（官方工具 + 模型手工）' }), 'utf8');
        imgs.push('docs/img/tidy-t1-baseline.svg', 'docs/img/tidy-t1-routed.svg');
      } else {
        fs.writeFileSync(path.join(dir, `route-${id.toLowerCase()}.svg`), previewSvg({ design: b.design, geometry: b.geometry, scale: 0.5, title: `基准 ${id}：wish route 布线结果` }), 'utf8');
        imgs.push(`docs/img/route-${id.toLowerCase()}.svg`);
        if (id === 'B3') {
          fs.writeFileSync(path.join(dir, 'route-b3-baseline.svg'), previewSvg({ design: b.cmpDesign, geometry: b.geometry, scale: 0.5, title: '基准 B3 对比：基线的走线（官方工具 + 模型手工）' }), 'utf8');
          fs.writeFileSync(path.join(dir, 'tidy-t1-b3.svg'), previewSvg({ design: b.design, geometry: b.geometry, scale: 0.55, title: 'B3：基线原摆放 + wish route 只重布线' }), 'utf8');
          imgs.push('docs/img/route-b3-baseline.svg', 'docs/img/tidy-t1-b3.svg');
        }
      }
    }
  }
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(list.filter((b) => b.name !== 'B5').map(({ design, geometry, cmpDesign, evidence, ...x }) => x), null, 2)}\n`);
  } else {
    const pub = list.filter((b) => b.name !== 'B5'); // B5 的数字含用户工程信息，只写进 --report-dir 里的报告，不打印到标准输出
    if (pub.length) process.stdout.write(`${formatBench(pub)}\n`);
    for (const b of pub) process.stdout.write(`${b.name} 总耗时（含准备、lint、对比）${(b.wall_ms / 1000).toFixed(1)} s\n`);
    if (!argv.includes('--no-img') && imgs.length) process.stdout.write(`预览图：${imgs.join('、')}\n`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((e) => { process.stderr.write(`错误：${e.stack || e.message}\n`); process.exit(2); });
}
