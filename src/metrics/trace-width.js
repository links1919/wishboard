// wish trace-width：按 IPC-2221 由电流算线宽（公式在 ./widths.js），并为设计生成 netClasses 和 nets。
// 常数与 skills/wishboard-layout/references/routing.md §1.1 一致；
// test/trace-width.test.js 逐项复现该节表格（误差 ≤ 0.01 mil）。

import { DEFAULT_DT, GRADE, ipcWidthMil, mil2mm, powerTrunkWidth, groundWidth, declaredWidth } from './widths.js';
import { buildContext } from '../lint/context.js';
import { inferredPowerNets, WHOLE_BOARD_NOTE } from '../lint/power-nets.js';

export { K_OUTER, K_INNER, MIL_PER_OZ, DEFAULT_DT, GRADE, ipcWidthMil, ipcCurrentA, mil2mm, powerTrunkWidth, groundWidth, declaredWidth } from './widths.js';

/** 单次计算的结构化结果。 */
export function computeSingle({ current, dt = DEFAULT_DT, layer = 'outer', oz = 1 }) {
  const w = ipcWidthMil(current, { dt, layer, oz });
  const trunk = Math.max(GRADE.powerFloor, Math.ceil(w - 1e-9));
  const gnd = Math.max(GRADE.groundFloor, Math.ceil(w - 1e-9));
  return {
    input: { current_A: current, dt_C: dt, layer, oz },
    ipc2221: { width_mil: round2(w), width_mm: round3(mil2mm(w)) },
    recommended: {
      powerTrunk_mil: trunk,
      powerTrunk_mm: round3(mil2mm(trunk)),
      ground_mil: gnd,
      signal_mil: GRADE.signal
    }
  };
}

export function formatSingle(r) {
  const layerText = r.input.layer === 'inner' ? '内层' : '外层';
  return [
    `IPC-2221 线宽计算（${layerText}，${r.input.oz} oz，ΔT = ${r.input.dt_C} °C）`,
    `  持续电流 ${r.input.current_A} A → 最小线宽 ${r.ipc2221.width_mil.toFixed(2)} mil（${r.ipc2221.width_mm.toFixed(3)} mm）`,
    'WishBoard 推荐值（WL-RTE-002 分级，策略值，未经实板校准）：',
    `  电源干线 ≥ max(20 mil, ${r.ipc2221.width_mil.toFixed(2)} mil) → ${r.recommended.powerTrunk_mil} mil（${r.recommended.powerTrunk_mm.toFixed(3)} mm）`,
    `  地走线   ≥ max(12 mil, ${r.ipc2221.width_mil.toFixed(2)} mil) → ${r.recommended.ground_mil} mil（主要靠铺铜时的下限；承载同一回路时与干线同宽）`,
    `  信号线   ${r.recommended.signal_mil} mil（仅供对照，不用于电源）`
  ].join('\n');
}

const round2 = (v) => Math.round(v * 100) / 100;
const round3 = (v) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- 写入设计

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** design.json 中的电源网络与地网络（powers 加 nets[].power）。 */
export function powerSets(design) {
  const powers = { ...(isObj(design.powers) ? design.powers : {}) };
  for (const [name, spec] of Object.entries(isObj(design.nets) ? design.nets : {})) {
    if (isObj(spec) && (spec.power === 'up' || spec.power === 'down')) powers[name] = spec.power;
  }
  const up = Object.keys(powers).filter((n) => powers[n] === 'up');
  const down = Object.keys(powers).filter((n) => powers[n] === 'down');
  return { up, down };
}

/**
 * 根据电流生成 netClasses 和 nets 的线宽声明。
 * 电流来源：meta.layout.powerPaths[].current_mA（同一网络取最大值）；没有时用 meta.current_mA 作为所有电源网络的电流。
 * 电源网络：powerPaths 中声明的非地网络；没有 powerPaths 时用 powers 中的 up 网络，加上与 lint WL-PWR-002 相同规则推断的
 * 电池网络（名字含 BAT 的网络、锂电保护 MOSFET 的 B− 和公共漏极，见 src/lint/power-nets.js）。地网络：powers 中的 down 网络。
 */
