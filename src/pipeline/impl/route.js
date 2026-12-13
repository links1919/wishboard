// 第 7 步 route：
//   L1（工具）：先保留板模板 routes.json 中可能的手工走线（当前 555-breathing-typec 为空），再由 wish route 自动布齐块间网络并补缝合过孔；
//   L2（工具）：wish route 自动布线；
//   L3（模型写 routes.json）：先校验并合并模型写的走线，再由 wish route 补齐其余网络（模型写的走线不动）。
// L1～L3 的流程：
//   1. 读 routes.json 里非自动条目（没有 "auto": true 的；L1 首次运行取板模板的 routes.json，L2 通常为空），展开，不补缝合过孔；
//   2. wish route 布其余网络、打 GND 扇出过孔；布不通 → 每个网络一条 RTE-R01，附失败诊断和 2～4 个选项，
//      只写 reports/route.json，不动 design.json（改了 floorplan.json 再 check，状态机回到第 5 步）；
//   3. 布通 → routes.json = 手工/模型条目 + 工具条目（"auto": true），按它重新展开、补缝合过孔，写 design.json、geometry.json；
//   4. 复核：drc-lite 没有间距错误、整板完全连通。
import fs from 'node:fs';
import path from 'node:path';
import { issue } from '../issues.js';
import { readJsonFile } from '../files.js';
import { writeWorkJson, composeWork, boardFor } from '../work.js';
import { connectivity, runDrcLite } from '../../drc-lite/check.js';
import { validateWith } from '../../schema/index.js';
import { routeDesign, setPath } from '../../route/router.js';
import { checkRoutePlan } from '../../route/plan.js';
import { REASON_CN } from '../../route/report.js';
import { expandWork } from './expand.js';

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

/** routes.json 里非自动条目（去掉上次工具写的；L1 首次运行时取板模板 routes.json）。 */
function modelRoutes(ctx) {
  const file = path.join(ctx.work, 'routes.json');
  if (!fs.existsSync(file)) {
    if (ctx.level === 'L3') return { issues: [issue('RTE-F01', 'error', 'routes.json', '缺少 routes.json', '按步骤卡写 routes.json（只写你要亲自定的走线，其余由 wish route 补齐；一条都不写就是 {"version": 1, "tracks": []}）')] };
    if (ctx.level === 'L1') {
      const w = composeWork(ctx);
      if (w.composed) {
        const b = boardFor(w.blocksDoc);
        if (b.board && b.board.routes) {
          const tracks = (b.board.routes.tracks || []).filter((t) => !t.auto);
          const vias = (b.board.routes.vias || []).filter((v) => !v.auto);
          const teardrops = (b.board.routes.teardrops || []).filter((t) => !t.auto);
          return { issues: [], routes: { version: 1, tracks, vias, ...(teardrops.length ? { teardrops } : {}) }, model: tracks.length + vias.length };
        }
      }
    }
    return { issues: [], routes: { version: 1, tracks: [], vias: [] }, model: 0 };
  }
  const r = readJsonFile(file);
  if (!r.ok) return { issues: [issue('RTE-F01', 'error', 'routes.json', r.parse ? `不是合法的 JSON（第 ${r.parse.line} 行第 ${r.parse.col} 列：${r.parse.msg}）` : '读不到 routes.json', ctx.level === 'L3' ? '改成合法的 JSON' : `删掉 routes.json 再运行 check（${ctx.level} 的 routes.json 由工具生成）`)] };
  const errs = validateWith('routes', r.data);
  if (errs.length) return { issues: errs.map((e) => issue('RTE-S01', 'error', `routes.json → ${e.path || '（根）'}`, e.msg, e.fix || '照 wish schema routes 改')) };
  const tracks = r.data.tracks.filter((t) => !t.auto);
  const vias = (r.data.vias || []).filter((v) => !v.auto);
  const teardrops = (r.data.teardrops || []).filter((t) => !t.auto);
  return { issues: [], routes: { version: 1, tracks, vias, ...(teardrops.length ? { teardrops } : {}) }, model: tracks.length + vias.length };
}

