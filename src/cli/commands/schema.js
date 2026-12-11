// wish schema：查看某个文件的格式。默认打印字段表（给模型看），--json 打印完整 JSON Schema。
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';
import { SCHEMA_FILES, hasSchema, loadSchema, schemaTable } from '../../schema/index.js';

function schema(argv, io) {
  const a = parseArgs(argv, { values: [], flags: ['json'], positional: 1 });
  const name = a._[0];
  if (!name) throw new InputError(`用法：wish schema <${Object.keys(SCHEMA_FILES).join('|')}> [--json]`);
  if (!SCHEMA_FILES[name]) throw new InputError(`没有名为 ${name} 的格式；可选：${Object.keys(SCHEMA_FILES).join('、')}`);
  if (!hasSchema(name)) throw new InputError(`格式文件 schemas/${SCHEMA_FILES[name]} 还不存在`);
  io.stdout(a.json ? JSON.stringify(loadSchema(name), null, 2) : schemaTable(name));
  return 0;
}

export const command = {
  name: 'schema',
  order: 6,
  summary: '打印某个文件格式的字段表（写文件前先看，不要凭记忆写字段）',
  usage: ['node bin/wish.js schema <spec|blocks|floorplan|routes|teardrops|block> [--json]'],
  options: ['spec|blocks|block|floorplan|routes|teardrops  格式名：规格、功能块、布局、走线、泪滴声明', '--json              打印完整的 JSON Schema（默认打印字段表）'],
  examples: ['node bin/wish.js schema spec'],
  exit: '0；2 格式名写错',
  run: schema
};
