// 规格的一致性规则。用规则表写，新增一条规则只需要往 RULES 里加一项。
// 每条规则 check(ctx) 返回若干发现：
//   { level: 'error'|'warning'|'info', where, msg, fix,
//     conflict?: { subject, text }            —— 需求矛盾，工具写进 spec.conflicts
//     question?: { id, q, field, default, options, kind } —— 工具写进 spec.questions（已有同 id 或同 field 的问题时不重复加） }
import { parseUnit, toSI, DIM_CN } from '../metrics/units.js';
import { METRIC_KEYS, isKnownMetric, metricRange, allMetrics } from './metric-keys.js';

/** 每节电池的典型电压范围（WishBoard 典型值，以电芯数据手册为准）。 */
export const CELL_VOLTAGE = {
  'li-ion': [3.0, 4.2],
  lipo: [3.0, 4.2],
  lifepo4: [2.5, 3.65],
  nimh: [1.0, 1.45],
  alkaline: [0.9, 1.6],
  'coin-lithium': [2.0, 3.2]
};

export const BOOST_KINDS = ['boost', 'buck-boost', 'charge-pump'];
export const STEP_DOWN_KINDS = ['ldo', 'buck', 'buck-boost'];
export const REGULATOR_KINDS = ['ldo', 'buck', 'boost', 'buck-boost', 'charge-pump'];

const fmtV = (v) => `${Number(v.toFixed(3))} V`;
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/** 电池整组电压范围：写了就用写的，没写按化学体系 × 节数。 */
export function batteryRange(spec) {
  const b = obj(spec.power && spec.power.battery);
  if (!b) return null;
  const cell = CELL_VOLTAGE[b.chemistry];
  const cells = Number.isInteger(b.cells) && b.cells > 0 ? b.cells : 1;
  const vmin = typeof b.v_min === 'number' ? b.v_min : cell ? cell[0] * cells : null;
  const vmax = typeof b.v_max === 'number' ? b.v_max : cell ? cell[1] * cells : null;
  if (vmin === null || vmax === null) return null;
  return { vmin, vmax, derived: typeof b.v_min !== 'number' || typeof b.v_max !== 'number' };
}

export function buildContext(spec) {
  const input = obj(spec.power && spec.power.input);
  const kinds = new Set(arr(spec.functions).map((f) => f && f.kind).filter(Boolean));
  const qFields = new Set(arr(spec.questions).map((q) => q && q.field).filter(Boolean));
  const acknowledged = (field) => qFields.has(field)
    || arr(spec.assumptions).some((a) => a && a.field === field);
  return {
    spec,
    input: input && typeof input.v_max === 'number' ? { vmin: input.v_min, vmax: input.v_max } : null,
    battery: batteryRange(spec),
    rails: arr(spec.power && spec.power.rails).filter((r) => obj(r)),
    kinds,
    constraints: arr(spec.constraints).filter((c) => obj(c)),
    qFields,
    acknowledged
  };
}

const railIndex = (ctx, rail) => ctx.spec.power.rails.indexOf(rail);

