import { boardPlan, boardTrunks, setLock } from '../../stages/trunks.js';
import { assist } from '../../assist.js';
// wish route：布线、比较（compare）、按线段修改（edit）、最差位置清单（hotspots）与预览（preview）。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, displayPath } from '../../lint/load.js';
import { writeOut } from '../common.js';
import { locked } from '../../util/atomic.js';
import { formatJson, parseJson } from '../../util/json.js';

function num(v, name, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new InputError(`--${name} 要是 ${min}～${max} 之间的数，收到 ${v}`);
  return n;
}

function autoGeometryPath(designPath) {
  const dir = path.dirname(path.resolve(designPath));
  for (const name of ['geometry.json', 'geometry-v2.json']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function runCompare(argv, io) {
  const a = parseArgs(argv, { positional: 2, values: ['geometry', 'geometry-a', 'geometry-b'], flags: ['json'] });
  if (a._.length < 2) throw new InputError('wish route compare 需要两个设计文件：wish route compare <a.json> <b.json> [--geometry <g.json>]');
  const fileA = a._[0];
  const fileB = a._[1];
  const designA = loadDesign(fileA);
  const designB = loadDesign(fileB);
  const gPathA = a['geometry-a'] || a.geometry || autoGeometryPath(fileA);
  const gPathB = a['geometry-b'] || a.geometry || autoGeometryPath(fileB) || gPathA;
  const geomA = gPathA ? loadGeometry(gPathA) : null;
  const geomB = gPathB ? loadGeometry(gPathB) : null;
  const { measureRouting, compactRoutingMetrics } = await import('../../metrics/routing.js');
  const { compareRouting, formatCompare } = await import('../../metrics/compare.js');
  const mA = measureRouting(designA, geomA, { includeCongestion: false });
  const mB = measureRouting(designB, geomB, { includeCongestion: false });
  const cmp = compareRouting(mA, mB);
  const payload = {
    a: displayPath(path.resolve(fileA)),
    b: displayPath(path.resolve(fileB)),
    verdict: cmp.verdict,
    verdict_cn: cmp.verdict_cn,
    decidedByTier: cmp.decidedByTier,
    decidedByName: cmp.decidedByName,
    tolerances: cmp.tolerances,
    tiers: cmp.tiers,
    metricsA: compactRoutingMetrics(mA),
    metricsB: compactRoutingMetrics(mB)
  };
  if (a.json) io.stdout(JSON.stringify(payload, null, 2));
  else io.stdout(formatCompare(cmp, { labelA: path.basename(fileA), labelB: path.basename(fileB) }));
  return 0;
}

async function runHotspots(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'top', 'kind', 'preview', 'zoom'], flags: ['json', 'congestion', 'no-png'] });
  if (!a.design || !a.geometry) throw new InputError('wish route hotspots 需要 --design <design.json> 和 --geometry <geometry.json>');
  const top = a.top !== undefined ? Math.round(num(a.top, 'top', 1, 200)) : undefined;
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  const { findHotspots, formatHotspots, HOTSPOT_KINDS, renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles } = await import('../../route/index.js');
  if (a.kind && !HOTSPOT_KINDS[a.kind]) {
    throw new InputError(`--kind 收到未知类别 ${a.kind}，可选：${Object.keys(HOTSPOT_KINDS).join(', ')}`);
  }
  const { measureRouting, compactRoutingMetrics } = await import('../../metrics/routing.js');
  const metrics = measureRouting(design, geometry, { includeCongestion: !!a.congestion });
  const res = findHotspots(design, geometry, { top, kind: a.kind || null, metrics });
  const previews = {};
  let inv = null;
  if (a.preview) {
    const dir = path.resolve(a.preview);
    const boardSvg = renderRouteSvg({ design, geometry, hotspots: res, metrics, congestion: !!a.congestion, title: path.basename(a.design) });
    previews.board = writePreviewFiles(boardSvg, path.join(dir, 'board'), { png: !a['no-png'] });
    if (a.zoom) {
      const zoomSvg = renderRouteSvg({ design, geometry, hotspots: res, metrics, zoom: a.zoom, congestion: !!a.congestion, title: path.basename(a.design) });
      previews.zoom = writePreviewFiles(zoomSvg, path.join(dir, 'zoom'), { png: !a['no-png'] });
      inv = regionInventory(design, geometry, a.zoom);
      fs.writeFileSync(path.join(dir, 'zoom-inventory.txt'), `${formatRegionInventory(inv)}\n`, 'utf8');
      previews.inventory = path.join(dir, 'zoom-inventory.txt');
    }
  } else if (a.zoom) {
    inv = regionInventory(design, geometry, a.zoom);
  }
  const payload = {
    routesHash: res.routesHash,
    total: res.total,
    shown: res.shown,
    kind: res.kind,
    byKind: res.byKind,
    hotspots: res.hotspots,
    metrics: compactRoutingMetrics(metrics),
    ...(inv ? { inventory: inv } : {}),
    ...(Object.keys(previews).length ? { previews } : {})
  };
  if (a.json) io.stdout(JSON.stringify(payload, null, 2));
  else {
    const out = [formatHotspots(res)];
    if (inv) out.push('', formatRegionInventory(inv));
    if (previews.board) out.push('', `整板预览：${displayPath(previews.board.svgPath)}${previews.board.pngPath ? ` / ${displayPath(previews.board.pngPath)}` : `（${previews.board.pngNote}）`}`);
    if (previews.zoom) out.push(`局部放大：${displayPath(previews.zoom.svgPath)}${previews.zoom.pngPath ? ` / ${displayPath(previews.zoom.pngPath)}` : `（${previews.zoom.pngNote}）`}`);
    io.stdout(out.join('\n'));
  }
  return 0;
}

