// wish compose（流水线第 4 步）：spec.json + blocks.json → design.json（还没有布局）、geometry.json、bom.json。
//
//   - 全局位号：按功能流向的块顺序，按前缀（R、C、U……）重新编号；映射表写进 design.meta.wishboard.refMap。
//     工作目录里已有 refMap 时沿用（任务 05 的增量修订要求位号稳定），新器件取同前缀里没用过的最小号。
//   - 网络：端口网络换成 blocks.json 里的系统网络名；块内部网络加实例前缀（例如 chg 的 PROG → CHG_PROG）。
//     官方 scripts/lib/design.js 对网络名只有一条约束：NC、DNC、N/C 表示不接；所以 NC 原样保留，其余都是大写字母数字下划线。
//   - 原理图：各块的原理图框按功能流向排成行（./sch-layout.js），导线、标签、电源符号一起平移。
//   - 线宽：由端口电流生成 meta.layout.powerPaths，再调用 src/metrics/trace-width.js 写 netClasses 和 nets。
//   - expect：块里声明的 valueRange，加上由 spec 指标范围反推的器件取值范围（例如由充电电流 0.25～0.4 A 反推 R3）。
//   - 确定性：同样的输入得到逐字节相同的输出（不写时间戳，键顺序固定）。
import { checkArchitecture } from '../blocks/architecture.js';
import { instantiate } from '../blocks/instantiate.js';
import { issue } from '../pipeline/issues.js';
import { PCB_RULE_DEFAULTS } from '../lint/context.js';
import { planNetWidths, applyPlan } from '../metrics/trace-width.js';
import { groundWidth, declaredWidth, GRADE } from '../metrics/widths.js';
import { FUNCS } from '../metrics/registry.js';
import { allMetrics, metricRange } from '../spec/metric-keys.js';
import { toSI, formatPart, sig, parseValue } from '../metrics/units.js';
import { mm2mil } from '../geom/index.js';
import { layoutFrames, translateSch } from './sch-layout.js';
import { version } from '../cli/common.js';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const NC = /^(D?NC\d*|N\/C)$/i;
export const prefixOf = (ref) => /^[A-Z]+/.exec(ref)[0];

/** 功能流向的排序：输入接口在前，然后按 spec.functions 的顺序，机械件最后；同级按 blocks.json 的顺序。 */
export function flowOrder(spec, items) {
  const kinds = (spec && Array.isArray(spec.functions) ? spec.functions : []).map((f) => f && f.kind);
  const rank = (cat) => {
    if (cat === 'power-input' || cat === 'connector') return -1;
    if (cat === 'mechanical') return 1000;
    const i = kinds.indexOf(cat);
    return i >= 0 ? i : 500;
  };
  return items.map((x, i) => ({ x, i, r: rank(x.block.category) })).sort((a, b) => a.r - b.r || a.i - b.i).map((o) => o.x);
}

/** 分配全局位号。prev：上次的 refMap（"实例.本地位号" → 全局位号）。 */
export function assignRefs(ordered, prev = {}) {
  const used = new Set();
  const map = {};
  for (const x of ordered) {
    for (const p of x.inst.parts) {
      const key = `${x.id}.${p.id}`;
      const g = prev[key];
      if (g && !used.has(g) && prefixOf(g) === prefixOf(p.id)) { map[key] = g; used.add(g); }
    }
  }
  for (const x of ordered) {
    for (const p of x.inst.parts) {
      const key = `${x.id}.${p.id}`;
      if (map[key]) continue;
      const pre = prefixOf(p.id);
      let n = 1;
      while (used.has(`${pre}${n}`)) n += 1;
      map[key] = `${pre}${n}`;
      used.add(map[key]);
    }
  }
  return map;
}

/** 一个实例的网络映射：本地网络名 → 全局网络名。 */
export function netMapper(instId, block, ports) {
  const portNet = new Map();
  for (const [pname, def] of Object.entries(block.ports)) {
    const sys = ports[pname];
    if (sys && sys !== 'NC') portNet.set(def.net, sys);
  }
  const pre = instId.toUpperCase();
  return (local) => {
    if (local === undefined || local === null) return local;
    if (NC.test(local)) return local;
    if (portNet.has(local)) return portNet.get(local);
    return `${pre}_${local}`;
  };
}