function routeWithTool(ctx) {
  const m = modelRoutes(ctx);
  if (m.issues.length) return { ok: false, issues: m.issues };
  // 0. 若工作目录里存在 route-plan.json，读取并校验（任务 04d2 第 5 节）
  const planFile = path.join(ctx.work, 'route-plan.json');
  let planDoc = null;
  if (fs.existsSync(planFile)) {
    const pr = readJsonFile(planFile);
    if (!pr.ok) {
      return { ok: false, issues: [issue('RTE-P01', 'error', 'route-plan.json', pr.parse ? `不是合法的 JSON（第 ${pr.parse.line} 行第 ${pr.parse.col} 列：${pr.parse.msg}）` : '读不到 route-plan.json', '照 wish schema route-plan 改成合法 JSON，并用 wish route plan-check 校验')] };
    }
    planDoc = pr.data;
  }
  // 1. 展开（模型走线，不补缝合过孔）
  const ex1 = expandWork(ctx, { routes: m.routes, stitch: false, write: false });
  if (!ex1.ok) return { ok: false, issues: ex1.issues, notes: ex1.notes };
  let compiledPlan = null;
  if (planDoc) {
    const pchk = checkRoutePlan(planDoc, ex1.expanded.design, ex1.expanded.geometry);
    if (!pchk.validInput) {
      return {
        ok: false,
        issues: pchk.errors.map((e) => issue('RTE-P01', 'error', `route-plan.json → ${e.path || '（根）'}`, e.message, '照 wish schema route-plan 与 docs/route-plan.md 修正，再运行 wish route plan-check')),
        notes: ex1.notes
      };
    }
    compiledPlan = pchk.compiled;
  }
  const fp = ex1.floorplan;
  const layers = fp.routing && fp.routing.layers ? fp.routing.layers : undefined;
  // 2. 布线。布不通时，失败报告里的每个候选修改都真的试一次：改一份 floorplan → 平面布局检查 → 展开 → 布线
  const tryOption = (edit) => {
    if (!edit || edit.file !== 'floorplan.json') return null;
    const fp2 = JSON.parse(JSON.stringify(fp));
    setPath(fp2, edit.path, edit.value);
    const exT = expandWork(ctx, { routes: m.routes, floorplan: fp2, stitch: false, write: false, composed: ex1.composed });
    if (!exT.ok) {
      const e = exT.issues.find((i) => i.level === 'error');
      return { ok: false, why: e ? `${e.code}：${e.msg}` : '展开失败' };
    }
    const r2 = routeDesign(exT.expanded.design, exT.expanded.geometry, { floorplan: fp2, spec: exT.spec, layers: fp2.routing && fp2.routing.layers, plan: planDoc, context: 'pipeline', diagnose: false, optimize: false });
    return r2.ok ? { ok: true } : { ok: false, why: `仍有 ${r2.report.failures.map((f) => f.net).join('、')} 布不通` };
  };
  const r = routeDesign(ex1.expanded.design, ex1.expanded.geometry, { floorplan: fp, spec: ex1.spec, layers, plan: compiledPlan, context: 'pipeline', tryOption });
  writeWorkJson(ctx.work, 'reports/route.json', r.report);
  const s = r.report.stats;
  const notes = [
    `wish route ${r.report.version}：网格 ${r.report.grid} mil；网络 ${s.nets_total} 个，新布通 ${s.nets_routed}，原本已连通 ${s.nets_already}，布不通 ${s.nets_failed}；`
      + `工具走线 ${s.tracks} 条、${s.length_mil} mil，过孔 ${s.vias} 个（换层 ${s.route_vias}，GND 扇出 ${s.fanout_vias}），90° 拐角 ${s.corners_90} 个；耗时 ${(r.report.elapsed_ms / 1000).toFixed(1)} s`,
    ...(m.model ? [`保留 routes.json 里模型写的 ${m.model} 条走线和过孔（不拆）`] : []),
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
  // 3. routes.json = 模型条目 + 工具条目；重新展开并补缝合过孔
  const auto = autoRoutes(r);
  const allTd = [...(m.routes.teardrops || []), ...(auto.teardrops || [])];
  const routes = {
    version: 1,
    tracks: [...m.routes.tracks, ...auto.tracks],
    vias: [...m.routes.vias, ...auto.vias],
    ...(allTd.length ? { teardrops: allTd } : {})
  };
  const ex2 = expandWork(ctx, { routes, stitch: true, write: false, composed: ex1.composed, trim: true, routingMeta: r.meta });
  if (!ex2.ok) return { ok: false, issues: ex2.issues, notes: [...notes, ...ex2.notes] };
  const design = ex2.expanded.design;
  writeTrimReport(r.report, design, ex2.expanded.trim);
  writeWorkJson(ctx.work, 'reports/route.json', r.report);
  writeWorkJson(ctx.work, 'routes.json', routes);
  writeWorkJson(ctx.work, 'design.json', design);
  writeWorkJson(ctx.work, 'geometry.json', ex2.expanded.geometry);
  notes.push(...ex2.notes.filter((n) => /缝合过孔|合并 routes|清理死头/.test(n)));
  notes.push(`已写入 routes.json（模型 ${m.routes.tracks.length} 条 + 工具 ${auto.tracks.length} 条走线，工具 ${auto.vias.length} 个过孔）、design.json、geometry.json`);
  // 4. 复核
  const drc = runDrcLite(design, ex2.expanded.geometry);
  // 绕得很远（> 3 倍）：单独列为提醒，不算失败（绕远不设硬上限；比值 > 1.3 的由 lint WL-RTE-004 判定）
  const farIssues = r.report.detours.filter((d) => d.warn).map((d) => issue('RTE-W01', 'warning', `网络 ${d.net}`,
    `(${d.from.join(', ')}) → (${d.to.join(', ')}) 走线 ${d.length} mil，是曼哈顿距离 ${d.manhattan} mil 的 ${d.ratio} 倍（> 3），绕得很远`,
    '不算失败。想缩短：让两端的块在平面布局里靠近，或者允许这个网络走底层（floorplan.json → routing.layers）'));
  const drcIssues = drc.errors.slice(0, 10).map((e) => issue('RTE-D01', 'error', e.a || '走线', `drc-lite：${e.text}`, ctx.level === 'L3' ? '改 routes.json 里模型写的那条走线（工具写的走线已逐段复核）' : '报告给开发者（工具走线已逐段复核，不应出现）'));
  const c = connIssues(design, ex2.expanded.geometry, '报告给开发者：wish route 报告布通但整板不连通');
  return { ok: !drcIssues.length && !c.issues.length, issues: [...ex2.issues.filter((i) => i.code !== 'EXP-C02'), ...drcIssues, ...c.issues, ...farIssues], notes: [...notes, ...c.notes] };
}

export function run(ctx) {
  return routeWithTool(ctx);
}
