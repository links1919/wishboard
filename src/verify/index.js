import { assist } from '../assist.js';
// wish verify：把各项检查汇总成一个结论。通过时工作目录进入“已校验”（verified）；done 要等第 10 步 export。
// 关卡：流水线（前面的步骤都通过了吗）、规格达标（从实际器件值反算指标）、布局质量（wish lint-pcb）、官方检查（临时副本上运行），
// 有 --work 时还有客户端检查（第 8 步的客户端 PCB DRC、原理图 DRC、铺铜结果；没有结果时跳过）。
// 每个关卡的结论是 pass / fail / skip；有一个 fail 总结论就是 fail，没有 fail 且至少一个 pass 才是 pass。
import fs from 'node:fs';
import path from 'node:path';
import { InputError, loadDesign, loadGeometry, loadRules, DEFAULT_RULES, displayPath } from '../lint/load.js';
import { runLint } from '../lint/index.js';
import { readJsonFile } from '../pipeline/files.js';
import { STATE_FILE, loadState } from '../pipeline/state.js';
import { STEPS, applicable } from '../pipeline/steps.js';
import { isImplemented } from '../pipeline/runner.js';
import { deriveMetrics, metricText } from './derive.js';
import { findSkill, runOfficial, projectDirOf } from './official.js';
import { mustUnknownHint } from './layout-hints.js';
import { version } from '../cli/common.js';

export const GATE_CN = { pipeline: '流水线', spec: '规格达标', layout: '布局质量', official: '官方检查', client: '客户端检查' };
export const CLIENT_WAIT_TEXT = '需要嘉立创EDA专业版 ≥ 4.1.126';
export const VERDICT_CN = { pass: '通过', fail: '不通过', skip: '跳过' };
const TOP_N = 5;

/** 解析输入文件：--work 下的默认文件名，单独给出的参数优先。 */
export function resolveInputs({ work = null, spec, design, geometry, project }) {
  const inWork = (name) => (work && fs.existsSync(path.join(work, name)) ? path.join(work, name) : null);
  const r = {
    work,
    spec: spec || inWork('spec.json'),
    design: design || inWork('design.json'),
    geometry: geometry || inWork('geometry.json'),
    project: project || inWork('project')
  };
  if (!r.design) {
    throw new InputError(work
      ? `工作目录里还没有 design.json（先完成第 4 步 compose）；可以用 --design 指定`
      : 'verify 需要 --design <design.json>，或 --work <工作目录>');
  }
  for (const k of ['spec', 'design', 'geometry']) if (r[k] && !fs.existsSync(r[k])) throw new InputError(`找不到 --${k} 文件：${r[k]}`);
  if (r.project && projectDirOf(r.project).error) throw new InputError(projectDirOf(r.project).error);
  return r;
}

function pipelineGate(work) {
  if (!work || !fs.existsSync(path.join(work, STATE_FILE))) {
    return { id: 'pipeline', verdict: 'skip', summary: work ? '工作目录里没有 state.json' : '没有 --work，不检查流水线', items: [] };
  }
  const state = loadState(work);
  const before = STEPS.filter((s) => s.id !== 'verify' && s.id !== 'export' && applicable(s, state.level));
  const pending = before.filter((s) => !['passed', 'skipped'].includes(state.steps[s.id].status));
  // 需要客户端的步骤（第 8 步 build）还没做时，原因写成“需要客户端”：离线工具做不了，有客户端时由 wish check 执行（任务 04）
  const clientWait = (s) => (s.needsClient && state.steps[s.id].status === 'pending' ? `第 ${s.n} 步 ${s.id} 需要客户端` : null);
  const items = pending.map((s) => ({
    level: 'error', text: clientWait(s) || `第 ${s.n} 步 ${s.id} 还没有通过（${state.steps[s.id].status}）`,
    fix: clientWait(s) ? '有客户端时运行 wish check 执行这一步；没有客户端就停在这里（离线部分已完成）' : isImplemented(s.id) ? '运行 wish next 看当前步骤' : `这一步尚未实现（${s.plannedIn || '未排期'}）`
  }));
  return {
    id: 'pipeline', verdict: pending.length ? 'fail' : 'pass', level: state.level,
    summary: pending.length ? `${pending.length} 个步骤还没有通过，第一个是第 ${pending[0].n} 步 ${pending[0].id}` : `第 1～8 步都已通过或跳过（档位 ${state.level}）`,
    items
  };
}