export const RULES = [
  {
    id: 'SPEC-C01',
    title: '输出电压高于所有输入电压，但禁止升压或没有升压类功能',
    check(ctx) {
      const sources = [ctx.input && ctx.input.vmax, ctx.battery && ctx.battery.vmax].filter((v) => typeof v === 'number');
      if (!sources.length) return [];
      const maxIn = Math.max(...sources);
      const noBoost = ctx.constraints.filter((c) => c.kind === 'no-boost');
      const out = [];
      for (const r of ctx.rails) {
        if (!(typeof r.v_min === 'number' && r.v_min > maxIn + 1e-9)) continue;
        const where = `power.rails[${railIndex(ctx, r)}]（${r.name}）`;
        const base = `电源轨 ${r.name} 需要 ${fmtV(r.v_min)}～${fmtV(r.v_max)}，比所有输入电压（最高 ${fmtV(maxIn)}）都高，只能靠升压得到`;
        if (noBoost.length) {
          const c = noBoost[0];
          out.push({
            level: 'error', where,
            msg: `${base}；但约束 ${c.id}（“${c.text}”）不允许升压。这是需求本身的矛盾`,
            fix: `不要自己改需求：把问题 Q-C01-${r.name} 问用户（选项已写进 spec.json 的 questions），回答写进 answers，再按回答修改 spec（删掉约束、改输入电压或改负载电压），然后重新 check`,
            conflict: { subject: r.name, text: `${base}，但约束 ${c.id} 不允许升压` },
            question: {
              id: `Q-C01-${r.name}`, kind: 'conflict', default: null,
              q: `${r.name} 需要约 ${fmtV(r.v_min)}～${fmtV(r.v_max)}，但输入最高只有 ${fmtV(maxIn)}，而您要求“${c.text}”。这三点不能同时满足，请选一个：`,
              options: [
                { id: 'A', text: '允许使用升压电路（取消这条约束）' },
                { id: 'B', text: `改用不低于 ${fmtV(r.v_max)} 的输入电源` },
                { id: 'C', text: `负载改用不高于 ${fmtV(maxIn)} 供电的型号` },
                { id: 'D', text: '其他（请说明）' }
              ]
            }
          });
        } else if (!BOOST_KINDS.some((k) => ctx.kinds.has(k)) || !BOOST_KINDS.includes(r.via)) {
          out.push({
            level: 'error', where,
            msg: `${base}；但 functions 里没有升压类功能（${BOOST_KINDS.join('、')}），或这条轨的 via 不是升压类`,
            fix: `在 functions 里加一项 kind: "boost"，并把这条轨的 via 写成 "boost"；或者改用更高电压的输入`,
            conflict: { subject: r.name, text: `${base}，但没有升压功能` }
          });
        }
      }
      return out;
    }
  },
  {
    id: 'SPEC-C02',
    title: '电池供电时，电源轨电压不在电池电压范围内，又没有对应的稳压功能',
    check(ctx) {
      if (!ctx.battery) return [];
      const { vmin, vmax } = ctx.battery;
      const out = [];
      for (const r of ctx.rails) {
        if (r.source !== 'battery') continue;
        if (!(typeof r.v_min === 'number' && typeof r.v_max === 'number')) continue;
        const inside = r.v_min >= vmin - 1e-9 && r.v_max <= vmax + 1e-9;
        if (inside) continue;
        const above = r.v_max > vmax + 1e-9;
        const below = r.v_min < vmin - 1e-9;
        const need = above && below ? ['buck-boost'] : above ? BOOST_KINDS : STEP_DOWN_KINDS;
        const viaOk = need.includes(r.via) && ctx.kinds.has(r.via);
        if (viaOk) continue;
        const range = `${fmtV(vmin)}～${fmtV(vmax)}${ctx.battery.derived ? '（按化学体系的典型值）' : ''}`;
        const dir = above && below ? '超出电池电压的两端' : above ? '高于电池最高电压' : '低于电池最低电压';
        const wrongKind = r.via && REGULATOR_KINDS.includes(r.via) && !need.includes(r.via);
        out.push({
          level: 'error',
          where: `power.rails[${railIndex(ctx, r)}]（${r.name}）`,
          msg: `电源轨 ${r.name}（${fmtV(r.v_min)}～${fmtV(r.v_max)}）直接取自电池（${range}），${dir}，`
            + (wrongKind ? `而 via 写的 ${r.via} 做不到这一点` : `但没有对应的稳压功能`),
          fix: `把这条轨的 via 改成 ${need.join(' 或 ')} 之一，并在 functions 里加同样 kind 的一项；或者把轨电压改到电池范围内`,
          conflict: { subject: r.name, text: `${r.name} 取自电池但${dir}，没有对应的稳压功能` }
        });
      }
      return out;
    }
  },
  {
    id: 'SPEC-C03',
    title: '面向用户的接口没有安装方式，板子也没有尺寸约束',
    check(ctx) {
      const facing = arr(ctx.spec.interfaces).filter((i) => i && i.user_facing === true);
      if (!facing.length) return [];
      const mech = obj(ctx.spec.mechanical) || {};
      const mount = obj(mech.mounting);
      const noMount = !mount || mount.type === 'none';
      const noSize = typeof mech.max_width_mm !== 'number' && typeof mech.max_height_mm !== 'number'
        && !ctx.constraints.some((c) => c.kind === 'max-size' || c.kind === 'fixed-outline');
      if (!(noMount && noSize)) return [];
      const asked = [...ctx.qFields].some((f) => f.startsWith('mechanical.'));
      return [{
        level: asked ? 'info' : 'warning',
        where: 'mechanical',
        msg: `有面向用户的接口（${facing.map((i) => i.id).join('、')}），但没有安装方式，也没有尺寸约束：插拔时板子怎么固定、接口开在外壳哪里都定不下来`
          + (asked ? '（已经在 questions 里问了）' : ''),
        fix: asked ? null : '在 questions 里加两个问题：安装方式（field: mechanical.mounting.type，默认 "grounded"）和尺寸上限（field: mechanical.max_width_mm）'
      }];
    }
  },
  {
    id: 'SPEC-C04',
    title: '量化指标的 min > max，或者单位不能识别',
    check(ctx) {
      const out = [];
      for (const { metric: m, where } of allMetrics(ctx.spec)) {
        const u = parseUnit(m.unit);
        if (!u) {
          out.push({ level: 'error', where: `${where}.unit`, msg: `指标 ${m.key} 的单位 "${m.unit}" 不能识别`,
            fix: '改成常见单位，例如 s、ms、Hz、kHz、%、A、mA、V、W、h、mAh、°C' });
          continue;
        }
        const known = isKnownMetric(m.key) ? METRIC_KEYS[m.key] : null;
        if (known && known.dim !== u.dim) {
          out.push({ level: 'error', where: `${where}.unit`,
            msg: `指标 ${m.key}（${known.label}）是${DIM_CN[known.dim]}，单位 "${m.unit}" 却是${DIM_CN[u.dim] || u.dim}`,
            fix: `改用${DIM_CN[known.dim]}单位，例如 ${known.unit}` });
          continue;
        }
        if (typeof m.min === 'number' && typeof m.max === 'number' && m.min > m.max) {
          out.push({ level: 'error', where, msg: `指标 ${m.key} 的 min（${m.min}）大于 max（${m.max}）`, fix: '把 min 和 max 对调，或改正数值' });
          continue;
        }
        const r = metricRange(m, toSI);
        if (r && r.target !== null && ((r.min !== null && r.target < r.min) || (r.max !== null && r.target > r.max))) {
          out.push({ level: 'error', where, msg: `指标 ${m.key} 的 target（${m.target}）不在 min～max 之间`, fix: '改正 target，或去掉它只留范围' });
        }
        if (!known) {
          out.push({ level: 'info', where: `${where}.key`, msg: `指标 ${m.key} 不是标准名字，工具无法自动核对，只能人工核对`,
            fix: `如果意思相同，改用标准名字：${Object.keys(METRIC_KEYS).join('、')}` });
        }
      }
      return out;
    }
  },
  {
    id: 'SPEC-C05',
    title: '成本目标 ≤ 0 或缺失',
    check(ctx) {
      const cost = obj(ctx.spec.cost);
      const t = cost ? cost.target_cny : undefined;
      if (typeof t === 'number' && t > 0) return [];
      const bad = typeof t === 'number' && t <= 0;
      if (!bad && ctx.acknowledged('cost.target_cny')) {
        return t === null ? [] : [{ level: 'info', where: 'cost.target_cny', msg: '还没有成本目标，已在 questions 里问（第 2 步处理）', fix: null }];
      }
      return [{
        level: 'warning',
        where: 'cost.target_cny',
        msg: bad ? `成本目标 ${t} 元不合理（应大于 0）` : '没有成本目标：选型时无法比较价格',
        fix: '工具已在 questions 里加入成本问题（Q-COST），第 2 步问用户',
        question: { id: 'Q-COST', field: 'cost.target_cny', default: null, q: '单板 BOM 的目标成本大约多少元（不含 PCB 和运费）？不设目标也可以' }
      }];
    }
  },
  {
    id: 'SPEC-C06',
    title: '既没有输入电源，也没有电池',
    check(ctx) {
      if (ctx.input || ctx.battery) return [];
      const p = obj(ctx.spec.power) || {};
      if (obj(p.input) || obj(p.battery)) return []; // 写了但字段不全，由格式检查报
      return [{ level: 'error', where: 'power', msg: 'power.input 和 power.battery 都没有：板子从哪里取电？', fix: '至少写一个：外部输入（input）或电池（battery）' }];
    }
  }
];

/** 运行全部规则，返回发现列表（每项带 rule）。 */
export function runConsistency(spec) {
  const ctx = buildContext(spec);
  const out = [];
  for (const r of RULES) {
    for (const f of r.check(ctx)) out.push({ rule: r.id, ...f });
  }
  return out;
}
