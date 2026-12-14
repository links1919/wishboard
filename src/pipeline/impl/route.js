// 第 7 步 route（任务 03c + 04d2 + 04e 第 5 节）：
//   - L1（工具）：不变，单方案自动布线，不复查；
//   - L2（工具）：多方案布线，布通即通过；复查可选（wish route review start --work <w>）；
//   - L3（模型 + 工具）：routes.json 可不写；先多方案布线，再要求模型看图（review show）并执行 review done --reason 才通过。
// 改过的走线不冲掉（第 5.1 节）：
//   - review done --work 写回 routes.json 与输入哈希；
//   - 再次运行第 7 步时，若输入哈希与 routes 内容均未变，直接恢复该版本复核 DRC 与连通性，不重布，design.json 逐字节不变；
//   - 若输入变了（例如改了 floorplan.json），重布：来源为 model 且在新布局下仍合法的走线/过孔保留，不合法的去掉并逐条说明，其余修改作废并提示重新复查。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { issue } from '../issues.js';
import { readJsonFile, fileHash } from '../files.js';
import { loadState, saveState } from '../state.js';
import { writeWorkJson, composeWork, boardFor } from '../work.js';
import { connectivity, runDrcLite } from '../../drc-lite/check.js';
import { validateWith } from '../../schema/index.js';
import { routeDesign, setPath } from '../../route/router.js';
import { routeVariantsSync } from '../../route/variants.js';
import { ROUTER_VERSION, resolveParams, resolveDefaultMultiVariants } from '../../route/params.js';
import { Space } from '../../route/space.js';
import { checkRoutePlan } from '../../route/plan.js';
import { REASON_CN } from '../../route/report.js';
import { resolveProvenance, routesHash, trackFingerprint, viaFingerprint } from '../../route/provenance.js';
import { placementHint, computeRouteInputHash, initReviewFromRouted, REVIEW_DEFAULTS } from '../../route/review.js';
import { formatJson } from '../../util/json.js';
import { expandWork } from './expand.js';

const sha256 = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

export function routesContentHash(routes) {
  return sha256({
    tracks: (routes && routes.tracks) || [],
    vias: (routes && routes.vias) || [],
    teardrops: (routes && routes.teardrops) || []
  }).slice(0, 24);
}

function connIssues(design, geometry, fix) {
  const c = connectivity(design, geometry);
  const issues = c.nets.filter((n) => !n.connected).map((n) => issue('RTE-C01', 'error', `网络 ${n.net}`,
    `没有完全连通，分成 ${n.groups} 组：${n.islands.map((g) => g.join(' ')).join(' ｜ ')}`, fix));
  return { issues, notes: [`连通性：${c.nets.length} 个网络，未连通 ${c.unconnected.length} 个`, ...c.notes] };
}

/** 失败诊断 → 一条 RTE-R01。选项原样写进“修改”，wish next 的卡片也照抄成选择题。 */
export function failureIssue(f) {
  const where = `网络 ${f.net}`;
  const block = f.blockages.map((b) => b.text).join('；');
  const msg = `布不通（${REASON_CN[f.reason] || f.reason}）：${f.islands.join(' ↔ ')}${block ? `。卡点：${block}` : ''}`;
  const fix = `选一个：${f.options.map((o) => `${o.id}. ${o.text}`).join('；')}`;
  return issue('RTE-R01', 'error', where, msg, fix);
}

/** 工具走线 → routes.json 的条目（端点写板坐标）。 */
export function autoRoutes(r) {
  const teardrops = (r.autoTeardrops || []).map((t) => ({ ...t, auto: true }));
  return {
    tracks: r.autoTracks.map((t) => ({ net: t.net, layer: t.layer, width: t.width, from: t.points[0], to: t.points[t.points.length - 1], ...(t.points.length > 2 ? { via: t.points.slice(1, -1) } : {}), auto: true })),
    vias: r.autoVias.map((v) => ({ net: v.net, at: v.at, diameter: v.diameter, drill: v.drill, auto: true })),
    ...(teardrops.length ? { teardrops } : {})
  };
}

/**
 * 清理死头之后，把结果写进布线报告：每个剪掉的死头、T 形接头和泪滴声明清理前后的数量。
 * 报告里的 stats.tees / teardrops 是布线器在清理之前数的，这里改成最终板上的数字。
 */
export function writeTrimReport(report, design, trim) {
  if (!trim) return;
  report.trim = { deadEnds: trim.deadEnds, trimmed: trim.trimmed, skipped: trim.skipped, tees: trim.tees, teardrops: trim.teardrops };
  report.stats.tees = trim.tees.after;
  report.stats.teardrops = trim.teardrops.after;
  report.teardrops = (design.meta.layout && design.meta.layout.teardrops) || [];
}