async function runEdit(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'edits', 'out', 'release', 'preview', 'zoom', 'report'], flags: ['json', 'congestion', 'no-png'] });
  if (!a.design || !a.geometry || !a.edits) throw new InputError('wish route edit 需要 --design <d.json> --geometry <g.json> --edits <edits.json> [--out <new.json>]');
  if (a.out && [a.design, a.geometry, a.edits].some((f) => path.resolve(f) === path.resolve(a.out))) {
    throw new InputError('--out 不能和输入文件相同（wish route edit 不覆盖原文件）');
  }
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  let editsDoc;
  try {
    editsDoc = parseJson(fs.readFileSync(path.resolve(a.edits), 'utf8'));
  } catch (e) {
    throw new InputError(`读不到或无法解析 --edits 文件 ${a.edits}：${e.message}`);
  }
  const release = a.release ? a.release.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const { editRoutes, formatEditReport, renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles } = await import('../../route/index.js');
  const r = editRoutes(design, geometry, editsDoc, { release, designPath: a.design, editsPath: a.edits });

  if (r.ok && a.out) writeOut(a.out, formatJson(r.design));
  if (r.ok && a.preview) {
    const dir = path.resolve(a.preview);
    const png = !a['no-png'];
    const previews = {};
    const boardSvg = renderRouteSvg({ design: r.design, geometry, hotspots: r.hotspots, metrics: r.metricsAfter, congestion: !!a.congestion, title: 'edit 后整板' });
    previews.board = writePreviewFiles(boardSvg, path.join(dir, 'after-board'), { png });
    const zoomTarget = a.zoom || r.zoomRect;
    if (zoomTarget) {
      const beforeZoom = renderRouteSvg({ design, geometry, metrics: r.metricsBefore, zoom: zoomTarget, congestion: !!a.congestion, title: '修改前' });
      const afterZoom = renderRouteSvg({ design: r.design, geometry, hotspots: r.hotspots, metrics: r.metricsAfter, zoom: zoomTarget, congestion: !!a.congestion, title: '修改后' });
      previews.beforeZoom = writePreviewFiles(beforeZoom, path.join(dir, 'before-zoom'), { png });
      previews.afterZoom = writePreviewFiles(afterZoom, path.join(dir, 'after-zoom'), { png });
      const inv = regionInventory(r.design, geometry, zoomTarget);
      fs.writeFileSync(path.join(dir, 'after-zoom-inventory.txt'), `${formatRegionInventory(inv)}\n`, 'utf8');
      previews.inventory = path.join(dir, 'after-zoom-inventory.txt');
    }
    r.report.previews = previews;
  }
  if (a.report) writeOut(a.report, formatJson(r.report));
  if (a.json) io.stdout(JSON.stringify(r.report, null, 2));
  else {
    const out = [formatEditReport(r.report, { wrote: r.ok && a.out ? displayPath(a.out) : null })];
    if (r.report.previews) {
      const pv = r.report.previews;
      if (pv.board) out.push(`整板预览：${displayPath(pv.board.svgPath)}${pv.board.pngPath ? ` / ${displayPath(pv.board.pngPath)}` : `（${pv.board.pngNote}）`}`);
      if (pv.beforeZoom) out.push(`修改前放大：${displayPath(pv.beforeZoom.svgPath)}${pv.beforeZoom.pngPath ? ` / ${displayPath(pv.beforeZoom.pngPath)}` : ''}`);
      if (pv.afterZoom) out.push(`修改后放大：${displayPath(pv.afterZoom.svgPath)}${pv.afterZoom.pngPath ? ` / ${displayPath(pv.afterZoom.pngPath)}` : ''}`);
    }
    io.stdout(out.join('\n'));
  }
  return r.ok ? 0 : 1;
}

