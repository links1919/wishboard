// 第 4 步 compose（工具步骤）：spec.json + blocks.json → design.json（无布局）、geometry.json、bom.json（src/compose）。
import { issue } from '../issues.js';
import { composeWork, writeWorkJson } from '../work.js';

export function run(ctx) {
  const w = composeWork(ctx);
  if (!w.composed) return { ok: false, issues: w.issues.length ? w.issues : [issue('COMP-F01', 'error', 'blocks.json', '合成失败', '回到第 3 步')] };
  const { design, geometry, bom } = w.composed;
  writeWorkJson(ctx.work, 'design.json', design);
  writeWorkJson(ctx.work, 'geometry.json', geometry);
  writeWorkJson(ctx.work, 'bom.json', bom);
  const notes = [...w.notes, '已写入 design.json（还没有 pcb.place）、geometry.json、bom.json'];
  if (bom.compare) notes.push(`BOM ${bom.lines} 行 ${bom.parts} 个器件；成本：${bom.compare.text}`);
  return { ok: true, issues: w.issues, notes };
}
