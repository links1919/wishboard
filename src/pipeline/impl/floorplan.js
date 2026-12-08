// 第 5 步 floorplan（L2、L3 由模型写 floorplan.json；L1 跳过，用板模板）：展开前的快速检查（src/floorplan/check.js）。
import { readWorkJson, composeWork } from '../work.js';
import { checkFloorplan } from '../../floorplan/check.js';

export function check(ctx) {
  const w = composeWork(ctx);
  if (!w.composed) return { ok: false, issues: w.issues };
  const f = readWorkJson(ctx.work, 'floorplan.json', { code: 'FP-F01', fix: '按步骤卡写 floorplan.json：板子尺寸、安装孔、各块位置' });
  if (!f.data) return { ok: false, issues: f.issues };
  const r = checkFloorplan({ floorplan: f.data, composed: w.composed, library: w.library, spec: w.spec });
  return { issues: r.issues, notes: r.notes };
}