/** 计算工作目录当前的布线前输入哈希（不含 routes.json 的自动条目；布线器版本与方案数只记录不参与比较，审核意见第 3.1 节）。 */
export function computeWorkInputHash(workDir, { level, planDoc = null, state = null, ex0 = null } = {}) {
  const st = state || loadState(workDir);
  const lv = level || st.level;
  const ctx0 = { work: workDir, level: lv, state: st };
  const baseEx = ex0 || expandWork(ctx0, { routes: { version: 1, tracks: [], vias: [] }, stitch: false, write: false });
  if (!baseEx.ok) return null;
  return computeRouteInputHash({
    preRouteDesign: baseEx.expanded.design,
    geometry: baseEx.expanded.geometry,
    planDoc: planDoc || null
  });
}

/**
 * 把 wish route review done --work 采用的最终版写回流水线工作目录：
 *   - 同步 route-plan.json（若采用版本使用了规划）；
 *   - 写回 routes.json（带来源标记与 review 输入哈希）；
 *   - 写回 design.json、geometry.json 与 review/adopted-design.json 快照。
 */
export function applyReviewToPipelineWork(workDir, { review, finalId, finalDesign, geometry, finalPlanDoc = null, reason, worseNotice = null }) {
  const state = loadState(workDir);
  const level = (review && review.level) || state.level;
  const variants = (review && review.input && review.input.variants) || (level === 'L1' ? 1 : resolveDefaultMultiVariants());

  // 1. 若采用版本使用了规划，同步 <work>/route-plan.json
  const planFile = path.join(workDir, 'route-plan.json');
  let syncedPlan = false;
  let effectivePlanDoc = null;
  if (finalPlanDoc) {
    const newPlanText = formatJson(finalPlanDoc);
    const prevPlanText = fs.existsSync(planFile) ? fs.readFileSync(planFile, 'utf8') : null;
    if (prevPlanText !== newPlanText) {
      fs.writeFileSync(planFile, newPlanText, 'utf8');
      syncedPlan = true;
    }
    effectivePlanDoc = finalPlanDoc;
  } else if (fs.existsSync(planFile)) {
    const pr = readJsonFile(planFile);
    if (pr.ok) effectivePlanDoc = pr.data;
  }

  // 2. 计算同步规划后的布线前输入哈希，并提取块内固定走线/过孔集合
  const ctx0 = { work: workDir, level, state };
  const ex0 = expandWork(ctx0, { routes: { version: 1, tracks: [], vias: [] }, stitch: false, write: false });
  if (!ex0.ok) throw new Error(`写回流水线失败：无法展开当前布局（${ex0.issues.map((i) => i.msg).join('；')}）`);
  const inputHash = computeWorkInputHash(workDir, { level, planDoc: effectivePlanDoc, variants, state, ex0 });

  const blockTrackFps = new Set(
    ((finalDesign.meta && finalDesign.meta.wishboard && finalDesign.meta.wishboard.blockTracks) || [])
      .map((x) => x && x.fp)
      .filter(Boolean)
  );
  // 若 blockTracks 缺失（旧设计），退回用 ex0 的块内走线指纹集合
  if (!blockTrackFps.size) {
    for (const bt of (ex0.expanded.design.pcb && ex0.expanded.design.pcb.tracks) || []) {
      blockTrackFps.add(trackFingerprint(bt));
    }
  }
  const blockViaCounts = new Map();
  for (const bv of (ex0.expanded.design.pcb && ex0.expanded.design.pcb.vias) || []) {
    const fp = viaFingerprint(bv);
    blockViaCounts.set(fp, (blockViaCounts.get(fp) || 0) + 1);
  }

  const prov = resolveProvenance(finalDesign);
  const stitchSet = new Set(
    (finalDesign.meta && finalDesign.meta.wishboard && finalDesign.meta.wishboard.routing
      && finalDesign.meta.wishboard.routing.auto && Array.isArray(finalDesign.meta.wishboard.routing.auto.stitchVias))
      ? finalDesign.meta.wishboard.routing.auto.stitchVias
      : []
  );
  const viaPosKey = (v) => `${Math.round(v.at[0] * 100)},${Math.round(v.at[1] * 100)}`;

  const routeTracks = [];
  const usedBlockTracks = new Set();
  for (let i = 0; i < (finalDesign.pcb.tracks || []).length; i += 1) {
    const t = finalDesign.pcb.tracks[i];
    const fp = trackFingerprint(t);
    if (blockTrackFps.has(fp) && !usedBlockTracks.has(fp)) {
      usedBlockTracks.add(fp);
      continue;
    }
    const src = prov.tracks[i] || 'tool';
    const pts = t.points || [];
    if (pts.length < 2) continue;
    routeTracks.push({
      net: t.net,
      layer: t.layer,
      width: t.width,
      from: pts[0],
      to: pts[pts.length - 1],
      ...(pts.length > 2 ? { via: pts.slice(1, -1) } : {}),
      ...(src === 'tool' ? { auto: true } : {}),
      source: src
    });
  }

  const routeVias = [];
  for (let i = 0; i < (finalDesign.pcb.vias || []).length; i += 1) {
    const v = finalDesign.pcb.vias[i];
    const fp = viaFingerprint(v);
    const remBlock = blockViaCounts.get(fp) || 0;
    if (remBlock > 0) {
      blockViaCounts.set(fp, remBlock - 1);
      continue;
    }
    const src = prov.vias[i] || 'tool';
    const isStitch = stitchSet.has(viaPosKey(v));
    const kind = isStitch ? 'stitch' : (v.net === 'GND' ? 'fanout' : 'route');
    routeVias.push({
      net: v.net,
      at: v.at,
      diameter: v.diameter,
      drill: v.drill,
      ...(src === 'tool' ? { auto: true } : {}),
      source: src,
      kind
    });
  }

  const routeTeardrops = ((finalDesign.meta && finalDesign.meta.layout && finalDesign.meta.layout.teardrops) || [])
    .filter((td) => td && td.net && Array.isArray(td.at) && td.trunkWidth && td.branchWidth)
    .map((td) => ({
      at: td.at,
      net: td.net,
      layer: td.layer,
      trunkWidth: td.trunkWidth,
      branchWidth: td.branchWidth,
      ...(td.note ? { note: td.note } : {}),
      auto: true
    }));

  const contentHash = routesContentHash({ tracks: routeTracks, vias: routeVias, teardrops: routeTeardrops });
  const designHash = routesHash(finalDesign);
  const adoptedSnapText = formatJson(finalDesign);
  const adoptedSnapshotSha256 = crypto.createHash('sha256').update(adoptedSnapText, 'utf8').digest('hex');
  const routesDoc = {
    version: 1,
    tracks: routeTracks,
    vias: routeVias,
    ...(routeTeardrops.length ? { teardrops: routeTeardrops } : {}),
    review: {
      inputHash,
      routesContentHash: contentHash,
      designRoutesHash: designHash,
      adoptedSnapshotSha256,
      version: finalId,
      reason,
      planHash: effectivePlanDoc ? sha256(effectivePlanDoc).slice(0, 24) : null,
      routerVersion: ROUTER_VERSION,
      variants,
      worseThanBase: worseNotice || null,
      adoptedAt: new Date().toISOString()
    }
  };

  writeWorkJson(workDir, 'routes.json', routesDoc);
  fs.writeFileSync(path.join(workDir, 'design.json'), adoptedSnapText, 'utf8');
  writeWorkJson(workDir, 'geometry.json', geometry);
  fs.mkdirSync(path.join(workDir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'review', 'adopted-design.json'), adoptedSnapText, 'utf8');

  // design.json / geometry.json 由第 7 步复查合法更新，同步它们在 state.files 里的哈希免得 reconcile 误退回第 4 步 compose；
  // 保留 state.files['routes.json'] 旧哈希（触发从第 7 步 route 复核）且不动 state.verified（已校验按现有规则失效）。
  if (fs.existsSync(path.join(workDir, 'state.json'))) {
    try {
      const st = loadState(workDir);
      let touched = false;
      for (const f of ['design.json', 'geometry.json']) {
        if (st.files && st.files[f]) {
          const nh = fileHash(path.join(workDir, f));
          if (nh && st.files[f].hash !== nh) {
            st.files[f] = { ...st.files[f], hash: nh };
            touched = true;
          }
        }
      }
      if (touched) saveState(workDir, st);
    } catch { /* ignore */ }
  }

  return {
    inputHash,
    routesContentHash: contentHash,
    designRoutesHash: designHash,
    syncedPlan
  };
}