async function runPreview(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'out', 'zoom', 'title', 'plan'], flags: ['json', 'congestion', 'no-png'] });
  if (!a.design || !a.geometry || !a.out) throw new InputError('wish route preview 需要 --design <d.json> --geometry <g.json> --out <输出前缀>');
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  let planDoc = null;
  if (a.plan) {
    try { planDoc = parseJson(fs.readFileSync(path.resolve(a.plan), 'utf8')); }
    catch (e) { throw new InputError(`读不到或无法解析 --plan 文件 ${a.plan}：${e.message}`); }
  }
  const { renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles, routesHash } = await import('../../route/index.js');
  const rHash = routesHash(design);
  const svgRes = renderRouteSvg({ design, geometry, plan: planDoc, zoom: a.zoom || null, congestion: !!a.congestion, title: a.title || path.basename(a.design) });
  const base = a.out.replace(/\.(svg|png)$/i, '');
  const files = writePreviewFiles(svgRes, base, { png: !a['no-png'] });
  let inv = null;
  if (a.zoom) {
    inv = regionInventory(design, geometry, a.zoom);
    fs.writeFileSync(`${base}-inventory.txt`, `${formatRegionInventory(inv)}\n`, 'utf8');
    files.inventory = `${base}-inventory.txt`;
  }
  if (a.json) io.stdout(JSON.stringify({ routesHash: rHash, ...files, ...(inv ? { inventory: inv } : {}) }, null, 2));
  else {
    io.stdout(`已生成预览（routesHash ${rHash}）：${displayPath(files.svgPath)}${files.pngPath ? ` / ${displayPath(files.pngPath)}` : `（${files.pngNote}）`}${files.inventory ? `；清单 ${displayPath(files.inventory)}` : ''}`);
  }
  return 0;
}

async function runPlanCheck(argv, io) {
  const a = parseArgs(argv, { positional: 1, values: ['design', 'geometry', 'plan'], flags: ['json'] });
  const planPath = a._[0] || a.plan;
  if (!planPath || !a.design || !a.geometry) {
    throw new InputError('wish route plan-check 需要：<route-plan.json> --design <d.json> --geometry <g.json> [--json]');
  }
  let planDoc;
  try {
    planDoc = parseJson(fs.readFileSync(path.resolve(planPath), 'utf8'));
  } catch (e) {
    throw new InputError(`读不到或无法解析规划文件 ${planPath}：${e.message}`);
  }
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  const { checkRoutePlan, formatPlanCheck } = await import('../../route/index.js');
  const res = checkRoutePlan(planDoc, design, geometry);
  const payload = {
    plan: displayPath(path.resolve(planPath)),
    ok: res.ok,
    validInput: res.validInput,
    errors: res.errors,
    conflicts: res.conflicts,
    warnings: res.warnings
  };
  if (a.json) io.stdout(JSON.stringify(payload, null, 2));
  else io.stdout(formatPlanCheck(res, displayPath(path.resolve(planPath))));
  if (!res.validInput) return 2;
  return res.ok ? 0 : 1;
}

