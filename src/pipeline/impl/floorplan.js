// 第 5 步 floorplan（L2、L3 由模型写 floorplan.json；L1 跳过，用板模板）：展开前的快速检查（src/floorplan/check.js）。
import { readWorkJson, composeWork } from '../work.js';
import { checkFloorplan } from '../../floorplan/check.js';
import { makeTrial } from './trial.js';

export function check(ctx) {
  const w = composeWork(ctx);
  if (!w.composed) return { ok: false, issues: w.issues };
  const f = readWorkJson(ctx.work, 'floorplan.json', { code: 'FP-F01', fix: '按步骤卡写 floorplan.json：板子尺寸、安装孔、各块位置' });
  if (!f.data) return { ok: false, issues: f.issues };
  // FP-A01（同网络锚点差一点没对齐）要先试布验证才提示：有候选时在内存里展开并布线，试几次由 checkFloorplan 决定
  const trial = makeTrial({ composed: w.composed, library: w.library, spec: w.spec });
  const r = checkFloorplan({ floorplan: f.data, composed: w.composed, library: w.library, spec: w.spec, trial });
  return { issues: r.issues, notes: r.notes };
}
