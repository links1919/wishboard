// 流水线的 10 个步骤。顺序、谁来做、产出文件、计划由哪个任务实现，都只在这里定义。
// 某一步是否已实现，看 src/pipeline/impl/<步骤 id>.js 是否存在（见 impl.js）。
import { InputError } from '../lint/load.js';

export const LEVELS = ['L1', 'L2', 'L3'];
export const DEFAULT_LEVEL = 'L2';
export const LEVEL_CN = {
  L1: 'L1（整板预设模板，模型只写规格和参数）',
  L2: 'L2（模型摆放功能块，块内用模板，块间由离线布线器 wish route 自动布线）',
  L3: 'L3（在 L2 基础上，模型还要手写电源主干等走线，其余由 wish route 补齐）'
};

/**
 * actor：model（模型写文件，工具验收）或 tool（工具生成并自检）；可以按档位区分。
 * files：这一步产出、由 state.json 记录哈希的文件；可以按档位区分。
 * skipAt：在这些档位下跳过。plannedIn：尚未实现时，由哪个任务实现。
 */
export const STEPS = [
  { id: 'spec', n: 1, title: '写规格', actor: 'model', files: ['spec.json'], schema: 'spec', plannedIn: '任务 03' },
  { id: 'confirm', n: 2, title: '一次性向用户确认问题', actor: 'model', files: ['spec.json'], plannedIn: '任务 03' },
  { id: 'architecture', n: 3, title: '选功能块（架构）', actor: 'model', files: ['blocks.json'], schema: 'blocks', plannedIn: '任务 03' },
  { id: 'compose', n: 4, title: '由功能块生成 design.json（无布局）、geometry.json 和 bom.json', actor: 'tool', files: ['design.json', 'geometry.json', 'bom.json'], plannedIn: '任务 03b' },
  { id: 'floorplan', n: 5, title: '摆放功能块（平面布局）', actor: 'model', files: ['floorplan.json'], schema: 'floorplan', skipAt: ['L1'], plannedIn: '任务 03b' },
  { id: 'expand', n: 6, title: '展开布局，写回 design.json', actor: 'tool', files: ['design.json', 'geometry.json'], plannedIn: '任务 03b' },
  {
    id: 'route', n: 7, title: '布线',
    actor: { L1: 'tool', L2: 'tool', L3: 'model' },
    actorNote: { L1: '工具（wish route）', L2: '工具（wish route）', L3: '模型 + 工具补齐' },
    files: { L1: ['route-plan.json', 'routes.json', 'design.json', 'geometry.json'], L2: ['route-plan.json', 'routes.json', 'design.json', 'geometry.json'], L3: ['route-plan.json', 'routes.json', 'design.json', 'geometry.json'] },
    schema: 'routes',
    plannedIn: 'L1 板模板与 L3 routes.json：任务 03b；离线布线器 wish route：任务 03c（L1 改用自动布线：任务 03g）'
  },
  { id: 'build', n: 8, title: '用官方 build.js 生成 .eprj3 工程（需要客户端）', actor: 'tool', files: [], needsClient: true, plannedIn: '任务 04' },
  { id: 'verify', n: 9, title: '校验汇总（唯一能宣布完成的一步）', actor: 'tool', files: [], plannedIn: '任务 03' },
  { id: 'export', n: 10, title: '导出 Gerber、BOM 等生产文件（需要客户端）', actor: 'tool', files: [], needsClient: true, plannedIn: '任务 04' }
];

export const STEP_IDS = STEPS.map((s) => s.id);

export function getStep(id) {
  const s = STEPS.find((x) => x.id === id);
  if (!s) throw new InputError(`没有名为 ${id} 的步骤；可选：${STEP_IDS.join('、')}`);
  return s;
}

const byLevel = (v, level) => (v && typeof v === 'object' && !Array.isArray(v) ? v[level] : v);

export function actorOf(step, level) {
  return byLevel(step.actor, level);
}

/** status 的“谁来做”一栏：有 actorNote 就用它（例如 L2 第 7 步显示“工具（wish route）”）。 */
export function actorText(step, level) {
  const note = byLevel(step.actorNote, level);
  if (note) return note;
  return actorOf(step, level) === 'model' ? '模型' : '工具';
}

export function filesOf(step, level) {
  return byLevel(step.files, level) || [];
}

export function applicable(step, level) {
  return !(step.skipAt || []).includes(level);
}

export function checkLevel(level) {
  if (!LEVELS.includes(level)) throw new InputError(`档位只能是 ${LEVELS.join('、')}，收到 ${level}`);
  return level;
}

/** 降一级：L3→L2→L1；L1 已是最低。 */
export function lowerLevel(level) {
  const i = LEVELS.indexOf(level);
  return i > 0 ? LEVELS[i - 1] : null;
}
