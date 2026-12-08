// wish block check：把一个功能块单独放到一块紧凑的检查板上，跑全部离线检查。
//
//   检查板：块外框每边留 100 mil；要贴板边的块（pcb.edge.required）在朝外的一侧不留边，让连接器真的贴边。
//   安装孔块：板上只放四个安装孔（走 wish expand 的四角放孔逻辑），板子边长 = 2 × 孔心边距 + 300 mil。
//
//   1. 参数代入（--params），参数越界、器件目录查不到 → 失败
//   2. 原理图模板自检（schcheck.js）
//   3. 合成（compose，单块时不跑第 3 步的供电检查）+ 展开（expand）成 design.json、geometry.json
//   4. lint-pcb：整板才有意义的规则记为“不适用”，原因写在 NOT_APPLICABLE 里
//   5. drc-lite 预检和连通性（块内所有网络都必须连通）
//   6. 官方 intent.js --design（在临时副本上）
// 通过条件：参数和原理图没有问题，lint 没有 must 级不通过，drc-lite 0 个错误，所有网络连通，intent 0 个错误。
import { instantiate } from './instantiate.js';
import { checkBlockSch } from './schcheck.js';
import { compose } from '../compose/index.js';
import { expand, MOUNTING_BLOCK } from '../floorplan/expand.js';
import { holeGeometry } from './mounting.js';
import { runLint, summarize } from '../lint/index.js';
import { loadRules, DEFAULT_RULES } from '../lint/load.js';
import { runDrcLite, DISCLAIMER } from '../drc-lite/check.js';
import { findSkill, runIntentOnly } from '../verify/official.js';

export const MARGIN = 100;

/** 单块检查板上不适用的 lint 规则（整板层面的要求），以及原因。 */
export const NOT_APPLICABLE = {
  'WL-MECH-002': '单块检查板不放安装孔；安装孔由 mounting-holes 块单独检查，整板由 wish expand 按 floorplan 放置',
  'WL-OUT-001': '板框倒角是整板外形的要求，检查板只是块外框加边距',
  'WL-OUT-002': '板子尺寸取整是整板外形的要求，检查板尺寸由块外框决定',
  'WL-PART-001': '检查板上只有一个功能块，分区要求在整板检查',
  'WL-PART-002': '功率流、信号流的走向要看块之间的相对位置，在整板检查'
};
const MOUNTING_ONLY = new Set(['WL-MECH-003', 'WL-MECH-007']);
/** 只对安装孔块不适用的规则：安装孔块没有走线、不承载工作电流。 */
export const NOT_APPLICABLE_MOUNTING = {
  'WL-RTE-001': '安装孔块没有走线，也不承载工作电流，按电流核线宽无从谈起'
};

const mil2mm = (v) => Math.round(v * 0.0254 * 1e6) / 1e6;

function blocksDocFor(block) {
  const ports = Object.fromEntries(Object.keys(block.ports).map((p) => [p, block.ports[p].net === 'GND' || block.ports[p].role === 'gnd' ? 'GND' : p]));
  return { version: 1, instances: [{ id: 'blk', block: block.id, ports }] };
}

/** 检查板的 floorplan：块外框每边留 MARGIN，贴边块在朝外一侧不留。 */
export function checkBoardFor(inst) {
  const bb = inst.pcb.bbox;
  const m = { left: MARGIN, right: MARGIN, bottom: MARGIN, top: MARGIN };
  const edge = inst.pcb.edge;
  if (edge && edge.required && edge.side) m[edge.side] = 0;
  const W = (bb[2] - bb[0]) + m.left + m.right;
  const H = (bb[3] - bb[1]) + m.bottom + m.top;
  return {
    version: 1,
    board: { width_mm: mil2mm(W), height_mm: mil2mm(H) },
    mounting: { type: 'none' },
    blocks: { blk: { x: m.left - bb[0], y: m.bottom - bb[1], rot: 0 } },
    silk: { boardName: 'BLOCK-CHECK', version: 'V0.1' }
  };
}

function mountingBoard(inst) {
  const g = holeGeometry({ screw: inst.values.screw.raw, type: inst.values.type.raw });
  const side = 2 * g.edge + 300;
  return {
    version: 1,
    board: { width_mm: mil2mm(side), height_mm: mil2mm(side) },
    mounting: { type: g.type, screw: g.screw, count: 4 },
    blocks: {},
    silk: { boardName: 'BLOCK-CHECK', version: 'V0.1' }
  };
}

