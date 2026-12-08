// 第 7 步 route：
//   L1（工具）：板模板的块间走线在第 6 步已经合并，这里确认整板完全连通；
//   L2（工具，任务 04）：客户端自动布线，离线做不了——wish next 让模型停下；
//   L3（模型写 routes.json）：合并块间走线后重新展开，整板必须完全连通。
import path from 'node:path';
import { issue } from '../issues.js';
import { readJsonFile } from '../files.js';
import { connectivity } from '../../drc-lite/check.js';
import { validateWith } from '../../schema/index.js';
import { expandWork } from './expand.js';

export const L2_PENDING = '块间走线由客户端自动布线完成（任务 04），离线工具做不了';

export function blocked(ctx) {
  return ctx.level === 'L2' ? L2_PENDING : null;
}

function connIssues(design, geometry) {
  const c = connectivity(design, geometry);
  const issues = c.nets.filter((n) => !n.connected).map((n) => issue('RTE-C01', 'error', `网络 ${n.net}`,
    `没有完全连通，分成 ${n.groups} 组：${n.islands.map((g) => g.join(' ')).join(' ｜ ')}`, '在 routes.json 里补一条走线，把各组连起来（端点写“实例.端口”）'));
  return { issues, notes: [`连通性：${c.nets.length} 个网络，未连通 ${c.unconnected.length} 个`, ...c.notes] };
}

export function run(ctx) {
  if (ctx.level === 'L2') return { ok: false, issues: [issue('RTE-L2', 'error', '第 7 步', L2_PENDING, '等任务 04；或者改用 L1（整板模板）或 L3（自己写 routes.json）')] };
  if (ctx.level === 'L1') {
    const d = readJsonFile(path.join(ctx.work, 'design.json'));
    const g = readJsonFile(path.join(ctx.work, 'geometry.json'));
    if (!d.ok || !g.ok) return { ok: false, issues: [issue('RTE-F02', 'error', 'design.json', '读不到 design.json 或 geometry.json', '回到第 6 步')] };
    return connIssues(d.data, g.data);
  }
  const r = readJsonFile(path.join(ctx.work, 'routes.json'));
  if (r.ok) {
    const errs = validateWith('routes', r.data);
    if (errs.length) return { ok: false, issues: errs.map((e) => issue('RTE-S01', 'error', `routes.json → ${e.path || '（根）'}`, e.msg, e.fix || '照 wish schema routes 改')) };
  }
  const ex = expandWork(ctx, { withRoutes: true });
  if (!ex.ok) return ex;
  const c = connIssues(ex.expanded.design, ex.expanded.geometry);
  return { ok: !c.issues.length, issues: [...ex.issues.filter((i) => i.code !== 'EXP-C02'), ...c.issues], notes: [...ex.notes, ...c.notes] };
}
