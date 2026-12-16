// 热类规则：WL-THM-001、WL-THM-002。
import * as G from '../geom/index.js';
import { pass, fail, na, needGeometry, combine, listText, f1, pt, PASS, FAIL } from './common.js';

/** 外露焊盘：器件有 ≥ 3 个焊盘，面积最大的焊盘至少是第二大的 2 倍，并且位于焊盘包络的中部。 */
export function exposedPad(part) {
  if (!['ic', 'transistor', 'other'].includes(part.kind) || part.pads.length < 3) return null;
  const sorted = [...part.pads].sort((a, b) => (b.w * b.h) - (a.w * a.h));
  const [big, second] = sorted;
  if (big.w * big.h < 2 * second.w * second.h) return null;
  const env = part.padEnv;
  const [cx, cy] = G.rectCenter(env);
  if (Math.abs(big.x - cx) > G.rectWidth(env) / 4 || Math.abs(big.y - cy) > G.rectHeight(env) / 4) return null;
  return big;
}

const HOT_IC = /TP40\d\d|LTC40\d\d|MCP738\d\d|CN30\d\d|TP5100|AMS1117|LM1117|AP2112|XC62\d\d|RT9013|ME6211|HT73\d\d|78[LM]?\d\d|LM317|LDO/i;

/** WL-THM-001 发热器件的散热焊盘接大铜并打导热过孔 */
function thm001(ctx) {
  const g = needGeometry(ctx);
  if (g) return g;
  const withEp = ctx.partList.map((p) => ({ p, ep: p.pads.length ? exposedPad(p) : null })).filter((x) => x.ep);
  if (!withEp.length) return na(['没有带外露焊盘的器件（面积最大、位于封装中部、至少是第二大焊盘 2 倍的焊盘）']);
  const want = ctx.layout.raw && typeof ctx.layout.raw.thermalVias === 'object' ? ctx.layout.raw.thermalVias : {};
  const items = [];
  for (const { p, ep } of withEp) {
    const need = Number(want[p.id]) > 0 ? Number(want[p.id]) : 2;
    const needHow = Number(want[p.id]) > 0 ? 'meta.layout.thermalVias' : '手册推荐值未声明，按 ≥ 2';
    const label = `${p.id}（${p.ic}）${ep.num} 号外露焊盘 ${f1(ep.w)} × ${f1(ep.h)} mil`;
    if (!ep.net) { items.push([FAIL, `${label} 没有接网络`]); continue; }
    const vias = ctx.vias.filter((v) => v.net === ep.net && G.pointInRect(v.at, ep.rect));
    const msg = `${label} 接 ${ep.net}，焊盘内有 ${vias.length} 个同网络过孔${vias.length ? `：${vias.map((v) => pt(v.at)).join('、')}` : ''}（要求 ≥ ${need}，${needHow}）`;
    items.push(vias.length >= need ? [PASS, msg] : [FAIL, msg]);
  }
  const status = combine(items.map((i) => i[0]));
  return { status, evidence: items.map((i) => i[1]).concat('铜面积要在客户端铺铜后确认'), fix: status === PASS ? null : '外露焊盘接手册规定的网络（多数是 GND），焊盘内按手册打导热过孔（写进 pcb.vias）' };
}

const HEAT_SENSITIVE_IC = /电解|electrolytic|aluminum|铝电解|钽|tantalum|CR2032|CR1220|电池座|battery\s*holder|NTC|DS18B20|SHT\d|AHT\d|LM75|TMP\d|DHT\d|HDC\d|BME\d|BMP\d|SI70\d\d/i;

/** WL-THM-002 热源远离怕热器件 */
function thm002(ctx) {
  const L = ctx.layout.classes;
  let hot; let cold; let how = [];
  if (L.hasKey('hot')) { hot = L.hot.map((id) => ctx.parts.get(id)).filter(Boolean); how.push('热源取自 meta.layout.classes.hot'); } else {
    hot = ctx.partList.filter((p) => (p.kind === 'ic' && HOT_IC.test(p.ic)) || (p.pads.length && exposedPad(p)));
    how.push('热源按型号（线性充电、LDO 等）和外露焊盘推断');
  }
  if (L.hasKey('heatSensitive')) { cold = L.heatSensitive.map((id) => ctx.parts.get(id)).filter(Boolean); how.push('怕热器件取自 meta.layout.classes.heatSensitive'); } else {
    cold = ctx.partList.filter((p) => p.kind === 'crystal' || HEAT_SENSITIVE_IC.test(p.ic) || /^(BT|BAT)\d+/i.test(p.id));
    how.push('怕热器件按型号和位号推断（电解或钽电容、晶振、板载电池座、温度传感器）');
  }
  how = how.join('；');
  if (!hot.length || !cold.length) return na([`${how}：${hot.length ? `热源 ${hot.map((p) => p.id).join('、')}` : '没有热源'}，${cold.length ? `怕热器件 ${cold.map((p) => p.id).join('、')}` : '没有怕热器件'}`]);
  const g = needGeometry(ctx);
  if (g) return g;
  const bad = [];
  let min = null;
  for (const h of hot) {
    for (const c of cold) {
      if (h === c || !h.bbox || !c.bbox) continue;
      const d = G.rectGap(h.bbox, c.bbox);
      if (!min || d < min.d) min = { h, c, d };
      if (d < 200) bad.push(`${h.id} 与 ${c.id} ${f1(d)} mil`);
    }
  }
  if (bad.length) return fail([ctx.placementOnly ? null : how, `热源与怕热器件外框间距 < 200 mil：${listText(bad)}`], '把怕热器件移到热源 200 mil（5 mm）以外');
  if (!min) return na([how]);
  return pass([how, `最近的是 ${min.h.id} 与 ${min.c.id} ${f1(min.d)} mil ≥ 200 mil`]);
}

export const rules = { 'WL-THM-001': thm001, 'WL-THM-002': thm002 };
