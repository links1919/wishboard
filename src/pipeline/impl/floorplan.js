// 第 5 步 floorplan（L2、L3 由模型写 floorplan.json；L1 跳过，用板模板）：展开前的快速检查（src/floorplan/check.js）。
import path from 'node:path';
import { expand } from '../../floorplan/expand.js';
import { placementView, writePlacement } from '../../placement/view.js';
import { errorsOf } from '../issues.js';
import { readWorkJson, composeWork, writeWorkJson } from '../work.js';
import { checkFloorplan } from '../../floorplan/check.js';
import { makeTrial } from './trial.js';

export function check(ctx) {
  const w = composeWork(ctx);
  if (!w.composed) return { ok: false, issues: w.issues };
  const f = readWorkJson(ctx.work, 'floorplan.json', { code: 'FP-F01', fix: '按步骤卡写 floorplan.json：板子尺寸、安装孔、各块位置' });
  const invalid = new Set();
  // FP-A01（同网络锚点差一点没对齐）要先试布验证才提示：有候选时在内存里展开并布线，试几次由 checkFloorplan 决定
  const trial = makeTrial({ composed: w.composed, library: w.library, spec: w.spec });
  const r = f.issues.length ? f : checkFloorplan({ floorplan: f.data, composed: w.composed, library: w.library, spec: w.spec, trial, invalid });
  // 不以展开是否成功、能否写报告或生成 PNG 作为本步判据。
  const result = { issues: r.issues, notes: r.notes };
  try {
    result.placement = preview(ctx.work, w, f.data, errorsOf(r.issues), invalid);
  } catch (e) {
    result.placement = `摆放图未生成：${e.message}`;
  }
  return result;
}

function preview(work, { composed, library, spec }, fp, errors, invalid) {
  const reports = path.join(work, 'reports');
  const base = path.join(reports, 'placement');
  const previous = readWorkJson(reports, 'placement.json', { required: false }).data;
  const owners = new Map();
  for (const x of composed.ordered) for (const p of x.inst.parts) owners.set(x.mapRef(p.id), x.id);
  for (const e of errors) if (e.where.startsWith('floorplan.blocks.')) invalid.add(e.where.slice('floorplan.blocks.'.length));
  let view;
  // 格式不全时只展开有确切坐标的块；缺板框时不猜尺寸，也不留下旧图。
  const board = fp?.board;
  if ([board?.width_mm, board?.height_mm].every(n => Number.isFinite(n) && n > 0 && n <= 10000)) {
    const blocks = Object.fromEntries(Object.entries(fp.blocks || {}).filter(([,p]) =>
      Number.isFinite(p?.x) && Number.isFinite(p.y) && [0,90,180,270].includes(p.rot ?? 0)));
    // FP-S01 仍由原校验报告；单个禁布区格式错误不能使整张图失效。
    const keepouts = (Array.isArray(fp.keepouts) ? fp.keepouts : []).filter(k =>
      Array.isArray(k?.rect) && k.rect.length === 4 && k.rect.every(Number.isFinite));
    const ex = expand({ composed, library, spec, floorplan: { ...fp, blocks, keepouts }, stitch: false, now: new Date(0) });
    const missing = [...owners.keys()].filter(ref => !ex.design.pcb.place[ref]);
    view = placementView(ex, { owners, missing, invalid, errors: errors.length });
  } else {
    const text = `错误 ${errors.length} 项 · 板框尺寸无效或未知，摆放指标未知`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="200"><text x="30" y="100" fill="#dc172e" font-size="20">${text}</text></svg>`;
    view = { image: { svg, width: 720, height: 200 }, stats: {}, summary: () => text };
  }
  const note = writePlacement(view.image, base);
  writeWorkJson(reports, 'placement.json', { ...view.stats, 已摆器件: view.placedRefs });
  return `${view.summary({ previous })}\nreports/placement.svg · ${note || 'reports/placement.png'}`;
}
