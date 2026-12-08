// 参数化无源件的器件目录：取值由参数决定的电阻、电容（block.json 中 parts[].catalog），按取值查立创编号和型号。
//
// 目录里只收已经核实过的器件：全部取自基线 runs/2026-12-06_opus-5.5_555/ 的 design.json（官方 build.js 已按立创编号
// 导入成功），封装名取自同一次运行的 lib/resolved-*.json 和 logs/0xx-search-*.txt（官方库搜索结果的 footprintName）。
// 不在目录里的取值不猜编号：compose 报错，修改建议列出目录里最接近的取值（任务 06 接入实时选型后再扩充）。
import { parseValue, formatPart } from '../metrics/units.js';

const SRC = '基线 runs/2026-12-06_opus-5.5_555/design/design.json（官方库导入成功）';

export const CATALOG = {
  R0603: {
    dim: 'resistance', package: 'R0603', items: [
      { value: '100R', lcsc: 'C22775', mpn: '0603WAF1000T5E' },
      { value: '150R', lcsc: 'C22808', mpn: '0603WAF1500T5E' },
      { value: '1k', lcsc: 'C21190', mpn: '0603WAF1001T5E' },
      { value: '3.9k', lcsc: 'C23018', mpn: '0603WAF3901T5E' },
      { value: '5.1k', lcsc: 'C23186', mpn: '0603WAF5101T5E' },
      { value: '47k', lcsc: 'C25819', mpn: '0603WAF4702T5E' },
      { value: '330k', lcsc: 'C23137', mpn: '0603WAF3303T5E' }
    ]
  },
  C0603: {
    dim: 'capacitance', package: 'C0603', items: [
      { value: '10nF', lcsc: 'C57112', mpn: '0603B103K500NT' },
      { value: '100nF', lcsc: 'C14663', mpn: 'CC0603KRX7R9BB104' }
    ]
  },
  C0805: {
    dim: 'capacitance', package: 'C0805', items: [
      { value: '10uF', lcsc: 'C15850', mpn: 'CL21A106KAYNNNE_C15850' },
      { value: '22uF', lcsc: 'C45783', mpn: 'CL21A226MAQNNNE' }
    ]
  }
};

export const CATALOG_SOURCE = SRC;

/**
 * 按取值查目录。
 * @returns {{ok: true, item, package} | {ok: false, error, near: string[]}}
 */
export function lookup(family, value) {
  const fam = CATALOG[family];
  if (!fam) return { ok: false, error: `没有器件目录 ${family}`, near: [] };
  const p = parseValue(value, fam.dim);
  if (!p.ok) return { ok: false, error: `取值 ${value} 无法理解：${p.error}`, near: [] };
  const withSI = fam.items.map((it) => ({ it, si: parseValue(it.value, fam.dim).si }));
  const hit = withSI.find((x) => Math.abs(x.si - p.si) <= x.si * 1e-6);
  if (hit) return { ok: true, item: hit.it, package: fam.package };
  const near = withSI.sort((a, b) => Math.abs(Math.log(a.si / p.si)) - Math.abs(Math.log(b.si / p.si))).slice(0, 3).map((x) => x.it.value);
  return {
    ok: false,
    error: `${family} 目录里没有 ${formatPart(p.si, fam.dim)}（目录只收已核实立创编号的器件，来源：${SRC}）`,
    near
  };
}
