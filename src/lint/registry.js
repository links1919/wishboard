// 规则注册表：rules.json 中的规则 ID → 检查函数。每类规则一个文件。
import { rules as mechanical } from './mechanical.js';
import { rules as outline } from './outline.js';
import { rules as partition } from './partition.js';
import { rules as power } from './power.js';
import { rules as thermal } from './thermal.js';
import { rules as signal } from './signal.js';
import { rules as routing } from './routing.js';
import { rules as local } from './local.js';
import { rules as dfm } from './dfm.js';

export const IMPLEMENTATIONS = Object.freeze({
  ...mechanical, ...outline, ...partition, ...power, ...thermal, ...signal, ...routing, ...dfm, ...local
});

/** 核对 rules.json 与实现是否一一对应，返回警告列表。 */
export function registryWarnings(rulesDoc) {
  const warnings = [];
  const ids = new Set(rulesDoc.rules.map((r) => r.id));
  for (const r of rulesDoc.rules) {
    const auto = r.check && r.check.auto === true;
    const has = Object.prototype.hasOwnProperty.call(IMPLEMENTATIONS, r.id);
    if (auto && !has) warnings.push(`规则 ${r.id} 标了 check.auto = true，但 lint 中没有实现，结果记为“无法判断”`);
    if (r.check && r.check.implemented === true && !has) warnings.push(`规则 ${r.id} 标了 check.implemented = true，但 lint 中没有实现`);
    if (r.check && r.check.implemented === false && has && auto) warnings.push(`规则 ${r.id} 已有实现，但 check.implemented = false`);
    if (!auto && has) warnings.push(`规则 ${r.id} 有实现，但 check.auto 不是 true，按人工检查处理，不运行实现`);
  }
  for (const id of Object.keys(IMPLEMENTATIONS)) {
    if (!ids.has(id)) warnings.push(`lint 实现了 ${id}，但 rules.json 中没有这条规则`);
  }
  return warnings;
}