function specGate(specFile, design) {
  if (!specFile) return { id: 'spec', verdict: 'skip', summary: '没有 spec.json（--spec），不核对指标', items: [], metrics: [] };
  const r = readJsonFile(specFile);
  if (!r.ok) {
    const why = r.missing ? '文件不存在' : `不是合法 JSON（第 ${r.parse.line} 行第 ${r.parse.col} 列）`;
    return { id: 'spec', verdict: 'fail', summary: `spec.json ${why}`, items: [{ level: 'error', text: `spec.json ${why}`, fix: '先通过第 1 步' }], metrics: [] };
  }
  const { items: metrics, notes } = deriveMetrics(design, r.data);
  const n = (s) => metrics.filter((m) => m.status === s).length;
  const [p, f, u] = [n('pass'), n('fail'), n('unchecked')];
  const items = metrics.filter((m) => m.status !== 'pass').map((m) => ({
    level: m.status === 'fail' ? 'error' : 'warning', text: metricText(m),
    fix: m.status === 'fail' ? `用 wish calc 反算器件值（spec ${m.where}）` : null
  }));
  const verdict = f ? 'fail' : p ? 'pass' : 'skip';
  const summary = metrics.length ? `${p} 项达标，${f} 项不达标，${u} 项无法核对` : 'spec 里没有量化指标';
  return { id: 'spec', verdict, summary, items, metrics, notes };
}

export const NO_GEOMETRY_FIX = '缺少 geometry.json，先运行 compose，或用官方 `build.js --geometry` 导出';

/**
 * 布局关卡（最终关卡，比单独运行 wish lint-pcb 严格）：
 *   - 没有 PCB 布局（pcb.place 为空）或没有 geometry → 不通过；
 *   - must 级“不通过”和“无法判断”都算不通过，“无法判断”的修改建议写明在 meta.layout 里补什么声明；
 *   - should 级的不通过和无法判断不卡关，只计入通过率（质量分）。
 */
function layoutGate(design, geometryFile, enabled) {
  const geometry = geometryFile ? loadGeometry(geometryFile) : null;
  const rulesDoc = loadRules(DEFAULT_RULES);
  const report = runLint({ design, geometry, rulesDoc, assist: enabled });
  const of = (status, sev) => report.results.filter((r) => r.status === status && r.severity === sev);
  const [mustFail, mustUnknown, shouldFail, shouldUnknown] = [of('fail', 'must'), of('unknown', 'must'), of('fail', 'should'), of('unknown', 'should')];
  const pr = report.summary.passRate;
  const c = report.summary.counts;
  const placed = design.pcb && design.pcb.place && Object.keys(design.pcb.place).length > 0;
  const line = (r, tag, ev) => `${r.id} ${r.title}（${r.severity}，${tag}）：${ev.slice(0, 2).join('；')}`;
  const items = [];
  if (!placed) items.push({ level: 'error', code: 'NO-PLACE', text: 'design.json 没有 PCB 布局（pcb.place 为空），布局质量无从检查', fix: '先完成第 5、6 步（摆放并展开布局）' });
  if (!geometry) items.push({ level: 'error', code: 'NO-GEOMETRY', text: '没有 geometry.json：需要焊盘、外框、钻孔的规则都无法判断，最终关卡不放过', fix: NO_GEOMETRY_FIX });
  for (const r of mustFail) items.push({ level: 'error', code: r.id, text: line(r, '不通过', r.evidence || []), fix: r.fix || null });
  if (geometry) {
    for (const r of mustUnknown) {
      const h = mustUnknownHint(r);
      items.push({ level: 'error', code: r.id, unknown: true, text: line(r, '无法判断', h.evidence), fix: h.fix });
    }
  }
  for (const r of shouldFail) items.push({ level: 'warning', code: r.id, text: line(r, '不通过', r.evidence || []), fix: r.fix || null });
  for (const r of shouldUnknown) items.push({ level: 'warning', code: r.id, unknown: true, text: line(r, '无法判断', r.evidence || []), fix: r.fix || null });
  // 第 6 步展开后、第 7 步布线前，块间网络记在 meta.wishboard.unrouted 里——列为“待布线”，不算失败（第 7 步 wish route 布完就没有了）
  const unrouted = (design.meta && design.meta.wishboard && Array.isArray(design.meta.wishboard.unrouted)) ? design.meta.wishboard.unrouted : [];
  for (const n of unrouted) items.push({ level: 'info', code: 'UNROUTED', text: `待布线：${n.net}（${(n.blocks || []).join(' ↔ ')}），第 7 步由 wish route 布线，不算失败`, fix: null });
  const blocking = !placed || !geometry || mustFail.length || mustUnknown.length;
  const rate = `质量分（通过率）${pr.pass}/${pr.of}${pr.of ? `（${(pr.ratio * 100).toFixed(1)} %）` : ''}`;
  const head = [!placed ? '没有 PCB 布局' : null, !geometry ? '缺少 geometry.json' : null].filter(Boolean);
  return {
    id: 'layout', verdict: blocking ? 'fail' : 'pass',
    summary: `${head.length ? `${head.join('；')}；` : ''}${rate}；must 级不通过 ${mustFail.length} 条、无法判断 ${mustUnknown.length} 条（都算不通过）；`
      + `should 级不通过 ${shouldFail.length} 条、无法判断 ${shouldUnknown.length} 条（不卡关，只计入通过率）`
      + `${unrouted.length ? `；块间待布线 ${unrouted.length} 个网络（不算失败）` : ''}`,
    counts: c, passRate: pr,
    must: { fail: mustFail.map((r) => r.id), unknown: mustUnknown.map((r) => r.id) },
    should: { fail: shouldFail.map((r) => r.id), unknown: shouldUnknown.map((r) => r.id) },
    unrouted,
    items,
    notes: geometry ? [] : [`没有提供 geometry（--geometry 或工作目录里的 geometry.json）。${NO_GEOMETRY_FIX}`]
  };
}

