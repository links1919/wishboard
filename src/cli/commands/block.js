// wish block check <块 id>：单个功能块放在刚好容纳它的小板上做全套检查（格式、原理图自检、lint-pcb、drc-lite、连通性、官方 intent.js）。
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';
import { loadLibrary } from '../../blocks/load.js';
import { checkBlock, formatBlockCheck } from '../../blocks/check.js';
import { formatJson } from '../../util/json.js';

/** --params k=v,k2=v2：数字按数字，其余按字符串（例如 47k、10uF）。 */
export function parseParamList(text) {
  const out = {};
  if (!text) return out;
  for (const kv of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = kv.indexOf('=');
    if (i <= 0) throw new InputError(`--params 的写法是 名字=值，多个用逗号隔开，收到 ${kv}`);
    const k = kv.slice(0, i).trim(); const v = kv.slice(i + 1).trim();
    out[k] = v !== '' && Number.isFinite(Number(v)) ? Number(v) : v;
  }
  return out;
}

const writeJson = (dir, name, data) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), formatJson(data), 'utf8'); };

// ---------------------------------------------------------------- block check
function blockCmd(argv, io) {
  const a = parseArgs(argv, { values: ['params', 'out'], flags: ['json', 'no-official', 'verbose'], positional: 2 });
  const [sub, id] = a._;
  if (sub !== 'check') throw new InputError(`block 的子命令只有 check，收到 ${sub || '（无）'}；查看块用 wish blocks show`);
  if (!id) throw new InputError('用法：wish block check <块 id> [--params k=v,...]');
  const library = loadLibrary();
  if (!library.blocks.has(id)) throw new InputError(`没有功能块 ${id}；用 wish blocks list 查看全部`);
  const r = checkBlock({ library, id, params: parseParamList(a.params), official: !a['no-official'] });
  if (a.out && r.design) { writeJson(a.out, 'design.json', r.design); writeJson(a.out, 'geometry.json', r.geometry); }
  if (a.json) {
    const { design, geometry, ...rest } = r;
    io.stdout(JSON.stringify(rest, null, 2));
  } else io.stdout(formatBlockCheck(r, { verbose: !!a.verbose }) + (a.out && r.design ? `\n检查板的 design.json、geometry.json 已写入 ${displayPath(a.out)}` : ''));
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'block', order: 8,
  summary: '单个功能块的全套检查：放在刚好容纳它的小板上，跑格式、原理图自检、lint-pcb、drc-lite、官方 intent.js',
  usage: ['node bin/wish.js block check <块 id> [--params k=v,...] [--no-official] [--out 目录] [--json]   # 功能块自检'],
  options: ['--params k=v,...   覆盖参数，例如 charge_mA=500 或 period_s=4,duty=0.6', '--no-official       不运行官方 intent.js（默认在临时副本上运行）', '--out 目录          把检查板的 design.json、geometry.json 写出来', '--verbose           列出每条规则的证据；--json 输出 JSON'],
  examples: ['node bin/wish.js block check tp4056-charger --params charge_mA=500 --no-official'],
  notes: ['块级不适用的规则（安装孔、板框等）记为“不适用”，过滤表和理由见 src/blocks/check.js。'],
  exit: '0 通过；1 不通过（参数越界、原理图自检、must 级 lint、drc-lite、intent 任一项）；2 输入错误',
  run: blockCmd
};