async function runReview(argv, io) {
  const action = argv[0];
  const rest = argv.slice(1);
  const mod = await import('../../route/index.js');

  if (action === 'start') {
    const a = parseArgs(rest, {
      values: ['design', 'geometry', 'dir', 'work', 'place', 'from', 'plan', 'variants', 'max-rounds', 'concurrency'],
      flags: ['tool','keep', 'strip-tracks', 'json', 'no-png']
    });
    const { MAX_VARIANTS } = await import('../../route/index.js');
    const variants = a.variants !== undefined ? Math.round(num(a.variants, 'variants', 1, MAX_VARIANTS)) : undefined;
    const maxRounds = a['max-rounds'] !== undefined ? Math.round(num(a['max-rounds'], 'max-rounds', 1, 50)) : undefined;
    const concurrency = a.concurrency !== undefined ? Math.round(num(a.concurrency, 'concurrency', 1, 64)) : undefined;
    if (a.place) {
      if (a.design || a.geometry || a.work || a.dir || a.keep) throw new InputError('--place 不能和 --design、--geometry、--work、--dir、--keep 合用');
      const { assemble } = await import('../../exam/run.js');
      const { load, read } = await import('../../exam/pack.js');
      try {
        const dir = path.join(a.place,'review');
        const { ROUTES, refreshRoutes } = await import('../../stages/revise.js');
        // 改图后沿用的走线：新件压住的、旧件挪走的网络先去掉，再补线。
        if (a.from && path.resolve(a.from)===path.resolve(a.place,ROUTES)) {
          const dropped=refreshRoutes(a.place);
          if (dropped.length) (a.json?io.stderr:io.stdout)('摆放和改图时不同，这些网络的旧线不再合适，已去掉并重布：'+dropped.join('、'));
        }
        const data=load(a.place);
        const {design,geometry}=assemble(data,read(path.join(a.place,'placement.json')));
        design.meta.wishboard.trunks=boardTrunks(a.place);
        const {placeRoutes}=await import('../../route/review.js');
        const {resolveDefaultMultiVariants}=await import('../../route/params.js');
        const res=await placeRoutes({dir,design,geometry,variants:variants ?? resolveDefaultMultiVariants(),concurrency,plan:boardPlan(a.place,a.plan?read(a.plan):null),
          routes:a.from?read(a.from):undefined,tool:a.tool||!a.from,png:!a['no-png'],nets:new Set(data.nets.map(n=>n.网络))});
        io.stdout(a.json?JSON.stringify(res):res.text);
        return 0;
      } catch (e) { throw new InputError(e.message); }
    }
    if (a.from || a.tool) throw new InputError('--from 和 --tool 需要 --place');
    const res = await mod.reviewStart({
      dir: a.dir || null,
      work: a.work || null,
      design: a.design || null,
      geometry: a.geometry || null,
      plan: a.plan || null,
      variants,
      concurrency,
      maxRounds,
      keep: a.keep ? true : undefined,
      stripTracks: !!a['strip-tracks'],
      noPng: !!a['no-png']
    });
    if (a.json) io.stdout(JSON.stringify({ ok: res.ok, reviewDir: displayPath(res.reviewDir), review: res.review }, null, 2));
    else io.stdout(mod.formatReviewStart(res, assist(path.join(a.work || a.dir, 'ui'))));
    return 0;
  }

  if (action === 'show') {
    const a = parseArgs(rest, {
      values: ['dir', 'work', 'version', 'zoom'],
      flags: ['congestion', 'json', 'no-png']
    });
    const lock = path.join(mod.resolveReviewDir(a).reviewDir, 'review.json');
    const res = await locked(lock, () => mod.reviewShow({
      dir: a.dir || null,
      work: a.work || null,
      version: a.version || null,
      zoom: a.zoom || null,
      congestion: !!a.congestion,
      noPng: !!a['no-png']
    }));
    if (a.json) {
      io.stdout(JSON.stringify({
        ok: true,
        version: res.version,
        current: res.review.current,
        routesHash: res.routesHash,
        roundsUsed: res.review.roundsUsed,
        maxRounds: res.review.maxRounds,
        preview: res.preview,
        hotspots: res.hotspots.hotspots,
        alternatives: res.review.alternatives.map((id) => res.review.versions[id])
      }, null, 2));
    } else {
      io.stdout(mod.formatReviewShow(res, assist(path.join(a.work || a.dir, 'ui'))));
    }
    return 0;
  }

  if (action === 'try') {
    const a = parseArgs(rest, {
      values: ['dir', 'work', 'goal', 'edits', 'plan', 'only', 'from', 'release', 'request', 'issue', 'moves'],
      flags: ['json', 'no-png']
    });
    const res = await mod.reviewTry({
      dir: a.dir || null,
      work: a.work || null,
      request: a.request, issue: a.issue, moves: a.moves,
      goal: a.goal || '',
      edits: a.edits || null,
      plan: a.plan || null,
      only: a.only || null,
      from: a.from || null,
      release: a.release || null,
      noPng: !!a['no-png']
    });
    if (a.json) {
      io.stdout(JSON.stringify({
        ok: res.ok,
        rejected: res.rejected,
        consumedRound: res.consumedRound,
        ...(a.request ? { request:a.request, issue:Number(a.issue), from:res.from, moveReport:res.moveReport, disconnected:res.disconnected } : {}),
        version: res.version || null,
        current: res.review.current,
        autoAdopted: !!res.autoAdopted,
        roundsUsed: res.review.roundsUsed,
        maxRounds: res.review.maxRounds,
        cmpFrom: res.cmpFrom || null,
        cmpBase: res.cmpBase || null,
        failures: res.failures || null,
        beforePreview: res.beforePreview || null,
        afterPreview: res.afterPreview || null
      }, null, 2));
    } else {
      io.stdout(mod.formatReviewTry(res, assist(path.join(a.work || a.dir, 'ui'))));
    }
    return res.ok ? 0 : 1;
  }

  if (action === 'pick') {
    const a = parseArgs(rest, {
      positional: 1,
      values: ['dir', 'work', 'version', 'reason'],
      flags: ['json']
    });
    const version = a._[0] || a.version;
    const lock = path.join(mod.resolveReviewDir(a).reviewDir, 'review.json');
    const res = await locked(lock, () => mod.reviewPick({
      dir: a.dir || null,
      work: a.work || null,
      version,
      reason: a.reason || ''
    }));
    if (a.json) {
      io.stdout(JSON.stringify({
        ok: true,
        version: res.version,
        reason: res.reason,
        worseNotice: res.worseNotice,
        cmpBase: res.cmpBase
      }, null, 2));
    } else {
      io.stdout(mod.formatReviewPick(res));
    }
    return 0;
  }

  if (action === 'done') {
    const a = parseArgs(rest, {
      values: ['dir', 'work', 'reason'],
      flags: ['json']
    });
    const res = await mod.reviewDone({
      dir: a.dir || null,
      work: a.work || null,
      reason: a.reason || ''
    });
    if (a.json) {
      io.stdout(JSON.stringify({
        ok: true,
        finalVersion: res.finalVersion,
        routesHash: res.routesHash,
        finalPath: displayPath(res.finalPath),
        reportPath: displayPath(res.reportPath),
        worseNotice: res.worseNotice,
        pipelineSync: res.pipelineSync || null
      }, null, 2));
    } else {
      io.stdout(mod.formatReviewDone(res));
    }
    return 0;
  }

  throw new InputError('wish route review 需要子命令：start | show | try | pick | done（详见 docs/route-review.md）');
}