/** 校验并筛出输入变化后仍合法的模型走线与过孔（任务 04e 第 5.1 节）。 */
function filterLegalModelRoutes(modelTracks, modelVias, preDesign, geometry) {
  const anchors = (preDesign.meta && preDesign.meta.wishboard && preDesign.meta.wishboard.anchors) || {};
  const S = new Space(preDesign, geometry, resolveParams());
  const W = preDesign.board.width;
  const H = preDesign.board.height;
  const resolveEnd = (e) => {
    if (Array.isArray(e) && e.length === 2 && e.every(Number.isFinite)) return e;
    if (typeof e === 'string' && anchors[e]) return anchors[e];
    return null;
  };
  const inBoard = (p, w) => p[0] >= w / 2 && p[0] <= W - w / 2 && p[1] >= w / 2 && p[1] <= H - w / 2;

  const keptTracks = [];
  const droppedNotes = [];
  for (const t of modelTracks) {
    const a = resolveEnd(t.from);
    const b = resolveEnd(t.to);
    if (!a || !b) {
      droppedNotes.push(`去掉不合法的模型走线 ${t.net}（层 ${t.layer}）：端点 ${!a ? t.from : t.to} 在新布局中不存在`);
      continue;
    }
    const pts = [a, ...(t.via || []), b];
    let badReason = null;
    for (let i = 0; i < pts.length; i += 1) {
      if (!inBoard(pts[i], t.width)) {
        badReason = `端点 (${pts[i].join(', ')}) 超出板框范围`;
        break;
      }
      if (i > 0) {
        const hits = S.check(t.net, t.layer, pts[i - 1], pts[i], t.width);
        if (hits && hits.length) {
          const hit = hits[0];
          const obs = hit.obstacle || {};
          badReason = hit.kind === 'edge'
            ? `距板边不足（${Math.round((hit.distance || 0) * 10) / 10} mil）`
            : `与 ${obs.id || obs.kind || '障碍'}${obs.net ? `(${obs.net})` : ''} 间距不足`;
          break;
        }
      }
    }
    if (badReason) {
      droppedNotes.push(`去掉不合法的模型走线 ${t.net}（层 ${t.layer}，${JSON.stringify(t.from)}→${JSON.stringify(t.to)}）：${badReason}`);
      continue;
    }
    keptTracks.push(t);
    S.commit(t.net, { tracks: [{ layer: t.layer, width: t.width, points: pts }], vias: [] });
  }

  const keptVias = [];
  for (const v of modelVias) {
    const dia = Number(v.diameter) || 24;
    const drill = Number(v.drill) || 12;
    let badReason = null;
    if (!inBoard(v.at, dia)) {
      badReason = `位置 (${v.at.join(', ')}) 超出板框范围`;
    } else {
      const hits = S.checkVia(v.net, v.at);
      if (hits && hits.length) {
        const hit = hits[0];
        const obs = hit.obstacle || {};
        badReason = hit.kind === 'edge'
          ? `距板边不足（${Math.round((hit.distance || 0) * 10) / 10} mil）`
          : `与 ${obs.id || obs.kind || '障碍'}${obs.net ? `(${obs.net})` : ''} 间距不足`;
      }
    }
    if (badReason) {
      droppedNotes.push(`去掉不合法的模型过孔 ${v.net}（${v.at.join(', ')}）：${badReason}`);
      continue;
    }
    keptVias.push(v);
    S.commit(v.net, { tracks: [], vias: [{ at: v.at, diameter: dia, drill }] });
  }

  return { keptTracks, keptVias, droppedNotes };
}