/** 把 lint 结果里不适用的规则改成 na 并写明原因。 */
export function filterLint(results, { mounting }) {
  const filtered = [];
  const out = results.map((r) => {
    let why = NOT_APPLICABLE[r.id] || null;
    if (!mounting && MOUNTING_ONLY.has(r.id) && r.status !== 'na') why = why || '检查板上没有安装孔';
    if (mounting && r.id === 'WL-MECH-002') why = null; // 安装孔块的检查板正是要放孔
    if (mounting && NOT_APPLICABLE_MOUNTING[r.id] && r.status === 'unknown') why = NOT_APPLICABLE_MOUNTING[r.id];
    if (!why || r.status === 'na') return r;
    filtered.push({ id: r.id, was: r.status, reason: why });
    return { ...r, status: 'na', evidence: [`单块检查不适用：${why}`, ...(r.evidence || [])], filteredFrom: r.status };
  });
  return { results: out, filtered };
}

/**
 * @param {{library, id: string, params?: object, official?: boolean, rulesFile?: string, now?: Date}} o
 */
export function checkBlock({ library, id, params = {}, official = true, rulesFile = DEFAULT_RULES, now = new Date('2026-01-01T00:00:00Z') }) {
  const entry = library.blocks.get(id);
  if (!entry) throw new Error(`没有功能块 ${id}`);
  const block = entry.block;
  const res = { id, title: block.title, params, problems: [], sch: null, lint: null, drc: null, connectivity: null, intent: null, notes: [], design: null, geometry: null };
  const inst = instantiate(block, params);
  res.values = Object.fromEntries(Object.entries(inst.values).map(([k, v]) => [k, v.derived ? v.text : v.raw]));
  for (const p of inst.problems) res.problems.push({ code: p.code, msg: p.msg, fix: p.fix });
  if (res.problems.length) return finish(res);

  res.sch = checkBlockSch(inst);
  const isMount = block.id === MOUNTING_BLOCK;
  let composed;
  if (isMount) {
    composed = compose({ spec: null, blocksDoc: { version: 1, instances: [] }, library, checkArch: false });
  } else {
    // 检查板沿用块内位号（blk.R3 → R3），报告里的位号与 block.json 一致
    const prevRefMap = Object.fromEntries(block.parts.map((p) => [`blk.${p.id}`, p.id]));
    composed = compose({ spec: null, blocksDoc: { ...blocksDocFor(block), instances: [{ ...blocksDocFor(block).instances[0], params }] }, library, prevRefMap, checkArch: false });
  }
  if (!composed.ok) {
    for (const i of composed.issues) res.problems.push({ code: i.code, msg: i.msg, fix: i.fix });
    return finish(res);
  }
  // 只用电、块内又没有对地电容的网络（例如开关块的 IN）：去耦由上游块负责，单块检查时不把它当电源网络，
  // 否则官方 intent 的 I002（电源网络没有去耦电容）在整板上不会出现、在检查板上却必然出现
  if (!isMount) {
    const design = composed.design;
    for (const [pname, def] of Object.entries(block.ports)) {
      if (def.role !== 'power-in') continue;
      const net = pname;
      if (Object.values(block.ports).some((q) => q.role === 'power-out' && q.follows === undefined && q.net === def.net)) continue;
      const hasCap = design.parts.some((p) => /^C\d/.test(p.id) && Object.values(p.pins).includes(net) && Object.values(p.pins).includes('GND'));
      if (!hasCap && design.powers && design.powers[net]) {
        delete design.powers[net];
        res.notes.push(`${net} 只接用电端口、块内没有对地电容：去耦由上游块负责，检查板上不把它列为电源网络（整板上它是上游块的供电网络）`);
      }
    }
  }
  // 块里没有电源主干（powerPaths）时，按端口电流的最大值给出整板电流，让 WL-RTE-001 能按电流判断线宽
  const portMax = Math.max(0, ...Object.values(inst.ports).map((p) => Number(p.current_mA) || 0));
  if (!isMount && !(composed.design.meta.layout.powerPaths || []).length && portMax > 0 && composed.design.meta.current_mA === undefined) {
    composed.design.meta.current_mA = portMax;
    res.notes.push(`块内没有电源主干，检查板的 meta.current_mA 取端口电流最大值 ${portMax} mA`);
  }

  const floorplan = isMount ? mountingBoard(inst) : checkBoardFor(inst);
  const ex = expand({ composed, floorplan, library, now });
  for (const i of ex.issues) res.problems.push({ code: i.code, msg: i.msg, fix: i.fix });
  res.floorplan = floorplan;
  res.design = ex.design;
  res.geometry = ex.geometry;
  res.notes.push(...ex.notes);

  const rulesDoc = loadRules(rulesFile);
  const lint = runLint({ design: ex.design, geometry: ex.geometry, rulesDoc });
  const f = filterLint(lint.results, { mounting: isMount });
  res.lint = { results: f.results, filtered: f.filtered, summary: summarize(f.results) };

  const drc = runDrcLite(ex.design, ex.geometry);
  res.drc = { errors: drc.errors, warnings: drc.warnings, notes: drc.notes, disclaimer: DISCLAIMER };
  res.connectivity = { unconnected: ex.connectivity.unconnected, nets: ex.connectivity.nets.length };

  if (official) {
    const skill = findSkill();
    if (skill.notFound) res.intent = { status: 'skip', summary: `没有找到官方 eprj3 Skill（${skill.tried.join('；')}）`, errors: [], warnings: [] };
    else res.intent = runIntentOnly({ skill, design: ex.design });
  } else res.intent = { status: 'skip', summary: '按 --no-official 跳过', errors: [], warnings: [] };
  return finish(res);
}