async function routeCmd(argv, io) {
  const sub = argv[0];
  if (sub === 'lock' || sub === 'unlock') {
    const a = parseArgs(argv.slice(1),{values:['place','net']});
    if (!a.place || !a.net) throw new InputError('需要 --place <板目录> --net <网络名>');
    try { setLock(a.place,a.net,sub==='lock'); }
    catch (e) { throw new InputError(e.message); }
    io.stdout(a.net+(sub==='lock'?' 已锁定':' 已解锁'));
    return 0;
  }
  if (sub === 'compare') return runCompare(argv.slice(1), io);
  if (sub === 'edit') return runEdit(argv.slice(1), io);
  if (sub === 'hotspots') return runHotspots(argv.slice(1), io);
  if (sub === 'preview') return runPreview(argv.slice(1), io);
  if (sub === 'plan-check') return runPlanCheck(argv.slice(1), io);
  if (sub === 'review') return runReview(argv.slice(1), io);

  const a = parseArgs(argv, {
    values: ['design', 'geometry', 'out', 'plan', 'only', 'nets', 'release', 'grid', 'max-ripup', 'variants', 'concurrency', 'report', 'explain', 'sketch', 'preview', 'zoom'],
    flags: ['strip-tracks', 'json', 'no-fanout', 'no-stitch', 'congestion', 'no-png']
  });
  if (!a.design || !a.geometry) throw new InputError('wish route 需要 --design <design.json> 和 --geometry <geometry.json>');
  if (a.sketch && !a.explain) throw new InputError('--sketch 需要配合 --explain <网络名> 使用');
  for (const k of ['out', 'report']) {
    if (a[k] && [a.design, a.geometry].some((f) => path.resolve(f) === path.resolve(a[k]))) throw new InputError(`--${k} 不能和输入文件相同（wish route 不修改输入）`);
  }
  const params = {};
  if (a.grid !== undefined) params.grid = num(a.grid, 'grid', 1, 50);
  if (a['max-ripup'] !== undefined) params.maxRipup = Math.round(num(a['max-ripup'], 'max-ripup', 0, 1000));
  const { MAX_VARIANTS } = await import('../../route/index.js');
  const variants = a.variants !== undefined ? Math.round(num(a.variants, 'variants', 1, MAX_VARIANTS)) : 1;
  const concurrency = a.concurrency !== undefined ? Math.round(num(a.concurrency, 'concurrency', 1, 64)) : undefined;
  const nets = a.nets ? a.nets.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const release = a.release ? a.release.split(',').map((s) => s.trim()).filter(Boolean) : [];
  let planDoc = null;
  if (a.plan) {
    try { planDoc = parseJson(fs.readFileSync(path.resolve(a.plan), 'utf8')); }
    catch (e) { throw new InputError(`读不到或无法解析 --plan 文件 ${a.plan}：${e.message}`); }
  }
  const design = loadDesign(a.design);
  const geometry = loadGeometry(a.geometry);
  const { routeDesign, routeVariants, formatRoute, formatExplain, renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles } = await import('../../route/index.js');
  const wb = design.meta && design.meta.wishboard;
  const parent = path.dirname(path.resolve(a.design));
  if (wb?.trunks) {
    const root = path.basename(path.dirname(parent))==='review' ? path.dirname(path.dirname(parent)) : parent;
    planDoc = boardPlan(root,planDoc);
  }
  const routeOpts = {
    stripTracks: !!a['strip-tracks'], nets, release, plan: planDoc, only: a.only || null,
    params, fanout: !a['no-fanout'], stitch: !a['no-stitch'],
    explain: a.explain || null, sketch: a.sketch || null,
    floorplan: wb && wb.floorplan && wb.floorplan.blocks ? wb.floorplan : null, context: 'standalone'
  };
  const r = variants > 1
    ? await routeVariants(design, geometry, { ...routeOpts, variants, concurrency })
    : routeDesign(design, geometry, routeOpts);
  if (a.out) writeOut(a.out, r.report.localReroute?.rolledBack ? fs.readFileSync(a.design) : formatJson(r.design));
  if (a.preview) {
    const dir = path.resolve(a.preview);
    const png = !a['no-png'];
    const previews = {};
    const boardSvg = renderRouteSvg({ design: r.design, geometry, plan: planDoc, congestion: !!a.congestion, title: path.basename(a.out || a.design) });
    previews.board = writePreviewFiles(boardSvg, path.join(dir, 'board'), { png });
    if (a.zoom) {
      const zoomSvg = renderRouteSvg({ design: r.design, geometry, plan: planDoc, zoom: a.zoom, congestion: !!a.congestion, title: path.basename(a.out || a.design) });
      previews.zoom = writePreviewFiles(zoomSvg, path.join(dir, 'zoom'), { png });
      const inv = regionInventory(r.design, geometry, a.zoom);
      fs.writeFileSync(path.join(dir, 'zoom-inventory.txt'), `${formatRegionInventory(inv)}\n`, 'utf8');
      previews.inventory = path.join(dir, 'zoom-inventory.txt');
    }
    r.report.previews = previews;
  }
  if (a.report) writeOut(a.report, formatJson(r.report));
  if (a.json) io.stdout(JSON.stringify(r.report, null, 2));
  else {
    const out = [formatRoute(r.report, { wrote: a.out ? displayPath(a.out) : null, reportPath: a.report ? displayPath(a.report) : null }) + (a.out ? '' : '\n（没有 --out：只报告，不写文件）')];
    if (r.report.explain) out.push('', formatExplain(r.report.explain));
    if (r.report.previews && r.report.previews.board) {
      const pv = r.report.previews.board;
      out.push(`预览：${displayPath(pv.svgPath)}${pv.pngPath ? ` / ${displayPath(pv.pngPath)}` : `（${pv.pngNote}）`}`);
    }
    io.stdout(out.join('\n'));
  }
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'route',
  order: 8,
  summary: '离线布线器与改线工具：多方案布线、review 复查回路、plan-check、compare、hotspots、edit、preview',
  usage: [
    'node bin/wish.js route --design <d.json> --geometry <g.json> [--variants 1..6] [--plan <p.json>] [--only <网络或区域>] [--out <routed.json>] [--strip-tracks]',
    'node bin/wish.js route lock|unlock --place <板目录> --net <网络名>',
    'node bin/wish.js route review start --place <板目录> [--from AI走线.json] [--tool] [--variants N]',
    'node bin/wish.js route review <start|show|try|pick|done> (--dir <目录> | --work <工作目录>) [...]',
    'node bin/wish.js route plan-check <route-plan.json> --design <d.json> --geometry <g.json> [--json]',
    'node bin/wish.js route compare <a.json> <b.json> [--geometry <g.json>] [--json]',
    'node bin/wish.js route hotspots --design <d.json> --geometry <g.json> [--kind <类别>] [--top 10] [--preview <dir>] [--zoom @C3:F4]',
    'node bin/wish.js route edit --design <d.json> --geometry <g.json> --edits <edits.json> --out <new.json> [--release A,B] [--preview <dir>]'
  ],
  options: [
    'review try --request rN --issue N (--moves <文件> | --edits <文件> | --plan <文件>)  只送审，不采用',
    '--variants 1..6 / --out / --plan / --only  多方案并行布线、输出设计、规划与局部重布',
    '--strip-tracks / --release A,B / --nets / --grid / --no-fanout / --no-stitch  布线与保护选项',
    '--explain 网络 [--sketch "..."] / --preview 目录 [--zoom 区域] [--no-png] / --report / --json'
  ],
  examples: ['node bin/wish.js route --design runs/2026-12-06_opus-5.5_555/design/design.json --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json'],
  notes: [
    '详见 docs/route.md、docs/route-review.md、docs/route-plan.md、docs/route-edit.md。'
  ],
  exit: '0 全部布通；1 有网络布不通或 edit/plan-check 冲突；2 输入错误',
  run: routeCmd
};