/** 读 routes.json，返回完整数据与非自动条目。L3 不再强制要求事先写 routes.json（任务 04e 第 5.2 节）。 */
function loadPipelineRoutes(ctx) {
  const file = path.join(ctx.work, 'routes.json');
  if (!fs.existsSync(file)) {
    if (ctx.level === 'L1') {
      const w = composeWork(ctx);
      if (w.composed) {
        const b = boardFor(w.blocksDoc);
        if (b.board && b.board.routes) {
          const tracks = (b.board.routes.tracks || []).filter((t) => !t.auto);
          const vias = (b.board.routes.vias || []).filter((v) => !v.auto);
          const teardrops = (b.board.routes.teardrops || []).filter((t) => !t.auto);
          return { issues: [], raw: null, routes: { version: 1, tracks, vias, ...(teardrops.length ? { teardrops } : {}) }, model: tracks.length + vias.length };
        }
      }
    }
    return { issues: [], raw: null, routes: { version: 1, tracks: [], vias: [] }, model: 0 };
  }
  const r = readJsonFile(file);
  if (!r.ok) {
    return {
      issues: [issue('RTE-F01', 'error', 'routes.json', r.parse ? `不是合法的 JSON（第 ${r.parse.line} 行第 ${r.parse.col} 列：${r.parse.msg}）` : '读不到 routes.json', ctx.level === 'L3' ? '改成合法的 JSON，或删掉 routes.json 让工具从头布线' : `删掉 routes.json 再运行 check（${ctx.level} 的 routes.json 由工具生成）`)]
    };
  }
  const errs = validateWith('routes', r.data);
  if (errs.length) {
    return { issues: errs.map((e) => issue('RTE-S01', 'error', `routes.json → ${e.path || '（根）'}`, e.msg, e.fix || '照 wish schema routes 改')) };
  }
  const tracks = r.data.tracks.filter((t) => !t.auto);
  const vias = (r.data.vias || []).filter((v) => !v.auto);
  const teardrops = (r.data.teardrops || []).filter((t) => !t.auto);
  return {
    issues: [],
    raw: r.data,
    routes: { version: 1, tracks, vias, ...(teardrops.length ? { teardrops } : {}) },
    model: tracks.length + vias.length
  };
}

