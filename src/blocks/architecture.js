// 第 3 步 architecture 的验收：blocks.json 选的功能块是否存在、参数是否在范围内、端口是否都接上，
// 同一网络上的电压是否兼容，以及用功能块的公式算出的指标是否达到 spec 的要求。
import path from 'node:path';
import { validateWith } from '../schema/index.js';
import { closest } from '../schema/validator.js';
import { readJsonFile } from '../pipeline/files.js';
import { issue } from '../pipeline/issues.js';
import { FUNCS, suggestFor } from '../metrics/registry.js';
import { toSI, formatIn, formatPart, sig } from '../metrics/units.js';
import { METRIC_KEYS, isKnownMetric, metricRange, allMetrics } from '../spec/metric-keys.js';
import { loadLibrary } from './load.js';
import { resolveParams, resolveNumber } from './params.js';

const ROLE_CN = { 'power-in': '用电', 'power-out': '供电', 'signal-in': '信号输入', 'signal-out': '信号输出', gnd: '地' };
const fmtV = (v) => `${sig(v, 4)} V`;
const range = (r) => `${fmtV(r[0])}～${fmtV(r[1])}`;

/**
 * @param {object} o
 * @param {object} o.doc blocks.json 的内容
 * @param {object|null} o.spec spec.json 的内容（用来比较指标；没有时跳过指标检查）
 * @param {{blocks: Map}} o.library loadLibrary() 的结果
 * @returns {{issues: object[], notes: string[], nets: object, metrics: object[]}}
 */