function finish(res) {
  const why = [];
  if (res.problems.length) why.push(`参数或合成有 ${res.problems.length} 个问题`);
  if (res.sch && res.sch.problems.length) why.push(`原理图自检 ${res.sch.problems.length} 个问题`);
  if (res.lint) {
    const mf = res.lint.results.filter((r) => r.severity === 'must' && r.status === 'fail');
    if (mf.length) why.push(`lint 有 ${mf.length} 条 must 级不通过：${mf.map((r) => r.id).join('、')}`);
  }
  if (res.drc && res.drc.errors.length) why.push(`drc-lite ${res.drc.errors.length} 个错误`);
  if (res.connectivity && res.connectivity.unconnected.length) why.push(`未连通网络：${res.connectivity.unconnected.join('、')}`);
  if (res.intent && res.intent.status === 'fail') why.push(`官方 intent ${res.intent.errors.length} 个错误`);
  if (res.intent && res.intent.status === 'error') why.push('官方 intent 运行失败');
  res.ok = why.length === 0;
  res.why = why;
  return res;
}

/** 文本报告。 */
export function formatBlockCheck(r, { verbose = false } = {}) {
  const L = [];
  L.push(`功能块 ${r.id}（${r.title}）：${r.ok ? '通过' : '不通过'}`);
  if (Object.keys(r.params || {}).length) L.push(`参数：${Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join('，')}`);
  if (r.values) L.push(`取值：${Object.entries(r.values).map(([k, v]) => `${k}=${v}`).join('，')}`);
  for (const p of r.problems) L.push(`  ✗ ${p.code} ${p.msg}${p.fix ? `（${p.fix}）` : ''}`);
  if (r.sch) L.push(`原理图自检：${r.sch.problems.length ? `${r.sch.problems.length} 个问题` : '通过'}（${r.sch.stats.pins} 个引脚、${r.sch.stats.wires} 条导线、${r.sch.stats.flags} 个电源符号）`);
  for (const p of (r.sch && r.sch.problems) || []) L.push(`  ✗ ${p.code} ${p.msg}`);
  if (r.floorplan) L.push(`检查板：${(r.floorplan.board.width_mm).toFixed(2)} × ${(r.floorplan.board.height_mm).toFixed(2)} mm`);
  if (r.lint) {
    const s = r.lint.summary.counts;
    const pr = r.lint.summary.passRate;
    L.push(`lint-pcb：通过 ${s.pass}、不通过 ${s.fail}、无法判断 ${s.unknown}、不适用 ${s.na}、人工 ${s.manual}；通过率 ${pr.pass}/${pr.of}${pr.ratio === null ? '' : `（${Math.round(pr.ratio * 100)}%）`}`);
    for (const x of r.lint.results.filter((q) => q.status === 'fail' || q.status === 'unknown' || (verbose && q.status !== 'pass'))) {
      L.push(`  ${x.status === 'fail' ? '✗' : '?'} ${x.id}（${x.severity}）${x.title}：${(x.evidence || []).filter((e) => !/^通过|：通过/.test(e)).slice(0, verbose ? 20 : 3).join('；')}${x.fix ? ` → ${x.fix}` : ''}`);
    }
    if (r.lint.filtered.length) L.push(`  不适用（单块检查）：${r.lint.filtered.map((q) => `${q.id}（原为 ${q.was}）`).join('、')}，原因见 src/blocks/check.js NOT_APPLICABLE（安装孔块另见 NOT_APPLICABLE_MOUNTING）`);
  }
  if (r.drc) {
    L.push(`drc-lite：${r.drc.errors.length} 个错误，${r.drc.warnings.length} 个警告`);
    for (const e of r.drc.errors.slice(0, 20)) L.push(`  ✗ ${e.code} ${e.text}`);
    L.push(`  （${r.drc.disclaimer}）`);
  }
  if (r.connectivity) L.push(`连通性：${r.connectivity.unconnected.length ? `未连通 ${r.connectivity.unconnected.join('、')}` : `${r.connectivity.nets} 个网络全部连通`}`);
  if (r.intent) {
    L.push(`官方 intent.js：${r.intent.status === 'pass' ? '通过' : r.intent.status === 'skip' ? '跳过' : '不通过'}（${r.intent.summary}）`);
    for (const e of r.intent.errors || []) L.push(`  ✗ ${e.code || ''} ${e.msg}`);
  }
  if (!r.ok) L.push(`结论：不通过——${r.why.join('；')}`);
  return L.join('\n');
}
