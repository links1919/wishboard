// 功能块实例化：块定义 + 参数 → 具体的器件、原理图模板、PCB 模板、几何缓存和 BOM（仍用块内位号和块内网络名）。
// compose（整板合成）和 wish block check（单块检查）都从这里取实例，保证两边用的是同一份展开结果。
import { resolveParams, substituteText, resolveNumber } from './params.js';
import { lookup } from './catalog.js';
import { holeGeometry, VIA } from './mounting.js';

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** 内联安装孔封装的几何（与官方 --geometry 输出同格式；钻孔写在 hole 字段，layer 12 表示多层焊盘）。 */
function inlineGeometry(part) {
  const fp = part.footprint;
  const [x1, y1, x2, y2] = fp.outline;
  return {
    sheet: { ref: part.id, sheet: 1, bbox: { x1: 0, y1: 0, x2: 22, y2: 19 }, pins: [{ num: '1', name: '1', net: part.pins['1'], at: [0, 0], rotation: 0, length: 0 }] },
    footprint: {
      ref: part.id,
      bbox: { x1, y1, x2, y2 },
      pads: fp.pads.map(([num, x, y, w, h, drill]) => ({ num: String(num), net: part.pins[String(num)], at: [x, y], width: w, height: h, hole: drill, layer: 12 }))
    }
  };
}

/** 安装孔块：按螺钉规格和类型生成内联封装、过孔环、禁布圆和外框。 */
function instantiateMounting(block, values, out) {
  const screw = values.screw.raw;
  const type = values.type.raw;
  const g = holeGeometry({ screw, type });
  const ref = block.pcb.mounting.ref;
  const part = out.parts.find((p) => p.id === ref);
  const half = g.pad / 2;
  part.footprint = {
    name: `MH_${screw.replace('.', 'P')}_${type === 'grounded' ? 'GND' : 'NPTH_LIKE'}`,
    designator: 'H',
    pads: [[1, 0, 0, g.pad, g.pad, g.drill]],
    outline: [-half, -half, half, half]
  };
  part.pins = { 1: g.net };
  part.value = screw;
  const geo = inlineGeometry(part);
  out.geometry.parts = [geo.sheet];
  out.geometry.footprints = [geo.footprint];
  out.pcb.vias = g.vias.map((at) => ({ net: 'GND', at, diameter: VIA.diameter, drill: VIA.drill }));
  const ext = Math.max(g.keepoutR, ...g.vias.map(([x, y]) => Math.max(Math.abs(x), Math.abs(y)) + VIA.diameter / 2));
  out.pcb.bbox = [-ext, -ext, ext, ext].map((v) => Math.round(v * 10) / 10);
  out.pcb.keepouts = [{ kind: 'mounting', circle: { at: [0, 0], r: g.keepoutR }, keepGround: type === 'grounded', reason: `${screw} ${type === 'grounded' ? '接地' : '绝缘'}安装孔的垫圈禁布圆（WL-MECH-003）` }];
  out.mounting = g;
  if (type === 'isolated') {
    out.sch.wires = [];
    out.sch.flags = [];
    out.nets = {};
    out.powers = {};
  }
}

/**
 * @param {object} block 块定义
 * @param {object} given blocks.json 里给的参数
 * @returns {{values, problems, parts, sch, pcb, geometry, bom, ports, metrics, nets, powers, mounting?}}
 *   problems：参数错误（ARCH-P0x）和器件目录错误（COMP-C01）
 */
export function instantiate(block, given = {}) {
  const { values, problems } = resolveParams(block, given);
  const out = {
    block, values, problems: [...problems],
    parts: substituteText(clone(block.parts), values),
    sch: substituteText(clone(block.sch || {}), values),
    pcb: substituteText(clone(block.pcb || {}), values),
    geometry: clone(block.geometry || { parts: [], footprints: [] }),
    nets: substituteText(clone(block.nets || {}), values),
    powers: clone(block.powers || {}),
    expect: substituteText(clone(block.expect || {}), values),
    bom: [], ports: {}, metrics: {}
  };
  if (problems.length) return out;

  // 参数化无源件：按取值查立创编号
  for (const p of out.parts) {
    if (!p.catalog) continue;
    const r = lookup(p.catalog, p.value);
    if (r.ok) {
      p.ic = r.item.mpn;
      p.lcsc = r.item.lcsc;
      p.package = r.package;
    } else {
      out.problems.push({ code: 'COMP-C01', param: p.id, msg: `${block.id} 的 ${p.id}：${r.error}`,
        fix: r.near.length ? `把参数调到目录里有的取值（最接近的：${r.near.join('、')}），或等任务 06 接入实时选型` : '功能块的错误，报告给块的作者' });
    }
    delete p.catalog;
  }

  if (block.pcb && block.pcb.mounting) instantiateMounting(block, values, out);

  // 端口：电压、电流换成数值
  for (const [name, port] of Object.entries(block.ports)) {
    const num = (expr, dim) => {
      if (expr === undefined) return null;
      const r = resolveNumber(expr, values, { dim });
      return r.ok ? r.si : null;
    };
    const cur = port.current_mA === undefined ? null
      : typeof port.current_mA === 'number' ? port.current_mA
        : (() => { const r = resolveNumber(port.current_mA, values, { dim: 'current' }); return r.ok ? r.si * 1000 : null; })();
    out.ports[name] = { ...port, v_min: num(port.v_min, 'voltage'), v_max: num(port.v_max, 'voltage'), current_mA: cur };
  }

  // BOM：块里写的采购信息 + 器件的型号和立创编号
  const byRef = new Map(out.parts.map((p) => [p.id, p]));
  for (const b of block.bom || []) {
    const p = byRef.get(b.ref);
    out.bom.push({
      ref: b.ref,
      lcsc: b.lcsc || p.lcsc || null,
      mpn: b.mpn || p.ic || null,
      value: p.value || null,
      package: p.package || b.package,
      library: b.library ?? null,
      price_cny: b.price_cny ?? null,
      price_date: b.price_date ?? null,
      ...(b.price_source ? { price_source: b.price_source } : {}),
      ...(b.note ? { note: b.note } : {}),
      qty: b.qty || 1,
      purchase: b.purchase !== false
    });
  }
  for (const p of out.parts) delete p.package;

  // 指标绑定：参数 → 位号（有 bind 时）或数值，供 design.meta.wishboard.metrics 使用；端口电压留给 compose 代入
  for (const [key, m] of Object.entries(block.metrics || {})) {
    const args = {};
    for (const [a, expr] of Object.entries(m.args)) {
      if (m.bind && m.bind[a]) { args[a] = { ref: m.bind[a] }; continue; }
      const pm = typeof expr === 'string' && /^\$\{port:([^}]+)\}$/.exec(expr.trim());
      if (pm) { args[a] = { port: pm[1] }; continue; }
      const r = resolveNumber(expr, values, {});
      args[a] = r.ok ? { value: r.si } : { error: r.error };
    }
    out.metrics[key] = { fn: m.fn, out: m.out || key, args };
  }
  return out;
}