function routeWithTool(ctx) {
  const m = loadPipelineRoutes(ctx);
  if (m.issues.length) return { ok: false, issues: m.issues };

  // 0. 读可选 route-plan.json
  const planFile = path.join(ctx.work, 'route-plan.json');
  let planDoc = null;
  if (fs.existsSync(planFile)) {
    const pr = readJsonFile(planFile);
    if (!pr.ok) {
      return { ok: false, issues: [issue('RTE-P01', 'error', 'route-plan.json', pr.parse ? `不是合法的 JSON（第 ${pr.parse.line} 行第 ${pr.parse.col} 列：${pr.parse.msg}）` : '读不到 route-plan.json', '照 wish schema route-plan 改成合法 JSON，并用 wish route plan-check 校验')] };
    }
    planDoc = pr.data;
  }

  // 各档位的多方案设置：L1 固定 1 方案；L2 / L3 使用 resolveDefaultMultiVariants()（默认 6，可由 WISH_ROUTE_VARIANTS 或 ctx.variants 覆盖）
  const variants = ctx.level === 'L1'
    ? 1
    : (ctx.variants !== undefined ? ctx.variants : resolveDefaultMultiVariants());

  // 1. 计算布线前展开基线与输入哈希
  const ex0 = expandWork(ctx, { routes: { version: 1, tracks: [], vias: [] }, stitch: false, write: false });
  if (!ex0.ok) return { ok: false, issues: ex0.issues, notes: ex0.notes };
  const currentInputHash = computeWorkInputHash(ctx.work, {
    level: ctx.level,
    planDoc,
    variants,
    state: ctx.state,
    ex0
  });

  // 2. 若 routes.json 带复查采用元数据，检查输入哈希是否一致（任务 04e 第 5.1 节 + 审核意见第 3 节）
  const revMeta = m.raw && m.raw.review ? m.raw.review : null;
  if (revMeta && revMeta.inputHash === currentInputHash && routesContentHash(m.raw) === revMeta.routesContentHash) {
    const designFile = path.join(ctx.work, 'design.json');
    const geomFile = path.join(ctx.work, 'geometry.json');
    const adoptedSnap = path.join(ctx.work, 'review', 'adopted-design.json');
    const sha256Str = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    let design = null;
    const restoreNotes = [];
    if (fs.existsSync(designFile)) {
      const rawDesign = fs.readFileSync(designFile, 'utf8');
      const snapMatch = !revMeta.adoptedSnapshotSha256 || sha256Str(rawDesign) === revMeta.adoptedSnapshotSha256;
      if (snapMatch) {
        try {
          const parsed = JSON.parse(rawDesign);
          if (routesHash(parsed) === revMeta.designRoutesHash) {
            design = parsed; // 保持 design.json 逐字节不动
          }
        } catch { /* ignore */ }
      }
    }
    if (!design && fs.existsSync(adoptedSnap)) {
      const rawSnap = fs.readFileSync(adoptedSnap, 'utf8');
      const expectedSha = revMeta.adoptedSnapshotSha256;
      if (expectedSha && sha256Str(rawSnap) === expectedSha) {
        try {
          const parsed = JSON.parse(rawSnap);
          if (routesHash(parsed) === revMeta.designRoutesHash) {
            fs.writeFileSync(designFile, rawSnap, 'utf8');
            design = parsed;
          }
        } catch { /* ignore */ }
      } else {
        restoreNotes.push('review/adopted-design.json 完整内容哈希校验不通过，已忽略快照并从 routes.json 重新展开');
      }
    }
    if (!design) {
      const exRestore = expandWork(ctx, { routes: m.raw, stitch: false, trim: true, write: false, composed: ex0.composed });
      if (!exRestore.ok) return { ok: false, issues: exRestore.issues, notes: [...restoreNotes, ...exRestore.notes] };
      design = exRestore.expanded.design;
      writeWorkJson(ctx.work, 'design.json', design);
    }
    let geometry = ex0.expanded.geometry;
    if (fs.existsSync(geomFile)) {
      const gRead = readJsonFile(geomFile);
      if (gRead.ok) geometry = gRead.data;
    } else {
      writeWorkJson(ctx.work, 'geometry.json', geometry);
    }

    const drc = runDrcLite(design, geometry);
    const drcIssues = drc.errors.slice(0, 10).map((e) => issue('RTE-D01', 'error', e.a || '走线', `drc-lite：${e.text}`, '用 wish route review 修改冲突走线，或删掉 routes.json 重布'));
    const c = connIssues(design, geometry, '用 wish route review 补连未连通网络，或删掉 routes.json 重布');
    const notes = [
      ...restoreNotes,
      `已恢复复查采用的版本 ${revMeta.version}（输入哈希 ${currentInputHash} 未变，跳过重布，design.json 逐字节不变）`,
      ...(revMeta.worseThanBase ? [`⚠ ${revMeta.worseThanBase}`] : []),
      `复查理由：${revMeta.reason}`,
      ...c.notes
    ];
    return { ok: !drcIssues.length && !c.issues.length, issues: [...drcIssues, ...c.issues], notes };
  }

  // 3. 输入已变化且此前有复查采用版本 → 筛出仍合法的 model 走线/过孔，去掉不合法的并逐条说明
  const reReviewNotes = [];
  let effectiveRoutes = m.routes;
  if (revMeta && revMeta.inputHash !== currentInputHash) {
    const modelTracks = (m.raw.tracks || []).filter((t) => !t.auto || t.source === 'model');
    const modelVias = (m.raw.vias || []).filter((v) => !v.auto || v.source === 'model');
    const filtered = filterLegalModelRoutes(modelTracks, modelVias, ex0.expanded.design, ex0.expanded.geometry);
    effectiveRoutes = {
      version: 1,
      tracks: filtered.keptTracks,
      vias: filtered.keptVias,
      ...(m.routes.teardrops && m.routes.teardrops.length ? { teardrops: m.routes.teardrops } : {})
    };
    reReviewNotes.push(
      `布线输入已变化（${revMeta.inputHash} → ${currentInputHash}），已重新布线；上次复查的其余修改已作废，可重新运行 wish route review 复查`
    );
    if (modelTracks.length || modelVias.length) {
      reReviewNotes.push(
        `模型手画走线/过孔复用校验：保留 ${filtered.keptTracks.length}/${modelTracks.length} 条走线、${filtered.keptVias.length}/${modelVias.length} 个过孔`
      );
      reReviewNotes.push(...filtered.droppedNotes);
    }
  }

  // 4. 展开（模型/模板走线，不补缝合过孔）
  const ex1 = expandWork(ctx, { routes: effectiveRoutes, stitch: false, write: false, composed: ex0.composed });
  if (!ex1.ok) return { ok: false, issues: ex1.issues, notes: [...reReviewNotes, ...ex1.notes] };

  let compiledPlan = null;
  if (planDoc) {
    const pchk = checkRoutePlan(planDoc, ex1.expanded.design, ex1.expanded.geometry);
    if (!pchk.validInput) {
      return {
        ok: false,
        issues: pchk.errors.map((e) => issue('RTE-P01', 'error', `route-plan.json → ${e.path || '（根）'}`, e.message, '照 wish schema route-plan 与 docs/route-plan.md 修正，再运行 wish route plan-check')),
        notes: [...reReviewNotes, ...ex1.notes]
      };
    }
    compiledPlan = pchk.compiled;
  }

  const fp = ex1.floorplan;
  const layers = fp.routing && fp.routing.layers ? fp.routing.layers : undefined;
  // 失败试选项始终用单方案（任务 04e 第 5.2 节）
  const tryOption = (edit) => {
    if (!edit || edit.file !== 'floorplan.json') return null;
    const fp2 = JSON.parse(JSON.stringify(fp));
    setPath(fp2, edit.path, edit.value);
    const exT = expandWork(ctx, { routes: effectiveRoutes, floorplan: fp2, stitch: false, write: false, composed: ex1.composed });
    if (!exT.ok) {
      const e = exT.issues.find((i) => i.level === 'error');
      return { ok: false, why: e ? `${e.code}：${e.msg}` : '展开失败' };
    }
    const r2 = routeDesign(exT.expanded.design, exT.expanded.geometry, { floorplan: fp2, spec: exT.spec, layers: fp2.routing && fp2.routing.layers, plan: planDoc, context: 'pipeline', diagnose: false, optimize: false });
    return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
  };

  // 5. 执行布线（L1 单方案；L2/L3 多方案并行）
  const r = variants > 1
    ? routeVariantsSync(ex1.expanded.design, ex1.expanded.geometry, {
      variants,
      floorplan: fp,
      spec: ex1.spec,
      layers,
      plan: planDoc,
      context: 'pipeline',
      tryOption
    })
    : routeDesign(ex1.expanded.design, ex1.expanded.geometry, {
      floorplan: fp,
      spec: ex1.spec,
      layers,
      plan: compiledPlan,
      context: 'pipeline',
      tryOption
    });

  writeWorkJson(ctx.work, 'reports/route.json', r.report);
  const s = r.report.stats;
  const manualCount = effectiveRoutes.tracks.length + effectiveRoutes.vias.length;
  const notes = [
    ...reReviewNotes,
    `wish route ${r.report.version}${variants > 1 ? `（多方案 ${variants}，选中 #${r.report.variants.winnerIndex + 1} ${r.report.variants.winnerId}）` : ''}：网格 ${r.report.grid} mil；网络 ${s.nets_total} 个，新布通 ${s.nets_routed}，原本已连通 ${s.nets_already}，布不通 ${s.nets_failed}；`
      + `工具走线 ${s.tracks} 条、${s.length_mil} mil，过孔 ${s.vias} 个（换层 ${s.route_vias}，GND 扇出 ${s.fanout_vias}），90° 拐角 ${s.corners_90} 个；耗时 ${(r.report.elapsed_ms / 1000).toFixed(1)} s`,
    ...(manualCount ? [`保留 routes.json 里模型写的 ${manualCount} 条走线和过孔（不拆）`] : []),
    ...(r.report.ripups.length ? [`拆线重布 ${r.report.ripups.length} 轮`] : []),
    ...(r.report.detours.length ? [`绕远（WL-RTE-004）：${r.report.detours.map((d) => `${d.net} ${d.ratio}`).join('、')}`] : []),
    '完整报告：reports/route.json'
  ];
  const keep = ex1.issues.filter((i) => i.code !== 'EXP-C02');
  if (!r.ok) {
    const issues = [...keep, ...r.report.failures.map(failureIssue)];
    notes.push('布不通：design.json、routes.json 没有改动。选了改 floorplan.json 的选项，改完运行 check，流水线会回到第 5 步重新检查');
    return { ok: false, issues, notes };
  }

  // 6. routes.json = 模型条目 + 工具条目；重新展开并补缝合过孔
  const auto = autoRoutes(r);
  const allTd = [...(effectiveRoutes.teardrops || []), ...(auto.teardrops || [])];
  const routes = {
    version: 1,
    tracks: [...effectiveRoutes.tracks, ...auto.tracks],
    vias: [...effectiveRoutes.vias, ...auto.vias],
    ...(allTd.length ? { teardrops: allTd } : {})
  };
  const ex2 = expandWork(ctx, { routes, stitch: true, write: false, composed: ex1.composed, trim: true, routingMeta: r.meta });
  if (!ex2.ok) return { ok: false, issues: ex2.issues, notes: [...notes, ...ex2.notes] };
  const design = ex2.expanded.design;
  const geometry = ex2.expanded.geometry;
  writeTrimReport(r.report, design, ex2.expanded.trim);
  writeWorkJson(ctx.work, 'reports/route.json', r.report);
  writeWorkJson(ctx.work, 'routes.json', routes);
  writeWorkJson(ctx.work, 'design.json', design);
  writeWorkJson(ctx.work, 'geometry.json', geometry);
  notes.push(...ex2.notes.filter((n) => /缝合过孔|合并 routes|清理死头/.test(n)));
  notes.push(`已写入 routes.json（模型 ${effectiveRoutes.tracks.length} 条 + 工具 ${auto.tracks.length} 条走线，工具 ${auto.vias.length} 个过孔）、design.json、geometry.json`);

  // 若多方案产生了备选版，将备选版也展开成完整板并缓存供 review 使用
  const expandedAlts = [];
  for (const alt of r.alternatives || []) {
    const altAuto = autoRoutes({
      autoTracks: alt.design.pcb.tracks.slice((alt.design.meta?.wishboard?.routing?.auto?.tracks?.from) || 0),
      autoVias: alt.design.pcb.vias.slice((alt.design.meta?.wishboard?.routing?.auto?.vias?.from) || 0),
      autoTeardrops: []
    });
    const altRoutes = {
      version: 1,
      tracks: [...effectiveRoutes.tracks, ...altAuto.tracks],
      vias: [...effectiveRoutes.vias, ...altAuto.vias]
    };
    const altEx = expandWork(ctx, { routes: altRoutes, stitch: true, write: false, composed: ex1.composed, trim: true, routingMeta: alt.design.meta?.wishboard?.routing });
    if (altEx.ok) {
      expandedAlts.push({
        index: alt.index,
        id: alt.id,
        name: alt.name,
        design: altEx.expanded.design,
        routesHash: routesHash(altEx.expanded.design)
      });
    }
  }
  if (expandedAlts.length || (r.report.variants && r.report.variants.count > 1)) {
    writeWorkJson(ctx.work, 'reports/route-alternatives.json', {
      routesHash: routesHash(design),
      variantsReport: r.report.variants || null,
      alternatives: expandedAlts
    });
  }

  // 7. 复核 DRC 与连通性
  const drc = runDrcLite(design, geometry);
  const farIssues = r.report.detours.filter((d) => d.warn).map((d) => issue('RTE-W01', 'warning', `网络 ${d.net}`,
    `(${d.from.join(', ')}) → (${d.to.join(', ')}) 走线 ${d.length} mil，是曼哈顿距离 ${d.manhattan} mil 的 ${d.ratio} 倍（> 3），绕得很远`,
    '不算失败。想缩短：让两端的块在平面布局里靠近，或者允许这个网络走底层（floorplan.json → routing.layers）'));
  const drcIssues = drc.errors.slice(0, 10).map((e) => issue('RTE-D01', 'error', e.a || '走线', `drc-lite：${e.text}`, ctx.level === 'L3' ? '改 routes.json 里模型写的那条走线（工具写的走线已逐段复核）' : '报告给开发者（工具走线已逐段复核，不应出现）'));
  const c = connIssues(design, geometry, '报告给开发者：wish route 报告布通但整板不连通');
  const baseIssues = [...ex2.issues.filter((i) => i.code !== 'EXP-C02'), ...drcIssues, ...c.issues, ...farIssues];
  if (drcIssues.length || c.issues.length) {
    return { ok: false, issues: baseIssues, notes: [...notes, ...c.notes] };
  }

  const hint = placementHint(r.metrics || r.report.metrics);
  if (ctx.level !== 'L1' && hint) notes.push(hint);
  // 8. 档位收尾：L1 不复查；L2 提示可选复查并通过；L3 自动准备 review 目录并要求看图 + review done 才通过
  if (ctx.level === 'L2') {
    notes.push(`可选复查：运行 wish route review start --work ${ctx.work} 可看图微调走线（L2 默认上限 ${REVIEW_DEFAULTS.l2MaxRounds} 轮，${REVIEW_DEFAULTS.maxRoundsNote}）`);
    return { ok: true, issues: baseIssues, notes: [...notes, ...c.notes] };
  }
  if (ctx.level === 'L3') {
    const reviewDir = path.join(ctx.work, 'review');
    initReviewFromRouted({
      reviewDir,
      mode: 'pipeline',
      level: 'L3',
      maxRounds: REVIEW_DEFAULTS.l3MaxRounds,
      designObj: design,
      geometryObj: geometry,
      planDoc,
      designLabel: 'design.json',
      geometryLabel: 'geometry.json',
      planLabel: planDoc ? 'route-plan.json' : null,
      variants,
      keep: true,
      inputHash: currentInputHash,
      v0VariantId: r.report.variants ? r.report.variants.winnerId : 'default',
      alternatives: expandedAlts,
      variantsReport: r.report.variants || null,
      reset: true
    });
    const reviewIssue = issue(
      'RTE-V01',
      'error',
      '布线复查（L3）',
      'L3 档位要求在多方案布线后看图复查并确认采用版本（改 0 轮也可以，但必须先看图再写理由结束）',
      `依次运行：1) node bin/wish.js route review show --work ${ctx.work} 看整板图与热点；2) 按需 review try / pick；3) node bin/wish.js route review done --work ${ctx.work} --reason "<理由>"；4) node bin/wish.js check --work ${ctx.work}`
    );
    notes.push(`已初始化复查目录 ${reviewDir}（L3 默认上限 ${REVIEW_DEFAULTS.l3MaxRounds} 轮，${REVIEW_DEFAULTS.maxRoundsNote}）`);
    return { ok: false, issues: [...baseIssues, reviewIssue], notes: [...notes, ...c.notes] };
  }

  return { ok: true, issues: baseIssues, notes: [...notes, ...c.notes] };
}

export function run(ctx) {
  return routeWithTool(ctx);
}
