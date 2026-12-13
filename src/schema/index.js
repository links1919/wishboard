// 读取 schemas/ 下的 JSON Schema，并把它展开成给模型看的字段表（wish schema）。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, InputError } from '../lint/load.js';
import { validate, joinPath } from './validator.js';

export const SCHEMA_DIR = path.join(PACKAGE_ROOT, 'schemas');

/** wish schema 可查看的格式：名字 → 文件。block 是功能块作者用的，不在步骤卡里出现。 */
export const SCHEMA_FILES = {
  spec: 'spec.schema.json',
  blocks: 'blocks.schema.json',
  floorplan: 'floorplan.schema.json',
  routes: 'routes.schema.json',
  'route-plan': 'route-plan.schema.json',
  'route-edits': 'route-edits.schema.json',
  teardrops: 'teardrops.schema.json',
  import: 'import.schema.json',
  block: 'block.schema.json'
};

const cache = new Map();

export function schemaPath(name) {
  if (!SCHEMA_FILES[name]) throw new InputError(`没有名为 ${name} 的格式；可选：${Object.keys(SCHEMA_FILES).join('、')}`);
  return path.join(SCHEMA_DIR, SCHEMA_FILES[name]);
}

export function hasSchema(name) {
  return Boolean(SCHEMA_FILES[name]) && fs.existsSync(path.join(SCHEMA_DIR, SCHEMA_FILES[name]));
}

export function loadSchema(name) {
  if (cache.has(name)) return cache.get(name);
  const file = schemaPath(name);
  if (!fs.existsSync(file)) throw new InputError(`格式文件不存在：schemas/${SCHEMA_FILES[name]}`);
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.set(name, s);
  return s;
}

export function validateWith(name, data) {
  return validate(loadSchema(name), data);
}

// ---------------------------------------------------------------- 字段表

const TYPE_CN = { string: '字符串', number: '数字', integer: '整数', boolean: '布尔', object: '对象', array: '数组', null: 'null' };

function deref(s, root) {
  let cur = s;
  for (let i = 0; i < 20 && cur && cur.$ref; i += 1) {
    const m = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(cur.$ref);
    cur = m ? root[m[1]][m[2]] : null;
  }
  return cur || {};
}

function typeText(s, root) {
  if (s.const !== undefined) return `固定为 ${JSON.stringify(s.const)}`;
  if (s.enum) return `可选 ${s.enum.map((e) => (e === null ? 'null' : e)).join('|')}`;
  const alts = s.anyOf || s.oneOf;
  // 只用来约束“至少写一个字段”的 anyOf（分支没有类型）不改变类型，按本身的 type 显示
  if (alts && !(s.type && alts.every((a) => !a.type && !a.$ref && !a.enum && a.const === undefined))) return alts.map((a) => typeText(deref(a, root), root)).join(' 或 ');
  const types = [].concat(s.type || []);
  let t = types.map((x) => TYPE_CN[x] || x).join('|') || '任意';
  const range = [];
  if (s.minimum !== undefined) range.push(`≥${s.minimum}`);
  if (s.exclusiveMinimum !== undefined) range.push(`>${s.exclusiveMinimum}`);
  if (s.maximum !== undefined) range.push(`≤${s.maximum}`);
  if (s.minItems && s.minItems === s.maxItems) range.push(`恰好 ${s.minItems} 项`);
  else {
    if (s.minItems) range.push(`至少 ${s.minItems} 项`);
    if (s.maxItems !== undefined) range.push(`最多 ${s.maxItems} 项`);
  }
  if (s.pattern) range.push(`格式 ${s.pattern}`);
  if (range.length) t += `（${range.join('，')}）`;
  return t;
}

/** 把 schema 展开成“路径 / 类型 / 说明”的行，* 表示必填。 */
export function describeSchema(schema, { maxDepth = 6 } = {}) {
  const rows = [];
  const walk = (s0, p, required, depth) => {
    const s = deref(s0, schema);
    const alts = (s.anyOf || s.oneOf || []).map((a) => deref(a, schema));
    const objAlt = alts.find((a) => a.type === 'object' || a.properties);
    const arrAlt = alts.find((a) => a.type === 'array' || a.items);
    if (p) rows.push({ path: p, required, type: typeText(s, schema), desc: (s0 && s0.description) || s.description || '' });
    if (depth >= maxDepth) return;
    const obj = s.properties ? s : objAlt;
    if (obj && obj.properties) {
      const req = new Set(obj.required || []);
      for (const [k, v] of Object.entries(obj.properties)) walk(v, joinPath(p, k), req.has(k), depth + 1);
      if (obj.additionalProperties && obj.additionalProperties !== true) walk(obj.additionalProperties, `${p}.<名字>`, false, depth + 1);
    } else if (obj && obj.additionalProperties && obj.additionalProperties !== true) {
      walk(obj.additionalProperties, `${p}.<名字>`, false, depth + 1);
    } else if (s.additionalProperties && s.additionalProperties !== true) {
      walk(s.additionalProperties, `${p}.<名字>`, false, depth + 1);
    }
    const arr = s.items ? s : arrAlt;
    if (arr && arr.items) walk(arr.items, `${p}[]`, false, depth + 1);
  };
  walk(schema, '', true, 0);
  return rows;
}

export function schemaTable(name) {
  const s = loadSchema(name);
  const rows = describeSchema(s);
  const width = Math.min(40, Math.max(...rows.map((r) => r.path.length)) + 2);
  const lines = [`${s.title || name}（${SCHEMA_FILES[name]}）`];
  if (s.description) lines.push(s.description);
  lines.push('* 表示必填。完整的 JSON Schema 用 --json 查看。', '');
  for (const r of rows) {
    lines.push(`${r.required ? '*' : ' '} ${r.path.padEnd(width)}${r.type}${r.desc ? `  —— ${r.desc}` : ''}`);
  }
  return lines.join('\n');
}