/** 单调函数反求：metric(x) 落在 [lo, hi] 时 x 的范围（其他参数不变）。在 x/100～x×100 的对数区间内二分。 */
function invertRange(fn, outKey, args, argKey, lo, hi) {
  const x0 = args[argKey];
  const f = (x) => { try { return FUNCS[fn].forward({ ...args, [argKey]: x })[outKey]; } catch { return NaN; } };
  const a = x0 / 100;
  const b = x0 * 100;
  const inc = f(b) > f(a);
  const solve = (target) => {
    let l = Math.log(a); let h = Math.log(b);
    for (let i = 0; i < 80; i += 1) {
      const m = (l + h) / 2;
      if ((f(Math.exp(m)) < target) === inc) l = m; else h = m;
    }
    return Math.exp((l + h) / 2);
  };
  const ends = [lo === null ? null : solve(lo), hi === null ? null : solve(hi)].filter((v) => v !== null && Number.isFinite(v));
  if (ends.length !== 2) return null;
  return [Math.min(...ends), Math.max(...ends)];
}

/**
 * 合成。
 * @param {{spec, blocksDoc, library, prevRefMap?, checkArch?}} o
 * @returns {{ok, issues, notes, design?, geometry?, bom?}}
 */
export function compose({ spec, blocksDoc, library, prevRefMap = null, checkArch = true }) {
  const issues = [];
  const notes = [];
  const arch = checkArchitecture({ doc: blocksDoc, spec, library });
  // checkArch: false 只给 wish block check 用——单独一个块的用电端口没有供电，第 3 步的电源检查必然不通过
  const archErrors = checkArch ? arch.issues.filter((i) => i.level === 'error') : [];
  if (archErrors.length) {
    for (const e of archErrors) issues.push(e);
    issues.push(issue('COMP-A01', 'error', 'blocks.json', `第 3 步的检查没有通过（${archErrors.length} 个错误），无法合成`, '先回到第 3 步修好 blocks.json'));
    return { ok: false, issues, notes };
  }

  // ---------------------------------------------------------------- 实例化
  const items = [];
  for (const it of blocksDoc.instances) {
    const block = library.blocks.get(it.block).block;
    const inst = instantiate(block, it.params || {});
    for (const p of inst.problems) issues.push(issue(p.code, 'error', `instances（${it.id}）.params.${p.param}`, p.msg, p.fix));
    const lack = ['sch', 'pcb', 'geometry'].filter((k) => !block[k]);
    if (lack.length) {
      issues.push(issue('COMP-B01', 'error', `instances（${it.id}）.block`, `功能块 ${block.id} 没有 ${lack.join('、')}（原理图模板、PCB 模板、几何缓存），只能做架构检查，不能合成${block.test_only ? '（这是仅测试用的块）' : ''}`, '换一个完整的功能块（wish blocks list），或先给这个块补上模板'));
    }
    items.push({ id: it.id, it, block, inst });
  }
  if (issues.some((i) => i.level === 'error')) return { ok: false, issues, notes };
  const ordered = flowOrder(spec, items);
  const refMap = assignRefs(ordered, prevRefMap || {});
  if (prevRefMap && Object.keys(prevRefMap).length) notes.push(`沿用已有的 refMap（${Object.keys(prevRefMap).length} 项）`);

  // ---------------------------------------------------------------- 器件、网络、电源
  const parts = [];
  const powers = {};
  const nets = {};
  const blocks = [];
  const geoParts = [];
  const geoFps = [];
  const titles = new Map();
  const nominal = (net) => {
    const r = arch.netVoltages[net];
    return r ? (r[0] + r[1]) / 2 : null;
  };
  for (const x of ordered) {
    const mapNet = netMapper(x.id, x.block, x.it.ports);
    const mapRef = (r) => refMap[`${x.id}.${r}`];
    x.mapNet = mapNet;
    x.mapRef = mapRef;
    for (const p of x.inst.parts) {
      const q = { ...p, id: mapRef(p.id), pins: Object.fromEntries(Object.entries(p.pins).map(([k, v]) => [k, mapNet(v)])) };
      parts.push(q);
    }
    for (const [n, dir] of Object.entries(x.inst.powers)) powers[mapNet(n)] = dir;
    for (const [pname, def] of Object.entries(x.block.ports)) {
      const sys = x.it.ports[pname];
      if (!sys || sys === 'NC') continue;
      if (def.role === 'gnd') powers[sys] = 'down';
      else if ((def.role === 'power-in' || def.role === 'power-out') && powers[sys] === undefined) powers[sys] = 'up';
    }
    for (const [n, spec0] of Object.entries(x.inst.nets)) {
      const g = mapNet(n);
      const prev = nets[g];
      if (!prev || (Number(spec0.width) || 0) > (Number(prev.width) || 0)) nets[g] = { ...spec0 };
    }
    let title = x.block.title;
    if (titles.has(title)) title = `${title}（${x.id}）`;
    titles.set(title, x.id);
    x.title = title;
    blocks.push({ title, parts: x.inst.parts.map((p) => mapRef(p.id)), desc: `${x.block.id} ${x.block.version}，实例 ${x.id}` });
    const pinsOf = new Map(x.inst.parts.map((p) => [p.id, p.pins]));
    for (const gp of x.inst.geometry.parts || []) {
      const pins = pinsOf.get(gp.ref) || {};
      geoParts.push({ ...gp, ref: mapRef(gp.ref), pins: (gp.pins || []).map((pin) => ({ ...pin, net: pins[pin.num] !== undefined ? mapNet(pins[pin.num]) : pin.net })) });
    }
    for (const fp of x.inst.geometry.footprints || []) {
      const pins = pinsOf.get(fp.ref) || {};
      geoFps.push({ ...fp, ref: mapRef(fp.ref), pads: (fp.pads || []).map((pd) => ({ ...pd, net: pins[pd.num] !== undefined ? mapNet(pins[pd.num]) : pd.net })) });
    }
  }
  // 地在最后（与官方示例习惯一致）
  const powersSorted = Object.fromEntries([...Object.entries(powers).filter(([, d]) => d === 'up'), ...Object.entries(powers).filter(([, d]) => d === 'down')]);

  // ---------------------------------------------------------------- 原理图
  const frameKeys = ordered.map((x, i) => ({ key: String(i + 1), x, w: x.inst.sch.frame[2] - x.inst.sch.frame[0], h: x.inst.sch.frame[3] - x.inst.sch.frame[1] }));
  const frames = layoutFrames(frameKeys);
  const sch = { place: {}, wires: [], flags: [], frames: {} };
  for (const f of frameKeys) {
    const [fx1, fy1, fx2, fy2] = frames.get(f.key);
    const s = f.x.inst.sch;
    const t = translateSch(s, fx1 - s.frame[0], fy1 - s.frame[1], { mapNet: f.x.mapNet, mapRef: f.x.mapRef });
    Object.assign(sch.place, t.place);
    sch.wires.push(...t.wires);
    sch.flags.push(...t.flags);
    sch.frames[f.key] = [fx1, fy1, fx2, fy2];
  }

  // ---------------------------------------------------------------- 电源主干（powerPaths）与线宽
  const powerPaths = [];
  const portList = [];
  for (const x of ordered) {
    for (const [pname, p] of Object.entries(x.inst.ports)) {
      const sys = x.it.ports[pname];
      if (!sys || sys === 'NC') continue;
      portList.push({ x, pname, p, sys, pad: p.pad ? `${x.mapRef(p.pad.split('.')[0])}.${p.pad.split('.')[1]}` : null });
    }
  }
  const sysNets = [...new Set(portList.map((q) => q.sys))];
  for (const net of sysNets) {
    const src = portList.filter((q) => q.sys === net && q.p.role === 'power-out');
    const sinks = portList.filter((q) => q.sys === net && q.p.role === 'power-in');
    if (src.length !== 1 || !src[0].pad) continue;
    for (const s of sinks) {
      if (!s.pad) continue;
      const mA = s.p.current_mA ?? src[0].p.current_mA;
      if (!(mA > 0)) continue;
      powerPaths.push({ net, from: src[0].pad, to: s.pad, current_mA: Math.round(Math.min(mA, src[0].p.current_mA ?? mA) * 10) / 10, source: `${src[0].x.id}.${src[0].pname} → ${s.x.id}.${s.pname}` });
    }
  }
  for (const x of ordered) {
    for (const pp of x.inst.pcb.powerPaths || []) {
      const ref = (pad) => `${x.mapRef(pad.split('.')[0])}.${pad.split('.')[1]}`;
      const cur = typeof pp.current_mA === 'number' ? pp.current_mA : Number(String(pp.current_mA).replace(/mA$/i, ''));
      powerPaths.push({ net: x.mapNet(pp.net), from: ref(pp.from), to: [].concat(pp.to).map(ref).length === 1 ? ref([].concat(pp.to)[0]) : [].concat(pp.to).map(ref), current_mA: cur, source: `${x.id} 块内` });
    }
  }
  const maxI = Math.max(0, ...powerPaths.map((p) => p.current_mA));
  for (const [n, d] of Object.entries(powersSorted)) {
    if (d === 'down' && !nets[n]) nets[n] = { width: groundWidth(maxI / 1000) };
  }

  // ---------------------------------------------------------------- 指标绑定与 expect
  const metrics = {};
  const valueRange = [];
  const portVoltage = (x, port) => nominal(x.it.ports[port]);
  for (const x of ordered) {
    for (const [key, m] of Object.entries(x.inst.metrics)) {
      const args = {};
      for (const [a, v] of Object.entries(m.args)) {
        if (v.ref) args[a] = x.mapRef(v.ref);
        else if (v.port) { const pv = portVoltage(x, v.port); args[a] = pv === null ? null : Math.round(pv * 1000) / 1000; } else args[a] = v.value ?? null;
      }
      const name = metrics[key] ? `${key}@${x.id}` : key;
      metrics[name] = { fn: m.fn, ...(m.out !== name ? { out: m.out } : {}), args, instance: x.id };
    }
    for (const vr of x.inst.expect.valueRange || []) valueRange.push({ ...vr, ref: x.mapRef(vr.ref) });
  }
  // 由 spec 指标范围反推单个器件的取值范围（其他器件取当前值）
  const partsById = new Map(parts.map((p) => [p.id, p]));
  if (spec) {
    for (const { metric: sm } of allMetrics(spec)) {
      const want = metricRange(sm, toSI);
      if (!want) continue;
      const bind = metrics[sm.key];
      if (!bind) continue;
      const f = FUNCS[bind.fn];
      const si = {};
      let ok = true;
      for (const [a, v] of Object.entries(bind.args)) {
        if (typeof v === 'string' && partsById.has(v)) {
          const pv = parseValue(partsById.get(v).value, f.args[a] || undefined);
          si[a] = pv.ok ? pv.si : null;
        } else si[a] = typeof v === 'number' ? v : null;
        if (si[a] === null || !Number.isFinite(si[a])) ok = false;
      }
      if (!ok) continue;
      for (const [a, v] of Object.entries(bind.args)) {
        if (typeof v !== 'string' || !partsById.has(v)) continue;
        if (valueRange.some((q) => q.ref === v)) continue;
        const dim = f.args[a];
        if (dim !== 'resistance' && dim !== 'capacitance') continue;
        const r = invertRange(bind.fn, bind.out || sm.key, si, a, want.min, want.max);
        if (!r) continue;
        valueRange.push({ ref: v, min: fmtRange(r[0], dim, 'down'), max: fmtRange(r[1], dim, 'up'), why: `由 spec ${sm.key} ${want.min ?? '−∞'}～${want.max ?? '+∞'} 反推（其他器件取当前值）` });
      }
    }
  }
  const expect = {};
  if (ordered.some((x) => x.inst.expect.decoupling)) expect.decoupling = true;
  if (valueRange.length) expect.valueRange = valueRange.map(({ ref, min, max }) => ({ ref, min, max }));

  // ---------------------------------------------------------------- design.json
  const mech = (spec && spec.mechanical) || {};
  const wmm = Number(mech.max_width_mm) > 0 ? Number(mech.max_width_mm) : 50;
  const hmm = Number(mech.max_height_mm) > 0 ? Number(mech.max_height_mm) : 30;
  const instances = {};
  for (const x of ordered) {
    instances[x.id] = {
      block: x.block.id, version: x.block.version, title: x.title,
      params: Object.fromEntries(Object.entries(x.inst.values).map(([k, v]) => [k, v.derived ? { value: v.text, derived: v.derived.fn } : v.raw])),
      ports: { ...x.it.ports }
    };
  }
  let design = {
    name: (spec && spec.name) || 'wishboard',
    meta: {
      function: (spec && spec.function) || '',
      current_mA: (spec && spec.power && spec.power.current_mA) || maxI || undefined,
      wishboard: {
        tool: `wishboard ${version()}`,
        stage: 'compose',
        refMap,
        instances,
        metrics: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, { fn: v.fn, ...(v.out ? { out: v.out } : {}), args: v.args }])),
        valueRangeWhy: valueRange.filter((v) => v.why).map((v) => `${v.ref}：${v.why}`)
      },
      layout: { flow: ordered.filter((x) => x.block.category !== 'mechanical').map((x) => x.title), powerPaths }
    },
    powers: powersSorted,
    nets,
    blocks,
    parts,
    expect,
    sch,
    board: { width: round1(mm2mil(wmm)), height: round1(mm2mil(hmm)), layers: 2, provisional: true },
    pcb: { mode: 'placed-only', rules: { ...PCB_RULE_DEFAULTS } }
  };
  if (design.meta.current_mA === undefined) delete design.meta.current_mA;
  const plan = planNetWidths(design);
  if (plan.ok) {
    design = applyPlan(design, plan);
    for (const k of plan.kept) if (k.declared < k.wanted) notes.push(`${k.net} 保留块里声明的线宽 ${k.declared} mil（低于干线建议 ${k.wanted} mil，因为要进入窄焊盘；主干由块模板按 ${k.wanted} mil 画，焊盘处收窄）`);
  } else notes.push(`线宽：${plan.error}`);
  // 接了供电、用电端口但不在任何电源主干上的网络（例如单块检查时只有用电端口），按电源干线下限声明
  const powerPortNets = [...new Set(portList.filter((q) => q.p.role === 'power-in' || q.p.role === 'power-out').map((q) => q.sys))];
  const missing = powerPortNets.filter((n) => !declaredWidth(design, n));
  if (missing.length) {
    design.netClasses = { ...(design.netClasses || {}), POWER: (design.netClasses && design.netClasses.POWER) || { width: GRADE.powerFloor } };
    design.nets = { ...(design.nets || {}) };
    for (const n of missing) design.nets[n] = { class: 'POWER' };
    notes.push(`没有电源主干经过的供电网络按 POWER 类（${design.netClasses.POWER.width} mil）声明：${missing.join('、')}`);
  }

  const geometry = { units: { pcb: 'mil', schematic: 'sheet units' }, source: '由各功能块的几何缓存合成（wish compose），位号与网络已换成全局名', parts: geoParts, footprints: geoFps };
  const bom = buildBom(ordered, refMap, spec);
  notes.push(`合成 ${parts.length} 个器件、${blocks.length} 个功能块、${Object.keys(powersSorted).length} 个电源网络、${powerPaths.length} 条电源主干`);
  return { ok: true, issues, notes, design, geometry, bom, refMap, ordered };
}