export function checkArchitecture({ doc, spec, library }) {
  const issues = [];
  const notes = [];
  const schemaErrors = validateWith('blocks', doc);
  for (const e of schemaErrors) issues.push(issue('ARCH-S01', 'error', `blocks.json → ${e.path || '（根）'}`, e.msg, e.fix || null));
  if (schemaErrors.length) return { issues, notes: ['格式错误，先改格式；其余检查在格式正确后才运行'], nets: {}, metrics: [] };

  if (!library.blocks.size) {
    issues.push(issue('ARCH-L01', 'error', '功能块库', `功能块库是空的（查找目录：${library.dirs.map((d) => d.split(path.sep).join('/')).join('；')}）`,
      '真正的功能块由任务 03b 编写；现在只能停下，向用户报告'));
    return { issues, notes, nets: {}, metrics: [] };
  }
  for (const p of library.problems || []) notes.push(`功能块 ${p.id} 格式有误，已忽略：${p.errors[0]}${p.errors.length > 1 ? ` 等 ${p.errors.length} 条` : ''}`);

  // ---------------------------------------------------------------- 实例：块、参数、端口
  const seen = new Map();
  const inst = [];
  doc.instances.forEach((it, i) => {
    const where = `instances[${i}]（${it.id}）`;
    if (seen.has(it.id)) issues.push(issue('ARCH-S02', 'error', `${where}.id`, `实例 id ${it.id} 与 instances[${seen.get(it.id)}] 重复`, '每个实例的 id 都不能相同'));
    else seen.set(it.id, i);
    const entry = library.blocks.get(it.block);
    if (!entry) {
      const near = closest(it.block, [...library.blocks.keys()]);
      issues.push(issue('ARCH-B01', 'error', `${where}.block`, `功能块 ${it.block} 不存在`,
        near ? `是不是想写 "${near}"？用 wish blocks list 查看全部` : `只能用 wish blocks list 里的块：${[...library.blocks.keys()].join('、')}`));
      return;
    }
    const block = entry.block;
    const { values, problems } = resolveParams(block, it.params || {});
    for (const p of problems) issues.push(issue(p.code, 'error', `${where}.params.${p.param}`, p.msg, p.fix));
    const ports = it.ports || {};
    for (const k of Object.keys(ports)) {
      if (!block.ports[k]) {
        const near = closest(k, Object.keys(block.ports));
        issues.push(issue('ARCH-N02', 'error', `${where}.ports.${k}`, `功能块 ${block.id} 没有端口 ${k}`,
          near ? `是不是想写 "${near}"？` : `它的端口有：${Object.keys(block.ports).join('、')}`));
      }
    }
    const missing = Object.keys(block.ports).filter((k) => ports[k] === undefined);
    if (missing.length) {
      issues.push(issue('ARCH-N01', 'error', `${where}.ports`, `端口没有接：${missing.map((k) => `${k}（${ROLE_CN[block.ports[k].role]}）`).join('、')}`,
        `每个端口都要写：接网络名，或写 "NC" 表示不接。例如 ${missing.map((k) => `"${k}": "${block.ports[k].role === 'gnd' ? 'GND' : 'NC'}"`).join(', ')}`));
    }
    for (const [k, net] of Object.entries(ports)) {
      const def = block.ports[k];
      if (def && net === 'NC' && (def.role === 'power-in' || def.role === 'gnd')) {
        issues.push(issue('ARCH-N03', 'warning', `${where}.ports.${k}`, `${ROLE_CN[def.role]}端口 ${k} 标成了 NC，这个块可能没法工作`, '确认真的不需要；否则接到对应的网络'));
      }
    }
    inst.push({ it, i, where, block, values, paramBad: problems.length > 0 });
  });

  // ---------------------------------------------------------------- 网络与电压
  const nets = {};
  for (const x of inst) {
    for (const [k, net] of Object.entries(x.it.ports || {})) {
      const def = x.block.ports[k];
      if (!def || net === 'NC') continue;
      (nets[net] = nets[net] || []).push({ x, port: k, def });
    }
  }
  const netOf = (x, port) => {
    const n = (x.it.ports || {})[port];
    return n && n !== 'NC' ? n : null;
  };
  const numOrNull = (x, expr) => {
    if (expr === undefined) return null;
    const r = resolveNumber(expr, x.values, { dim: 'voltage' });
    return r.ok ? r.si : null;
  };
  // power-out 的输出范围；follows 的跟随所接网络的供电范围，迭代求解
  const outRange = new Map();
  for (let round = 0; round < 10; round += 1) {
    let progress = false;
    for (const list of Object.values(nets)) {
      for (const p of list) {
        if (p.def.role !== 'power-out' || outRange.has(p)) continue;
        if (p.def.follows) {
          const src = netOf(p.x, p.def.follows);
          const srcOut = src && (nets[src] || []).find((q) => q.def.role === 'power-out' && outRange.has(q));
          if (srcOut) { outRange.set(p, outRange.get(srcOut)); progress = true; }
        } else {
          const lo = numOrNull(p.x, p.def.v_min);
          const hi = numOrNull(p.x, p.def.v_max);
          if (lo !== null && hi !== null) { outRange.set(p, [lo, hi]); progress = true; }
        }
      }
    }
    if (!progress) break;
  }
  const netVoltage = new Map();
  for (const [net, list] of Object.entries(nets)) {
    const outs = list.filter((p) => p.def.role === 'power-out');
    const ins = list.filter((p) => p.def.role === 'power-in');
    const gnds = list.filter((p) => p.def.role === 'gnd');
    const name = (p) => `${p.x.it.id}.${p.port}`;
    if (outs.length > 1) {
      issues.push(issue('ARCH-V02', 'error', `网络 ${net}`, `有 ${outs.length} 个供电端口：${outs.map(name).join('、')}。两个电源直接并在一起会互相倒灌`,
        '只留一个供电端口；另一个改接别的网络（例如经开关、二极管或充电块再汇合）'));
    }
    if (gnds.length && (outs.length || ins.length)) {
      issues.push(issue('ARCH-V04', 'error', `网络 ${net}`, `地端口 ${gnds.map(name).join('、')} 和电源端口 ${[...outs, ...ins].map(name).join('、')} 接在同一个网络上，等于短路`,
        '地端口接 GND，电源端口接电源网络'));
    }
    if (!outs.length && ins.length) {
      issues.push(issue('ARCH-V03', 'error', `网络 ${net}`, `只有用电端口（${ins.map(name).join('、')}），没有供电端口`,
        '把一个供电端口（power-out）接到这个网络，或把用电端口改接到已有的电源网络'));
    }
    if (outs.length === 1) {
      const src = outs[0];
      const r = outRange.get(src);
      if (!r) {
        issues.push(issue('ARCH-V05', 'warning', `网络 ${net}`, `供电端口 ${name(src)} 的电压无法确定（follows 的上游没有电源），无法检查电压兼容`, '检查它跟随的端口是否接了电源'));
      } else {
        netVoltage.set(net, r);
        for (const p of ins) {
          const lo = numOrNull(p.x, p.def.v_min);
          const hi = numOrNull(p.x, p.def.v_max);
          if (lo === null || hi === null) continue;
          if (r[0] < lo - 1e-9 || r[1] > hi + 1e-9) {
            issues.push(issue('ARCH-V01', 'error', `网络 ${net}`, `${name(src)} 供电 ${range(r)}，超出 ${name(p)} 允许的 ${range([lo, hi])}`,
              `换一个允许 ${range(r)} 的块，或在中间加一个稳压块，把 ${p.x.it.id}.${p.port} 接到稳压后的网络`));
          }
        }
        const supply = numOrNull(src.x, src.def.current_mA);
        const draw = ins.map((p) => numOrNull(p.x, p.def.current_mA)).filter((v) => v !== null);
        const total = draw.reduce((a, b) => a + b, 0);
        if (supply !== null && draw.length && total > supply + 1e-9) {
          issues.push(issue('ARCH-V06', 'error', `网络 ${net}`, `用电端口合计最多 ${sig(total, 4)} mA，超过 ${name(src)} 能提供的 ${sig(supply, 4)} mA`, '换电流更大的供电块，或减少负载'));
        }
      }
    }
    const sigOut = list.filter((p) => p.def.role === 'signal-out');
    const sigIn = list.filter((p) => p.def.role === 'signal-in');
    for (const o of sigOut) {
      const olo = numOrNull(o.x, o.def.v_min);
      const ohi = numOrNull(o.x, o.def.v_max);
      if (olo === null || ohi === null) continue;
      for (const p of sigIn) {
        const lo = numOrNull(p.x, p.def.v_min);
        const hi = numOrNull(p.x, p.def.v_max);
        if (lo === null || hi === null) continue;
        if (olo < lo - 1e-9 || ohi > hi + 1e-9) {
          issues.push(issue('ARCH-V01', 'error', `网络 ${net}`, `信号 ${name(o)} 的电平 ${range([olo, ohi])} 超出 ${name(p)} 允许的 ${range([lo, hi])}`,
            '加电平转换，或换输入范围更宽的块'));
        }
      }
    }
  }
  const nominal = (net) => {
    const r = net && netVoltage.get(net);
    return r ? (r[0] + r[1]) / 2 : null;
  };

  // ---------------------------------------------------------------- 指标
  const metrics = [];
  if (spec) {
    for (const x of inst) {
      for (const [sk, bk] of Object.entries(x.it.metrics || {})) {
        if (!(x.block.metrics || {})[bk]) {
          issues.push(issue('ARCH-M04', 'error', `${x.where}.metrics.${sk}`, `功能块 ${x.block.id} 没有指标 ${bk}`,
            `它能提供的指标：${Object.keys(x.block.metrics || {}).join('、') || '（无）'}`));
        }
      }
    }
    for (const { metric: m, where } of allMetrics(spec)) {
      if (!isKnownMetric(m.key)) continue;
      const bindings = inst.filter((x) => x.it.metrics && x.it.metrics[m.key] && (x.block.metrics || {})[x.it.metrics[m.key]]);
      const providers = bindings.length ? bindings.map((x) => ({ x, bk: x.it.metrics[m.key] }))
        : inst.filter((x) => (x.block.metrics || {})[m.key]).map((x) => ({ x, bk: m.key }));
      if (!providers.length) {
        issues.push(issue('ARCH-M02', 'warning', `spec ${where}（${m.key}）`, `没有哪个功能块能算出指标 ${m.key}（${m.label || METRIC_KEYS[m.key].label}），这一步无法核对`,
          '确认选的块是否满足这项要求；wish verify 会再从 design.json 反算'));
        continue;
      }
      if (providers.length > 1) {
        issues.push(issue('ARCH-M03', 'error', `spec ${where}（${m.key}）`, `有 ${providers.length} 个实例都能提供指标 ${m.key}：${providers.map((p) => p.x.it.id).join('、')}，不知道该比较哪一个`,
          `在负责这项指标的那个实例里加上 "metrics": { "${m.key}": "${m.key}" }`));
        continue;
      }
      const { x, bk } = providers[0];
      if (x.paramBad) {
        notes.push(`指标 ${m.key}：${x.it.id} 的参数有错，修好参数后再核对`);
        continue;
      }
      const def = x.block.metrics[bk];
      const f = FUNCS[def.fn];
      const args = {};
      let argErr = null;
      for (const [a, expr] of Object.entries(def.args)) {
        const r = resolveNumber(expr, x.values, { dim: f.args[a] || undefined, portVoltage: (p) => nominal(netOf(x, p)) });
        if (!r.ok) { argErr = `${a}：${r.error}`; break; }
        args[a] = r.si;
      }
      if (argErr) {
        issues.push(issue('ARCH-M05', 'warning', `${x.where}`, `无法计算指标 ${m.key}（${argErr}）`, '先修好上面的端口和参数错误'));
        continue;
      }
      let value;
      try {
        value = f.forward(args)[def.out || bk];
      } catch (e) {
        issues.push(issue('ARCH-M05', 'warning', x.where, `无法计算指标 ${m.key}：${e.message}`, '检查参数'));
        continue;
      }
      const want = metricRange(m, toSI);
      if (!want) continue; // 单位错误由第 1 步报告
      const ok = (want.min === null || value >= want.min * (1 - 1e-9)) && (want.max === null || value <= want.max * (1 + 1e-9));
      const show = (si) => formatIn(si, m.unit);
      const wantText = `${want.min !== null ? show(want.min) : '−∞'}～${want.max !== null ? show(want.max) : '+∞'}`;
      metrics.push({ key: m.key, instance: x.it.id, value, unit: m.unit, min: want.min, max: want.max, ok });
      if (ok) {
        notes.push(`指标 ${m.key}：${x.it.id} 算出 ${show(value)}，要求 ${wantText}，达标`);
        continue;
      }
      const edge = want.min !== null && value < want.min ? want.min : want.max;
      const gap = value - edge;
      const target = want.target !== null ? want.target
        : want.min !== null && want.max !== null ? (want.min + want.max) / 2 : edge;
      const sug = suggestFor(def.fn, def.out || bk, target, args);
      let fix = '调整参数后重新 check';
      if (sug) {
        const toParam = {};
        for (const [a, si] of Object.entries(sug.args)) {
          const pm = /^\$\{([^}:]+)\}$/.exec(String(def.args[a] || ''));
          if (pm) toParam[pm[1]] = formatPart(si, f.args[a]);
        }
        const pj = Object.entries(toParam).map(([k, v]) => `"${k}": "${v}"`).join(', ');
        fix = pj
          ? `建议把 ${x.it.id} 的 params 改成 { ${pj} }（${sug.text}；来自 wish ${sug.calc}）`
          : `建议：${sug.text}（来自 wish ${sug.calc}）`;
      }
      issues.push(issue('ARCH-M01', 'error', `${x.where} ↔ spec ${where}`,
        `指标 ${m.key}（${m.label || METRIC_KEYS[m.key].label}）算出 ${show(value)}，要求 ${wantText}，差 ${gap > 0 ? '+' : ''}${show(gap)}（${sig((gap / edge) * 100, 3)} %）`, fix));
    }
  }
  return { issues, notes, nets: Object.fromEntries(Object.entries(nets).map(([n, l]) => [n, l.map((p) => `${p.x.it.id}.${p.port}`)])), metrics };
}

/** 第 3 步：读 blocks.json 和 spec.json，加载功能块库，检查。 */
export function checkArchitectureFile(work, { dirs } = {}) {
  const r = readJsonFile(path.join(work, 'blocks.json'));
  if (!r.ok) {
    if (r.missing) return { issues: [issue('ARCH-F01', 'error', 'blocks.json', '文件不存在', '先用 wish blocks list 看有哪些块，再按步骤卡写 blocks.json')] };
    return { issues: [issue('ARCH-F02', 'error', `blocks.json 第 ${r.parse.line} 行第 ${r.parse.col} 列`, `不是合法的 JSON：${r.parse.msg}`, '检查这一行附近的逗号、括号和引号')] };
  }
  const s = readJsonFile(path.join(work, 'spec.json'));
  const library = loadLibrary(dirs ? { dirs } : undefined);
  const res = checkArchitecture({ doc: r.data, spec: s.ok ? s.data : null, library });
  if (!s.ok) res.issues.push(issue('ARCH-F03', 'error', 'spec.json', '读不到 spec.json，无法比较指标', '回到第 1 步'));
  return res;
}