function officialGate(projectFile, designFile, { requireOfficial, skillOptions }) {
  const failOrSkip = (summary) => ({
    id: 'official', verdict: requireOfficial ? 'fail' : 'skip', summary: requireOfficial ? `${summary}（加了 --require-official，算不通过）` : summary,
    items: requireOfficial ? [{ level: 'error', text: summary, fix: '提供 --project，并安装官方 easyeda-eprj3 Skill 或设置 WISH_EPRJ3_DIR' }] : [], skill: null, checks: []
  });
  if (!projectFile) return failOrSkip('没有提供工程（--project），不运行官方检查');
  const skill = findSkill(skillOptions || {});
  if (skill.notFound) return { ...failOrSkip('跳过（未找到官方 Skill）'), tried: skill.tried };
  const { checks } = runOfficial({ skill, project: projectFile, design: designFile });
  const items = [];
  for (const c of checks) {
    for (const e of c.errors) items.push({ level: 'error', code: c.id, text: `${c.id}${e.code ? ` ${e.code}` : ''}：${e.msg}`, fix: e.fix || null });
  }
  for (const c of checks) {
    for (const w of c.warnings) items.push({ level: 'warning', code: c.id, text: `${c.id}${w.code ? ` ${w.code}` : ''}：${w.msg}`, fix: w.fix || null });
  }
  const bad = checks.filter((c) => c.status !== 'pass');
  // 已识别的误报（目前只有 validate 的空记录体删除记录）：不进 items，在报告里单列一节
  const knownFalse = checks.flatMap((c) => (c.knownFalse || []).map((x) => ({ check: c.id, ...x })));
  const st = (c) => `${c.id} ${c.status === 'pass' ? '通过' : c.status === 'fail' ? '不通过' : '运行失败'}${c.knownFalse && c.knownFalse.length ? `（已识别的误报 ${c.knownFalse.length} 条）` : ''}`;
  return {
    id: 'official', verdict: bad.length ? 'fail' : 'pass',
    summary: checks.map(st).join('，'),
    skill, checks, items, knownFalse
  };
}

