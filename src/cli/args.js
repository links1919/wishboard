// 极简命令行参数解析：--key value、--key=value、布尔开关。未知参数视为输入错误。
import { InputError } from '../lint/load.js';

/**
 * @param {string[]} argv
 * @param {{values: string[], flags: string[]}} spec
 */
export function parseArgs(argv, spec) {
  const values = new Set(spec.values || []);
  const flags = new Set(spec.flags || []);
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new InputError(`无法识别的参数：${a}`);
    let key = a.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    if (flags.has(key)) {
      if (val !== undefined) throw new InputError(`--${key} 不带参数值`);
      out[key] = true;
      continue;
    }
    if (!values.has(key)) throw new InputError(`未知参数：--${key}`);
    if (val === undefined) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new InputError(`--${key} 缺少参数值`);
      val = argv[i + 1];
      i += 1;
    }
    out[key] = val;
  }
  return out;
}