const round1 = (v) => Math.round(v * 10) / 10;

/** 取值范围的写法：下限向下、上限向上取 2 位有效数字，保证范围不会因为取整变窄。 */
function fmtRange(si, dim, dir) {
  const e = 10 ** (Math.floor(Math.log10(si)) - 1);
  const v = dir === 'down' ? Math.floor(si / e) * e : Math.ceil(si / e) * e;
  return formatPart(Number(sig(v, 3)), dim);
}

/** bom.json：同型号合并；单价未知时单价、小计、总价为 null。 */
export function buildBom(ordered, refMap, spec) {
  const rows = new Map();
  for (const x of ordered) {
    for (const b of x.inst.bom) {
      if (!b.purchase) continue;
      const key = b.lcsc || `${b.mpn}|${b.value}`;
      const g = refMap[`${x.id}.${b.ref}`];
      if (!rows.has(key)) {
        rows.set(key, { lcsc: b.lcsc, mpn: b.mpn, value: b.value, package: b.package, library: b.library, refs: [], qty: 0,
          unit_price_cny: b.price_cny, price_date: b.price_date, ...(b.price_source ? { price_source: b.price_source } : {}), note: b.note || null });
      }
      const r = rows.get(key);
      r.refs.push(g);
      r.qty += b.qty;
      if (r.unit_price_cny !== b.price_cny) { r.unit_price_cny = null; r.note = '同一编号在不同块里的价格不一致，待核实'; }
    }
  }
  const items = [...rows.values()].map((r) => ({ ...r, subtotal_cny: r.unit_price_cny === null ? null : Math.round(r.unit_price_cny * r.qty * 10000) / 10000 }));
  const known = items.every((r) => r.subtotal_cny !== null);
  const total = known ? Math.round(items.reduce((a, r) => a + r.subtotal_cny, 0) * 10000) / 10000 : null;
  const target = spec && spec.cost && typeof spec.cost.target_cny === 'number' ? spec.cost.target_cny : null;
  let compare;
  if (target === null) compare = { status: 'no-target', text: 'spec 没有成本目标（cost.target_cny 为 null）' };
  else if (total === null) compare = { status: 'unknown', text: `成本目标 ${target} 元；有 ${items.filter((r) => r.subtotal_cny === null).length} 行单价未知，无法比较（待任务 06 接入实时价格）` };
  else compare = { status: total <= target ? 'pass' : 'fail', text: `合计 ${total} 元，目标 ${target} 元，${total <= target ? '达标' : '超出'}` };
  return {
    schema: 'wishboard-bom/1',
    currency: 'CNY',
    note: '单价只填有可靠来源的；查不到的为 null，待任务 06 接入实时价格。数量按单板计。',
    items,
    lines: items.length,
    parts: items.reduce((a, r) => a + r.qty, 0),
    total_cny: total,
    target_cny: target,
    compare
  };
}