/**
 * 客户端检查关卡（任务 04）：汇总第 8 步在客户端里得到的 PCB DRC、原理图 DRC 和铺铜结果
 * （<work>/reports/pcb-drc.json、sch-drc.json、pour.json，由 src/client/stage.js 写出）。
 *   - 只在有 --work 时出现（结果都在工作目录里）；
 *   - 三项结果都没有（没有客户端，或第 8 步还没做）→ 跳过；某一项没有 → 这一项记“跳过”，不算不通过；
 *   - 第 8 步在 state.json 里是 pending（design.json 改过后被作废）→ 旧结果已过期，整关跳过，等第 8 步重做。
 * 不通过的条件与第 8 步一致：PCB DRC 有违规、原理图 DRC 有 fatal/error、铺铜网络没有全部连通。
 */
export function clientGate(work) {
  const reports = path.join(work, 'reports');
  const read = (name) => { const r = readJsonFile(path.join(reports, name)); return r.ok ? r.data : null; };
  const [pcb, sch, pour] = [read('pcb-drc.json'), read('sch-drc.json'), read('pour.json')];
  const skip = (summary) => ({ id: 'client', verdict: 'skip', summary, items: [], parts: {} });
  if (!pcb && !sch && !pour) return skip(`没有第 8 步的客户端结果（reports/pcb-drc.json、sch-drc.json、pour.json）；${CLIENT_WAIT_TEXT}，没有客户端时跳过`);
  const state = fs.existsSync(path.join(work, STATE_FILE)) ? loadState(work) : null;
  if (state && state.steps.build && state.steps.build.status === 'pending') {
    return skip('reports/ 里的客户端结果来自上一次构建，design.json 之后改过（第 8 步待重做），旧结果不算');
  }
  const items = [];
  const parts = {};
  const at = (v) => (v.at ? `(${v.at.join(', ')})` : '位置未知');
  if (pcb) {
    parts.pcbDrc = { verdict: pcb.count === 0 && pcb.ok !== false ? 'pass' : 'fail', count: pcb.count, ruleSet: pcb.ruleSet || null, log: pcb.log ?? null };
    for (const v of (pcb.violations || []).slice(0, 10)) {
      items.push({ level: 'error', code: 'PCB-DRC', text: `客户端 PCB DRC：${v.rule}，${at(v)}，第 ${(v.layers || []).join('/') || '?'} 层${v.refs && v.refs.length ? `，${v.refs.join('、')}` : ''}${v.net ? `（网络 ${v.net}）` : ''}`, fix: '改布局或走线后从对应步骤重来，第 8 步会重新构建、铺铜、DRC；详情见 reports/pcb-drc.json' });
    }
    if (pcb.count > 10) items.push({ level: 'error', code: 'PCB-DRC', text: `客户端 PCB DRC 另有 ${pcb.count - 10} 条违规`, fix: '见 reports/pcb-drc.json' });
    if (pcb.ok === false && !pcb.count) items.push({ level: 'error', code: 'PCB-DRC', text: '客户端 PCB DRC 没有完成', fix: '重新运行第 8 步' });
  } else parts.pcbDrc = { verdict: 'skip' };
  if (sch) {
    const c = sch.counts || {};
    parts.schDrc = { verdict: sch.ok ? 'pass' : 'fail', counts: c, log: sch.log ?? null };
    for (const v of (sch.violations || []).filter((x) => x.level === 'fatal' || x.level === 'error').slice(0, 10)) {
      items.push({ level: 'error', code: 'SCH-DRC', text: `客户端原理图 DRC（${v.level}）：${v.rule}${v.refs && v.refs.length ? `，${v.refs.join('、')}` : ''}${v.text ? `：${v.text}` : ''}`, fix: '原理图来自功能块模板（blocks/<块>/block.json 的 sch），报告给开发者' });
    }
    for (const v of (sch.violations || []).filter((x) => x.level === 'warning').slice(0, 5)) {
      items.push({ level: 'warning', code: 'SCH-DRC', text: `客户端原理图 DRC（警告）：${v.rule}${v.refs && v.refs.length ? `，${v.refs.join('、')}` : ''}`, fix: null });
    }
  } else parts.schDrc = { verdict: 'skip' };
  if (pour) {
    const bad = Object.entries(pour.connected || {}).filter(([, c]) => c !== true).map(([n]) => n);
    const empty = (pour.layers || []).filter((l) => l.regions === 0);
    parts.pour = { verdict: bad.length || empty.length ? 'fail' : 'pass', connected: pour.connected, layers: pour.layers, log: pour.log ?? null };
    for (const n of bad) items.push({ level: 'error', code: 'POUR', text: `铺铜后 ${n} 没有全部连通（剩 ${(pour.ratlines && pour.ratlines.byNet && pour.ratlines.byNet[n]) || '?'} 条飞线）`, fix: `给没连上的 ${n} 焊盘加扇出或缝合过孔（第 7 步），重新运行第 8 步` });
    for (const l of empty) items.push({ level: 'error', code: 'POUR', text: `${l.net} 第 ${l.layer} 层铺不出铜`, fix: '检查 meta.layout.pours' });
    for (const l of pour.layers || []) {
      if (l.islands) items.push({ level: 'info', code: 'POUR', text: `${l.net} 第 ${l.layer} 层：${l.regions} 块铜，删除了 ${l.islands} 个孤岛`, fix: null });
    }
  } else parts.pour = { verdict: 'skip' };
  const CN = { pcbDrc: 'PCB DRC', schDrc: '原理图 DRC', pour: '铺铜' };
  const desc = (k, p) => {
    if (p.verdict === 'skip') return `${CN[k]}没有结果（跳过）`;
    if (k === 'pcbDrc') return `${CN[k]} ${p.count} 条违规`;
    if (k === 'schDrc') return `${CN[k]} ${p.counts.fatal || 0} 致命 / ${p.counts.error || 0} 错误 / ${p.counts.warning || 0} 警告`;
    const nets = Object.entries(p.connected || {}).map(([n, c]) => `${n}${c === true ? '全部连通' : '没有连通'}`);
    const isl = (p.layers || []).reduce((s, l) => s + (l.islands || 0), 0);
    return `${CN[k]}${nets.join('、') || '—'}（删除孤岛 ${isl} 个）`;
  };
  const verdicts = Object.values(parts).map((p) => p.verdict);
  return {
    id: 'client', verdict: verdicts.includes('fail') ? 'fail' : verdicts.includes('pass') ? 'pass' : 'skip',
    summary: Object.entries(parts).map(([k, p]) => desc(k, p)).join('；'),
    parts, items
  };
}