export function planNetWidths(design, { dt = DEFAULT_DT, layer = 'outer', oz = 1, force = false } = {}) {
  const meta = isObj(design.meta) ? design.meta : {};
  const layout = isObj(meta.layout) ? meta.layout : {};
  const paths = Array.isArray(layout.powerPaths) ? layout.powerPaths.filter((p) => isObj(p) && p.net) : [];
  const { up, down } = powerSets(design);
  const grounds = new Set(down);
  const notes = [];

  const currentByNet = new Map();
  const how = new Map();
  let source;
  if (paths.length) {
    source = 'meta.layout.powerPaths[].current_mA';
    for (const p of paths) {
      const mA = Number(p.current_mA);
      if (!(mA > 0)) { notes.push(`powerPaths 中 ${p.net} 的一条路径没有 current_mA，跳过`); continue; }
      currentByNet.set(p.net, Math.max(currentByNet.get(p.net) || 0, mA));
      how.set(p.net, 'meta.layout.powerPaths');
    }
  } else if (Number(meta.current_mA) > 0) {
    source = WHOLE_BOARD_NOTE;
    for (const n of [...up, ...down]) { currentByNet.set(n, Number(meta.current_mA)); how.set(n, grounds.has(n) ? 'powers（地）' : 'powers'); }
    for (const [n, h] of inferredPowerNets(buildContext({ design }))) {
      if (currentByNet.has(n)) continue;
      currentByNet.set(n, Number(meta.current_mA));
      how.set(n, h);
    }
  } else {
    return { ok: false, error: '没有电流数据：meta.layout.powerPaths[].current_mA 和 meta.current_mA 都没有声明', notes };
  }

  // 每个网络的目标下限
  const targets = [];
  for (const [net, mA] of [...currentByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ipc = ipcWidthMil(mA / 1000, { dt, layer, oz });
    const isGnd = grounds.has(net);
    const floor = isGnd ? groundWidth(mA / 1000, { dt, layer, oz }) : powerTrunkWidth(mA / 1000, { dt, layer, oz });
    targets.push({ net, current_mA: mA, ipc_mil: round2(ipc), floor_mil: floor, kind: isGnd ? 'ground' : 'power', how: how.get(net) || '' });
  }

  const nextNets = { ...(isObj(design.nets) ? design.nets : {}) };
  const nextClasses = { ...(isObj(design.netClasses) ? design.netClasses : {}) };
  const changes = [];
  const kept = [];

  for (const t of targets) {
    const existing = declaredWidth(design, t.net);
    if (existing && !force) {
      kept.push({ net: t.net, declared: existing.width, via: existing.via, wanted: t.floor_mil });
      continue;
    }
    let spec;
    if (t.kind === 'power') {
      const cls = t.floor_mil === GRADE.powerFloor ? 'POWER' : `POWER_${t.floor_mil}MIL`;
      const userCls = isObj(design.netClasses) ? design.netClasses[cls] : undefined;
      if (isObj(userCls) && Number(userCls.width) !== t.floor_mil && !force) {
        // 用户已有同名类且宽度不同：不改它，直接写 width
        spec = { width: t.floor_mil };
      } else {
        if (!isObj(nextClasses[cls]) || Number(nextClasses[cls].width) !== t.floor_mil) {
          changes.push({ target: `netClasses.${cls}`, from: nextClasses[cls] ?? null, to: { width: t.floor_mil } });
          nextClasses[cls] = { width: t.floor_mil };
        }
        spec = { class: cls };
      }
    } else {
      spec = { width: t.floor_mil };
    }
    const prev = nextNets[t.net];
    const merged = { ...(isObj(prev) ? prev : {}) };
    delete merged.width;
    delete merged.class;
    Object.assign(merged, spec);
    if (JSON.stringify(prev ?? null) !== JSON.stringify(merged)) {
      changes.push({ target: `nets.${t.net}`, from: prev ?? null, to: merged });
      nextNets[t.net] = merged;
    }
  }

  // D002 提醒：写入后每个网络的每一段都必须 ≥ 新的下限
  const tracks = Array.isArray(design.pcb?.tracks) ? design.pcb.tracks : [];
  const nextDesign = { ...design, netClasses: nextClasses, nets: nextNets };
  const d002 = [];
  tracks.forEach((t, i) => {
    if (!isObj(t) || !t.net) return;
    const w = declaredWidth(nextDesign, t.net);
    if (w && Number(t.width) < w.width - 1e-9) {
      d002.push({ track: i, net: t.net, layer: t.layer, width: Number(t.width), floor: w.width });
    }
  });

  return { ok: true, source, inferred: !paths.length, dt, layer, oz, targets, kept, changes, d002, netClasses: nextClasses, nets: nextNets, notes };
}

/** 把 netClasses、nets 写进设计对象，保持原有键顺序，新键放在 powers 之后（没有 powers 时放在末尾）。 */
export function applyPlan(design, plan) {
  const out = {};
  let inserted = false;
  for (const [k, v] of Object.entries(design)) {
    if (k === 'netClasses' || k === 'nets') continue;
    out[k] = v;
    if (k === 'powers') {
      out.netClasses = plan.netClasses;
      out.nets = plan.nets;
      inserted = true;
    }
  }
  if (!inserted) {
    out.netClasses = plan.netClasses;
    out.nets = plan.nets;
  }
  return out;
}

export function formatPlan(plan, { wrote = null, dryRun = false } = {}) {
  const lines = [];
  lines.push(`电流来源：${plan.source}`);
  if (plan.inferred) lines.push('必做：在 meta.layout.powerPaths 中声明每条主干的起止焊盘和持续电流，然后重算（SKILL.md 第 6 步）');
  lines.push(`计算条件：${plan.layer === 'inner' ? '内层' : '外层'}，${plan.oz} oz，ΔT = ${plan.dt} °C；电源干线 ≥ max(20 mil, IPC-2221)，地 ≥ max(12 mil, IPC-2221)`);
  lines.push('目标下限：');
  for (const t of plan.targets) {
    lines.push(`  ${t.net.padEnd(10)} ${String(t.current_mA).padStart(6)} mA  IPC-2221 ${t.ipc_mil.toFixed(2).padStart(6)} mil → ${t.kind === 'ground' ? '地' : '电源干线'} ${t.floor_mil} mil${t.how ? `（${t.how}）` : ''}`);
  }
  if (plan.kept.length) {
    lines.push('保留用户已有声明（未加 --force，不覆盖）：');
    for (const k of plan.kept) {
      const warn = k.declared < k.wanted ? `，低于建议值 ${k.wanted} mil` : '';
      lines.push(`  ${k.net}：${k.declared} mil（${k.via}）${warn}`);
    }
  }
  lines.push(plan.changes.length ? '改动清单：' : '改动清单：无');
  for (const c of plan.changes) lines.push(`  ${c.target}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`);
  if (plan.d002.length) {
    lines.push(`注意：以下 ${plan.d002.length} 段现有走线比新下限窄，写入后官方 DRC 会报 D002（nets 的线宽对整个网络的每一段都生效）：`);
    for (const d of plan.d002) lines.push(`  pcb.tracks[${d.track}] ${d.net} 层 ${d.layer} 宽 ${d.width} mil < ${d.floor} mil`);
  } else {
    lines.push('现有走线全部满足新下限，写入后不会新增 D002。');
  }
  for (const n of plan.notes) lines.push(`说明：${n}`);
  if (wrote) lines.push(`已写入：${wrote}`);
  else if (dryRun) lines.push('未写入任何文件（没有指定 --out）。');
  return lines.join('\n');
}