/** 最需要先修的几项：先看流水线，再看官方和客户端的错误、指标不达标、布局 must，最后是警告。 */
export function topFixes(gates, n = TOP_N) {
  const order = [['pipeline', 'error'], ['official', 'error'], ['client', 'error'], ['spec', 'error'], ['layout', 'error'], ['layout', 'warning'], ['official', 'warning'], ['client', 'warning']];
  const out = [];
  for (const [gid, level] of order) {
    const g = gates.find((x) => x.id === gid);
    if (!g || g.verdict === 'skip') continue;
    for (const it of g.items.filter((x) => x.level === level)) out.push({ gate: gid, ...it });
  }
  return out.slice(0, n);
}

/**
 * 运行全部关卡。
 * @param {{work?, assist?, spec?, design?, geometry?, project?, requireOfficial?, skillOptions?, now?}} o
 */
export function runVerify(o) {
  const inputs = resolveInputs(o);
  const design = loadDesign(inputs.design);
  const gates = [
    pipelineGate(inputs.work),
    specGate(inputs.spec, design),
    layoutGate(design, inputs.geometry, o.assist || (inputs.work && assist(path.join(inputs.work, 'ui')))),
    officialGate(inputs.project, inputs.design, { requireOfficial: !!o.requireOfficial, skillOptions: o.skillOptions })
  ];
  if (inputs.work) gates.push(clientGate(inputs.work));
  const verdict = gates.some((g) => g.verdict === 'fail') ? 'fail' : gates.some((g) => g.verdict === 'pass') ? 'pass' : 'skip';
  const official = gates.find((g) => g.id === 'official');
  return {
    schema: 'wishboard-verify/1',
    time: (o.now || new Date()).toISOString(),
    tool: { name: 'wishboard', version: version() },
    official_skill: official.skill ? { version: official.skill.version, from: official.skill.from, dir: displayPath(official.skill.dir) } : null,
    inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v ? displayPath(v) : null])),
    verdict,
    gates,
    top: verdict === 'fail' ? topFixes(gates) : []
  };
}
