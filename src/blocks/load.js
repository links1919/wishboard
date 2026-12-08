// 功能块库的加载和格式检查。块放在 <目录>/<块 id>/block.json。
// 查找目录：环境变量 WISH_BLOCKS_PATH（可多个，用系统路径分隔符隔开）在前，仓库的 blocks/ 在后；同名的块取先找到的。
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../lint/load.js';
import { readJsonFile } from '../pipeline/files.js';
import { validateWith } from '../schema/index.js';
import { formatSchemaError } from '../schema/validator.js';
import { hasFunc, FUNCS } from '../metrics/registry.js';
import { placeholdersIn, resolveParams } from './params.js';
import { validateDerive } from './derive.js';
import { CATALOG } from './catalog.js';

export const DEFAULT_BLOCKS_DIR = path.join(PACKAGE_ROOT, 'blocks');

export function blockDirs(env = process.env) {
  const extra = (env.WISH_BLOCKS_PATH || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  return [...extra.map((d) => path.resolve(d)), DEFAULT_BLOCKS_DIR];
}

/** 格式之外的检查：占位符、端口网络、指标函数、默认值。返回错误信息数组。 */
export function validateBlock(block, dirName = null) {
  const errs = validateWith('block', block).map(formatSchemaError);
  if (errs.length) return errs;
  if (dirName && block.id !== dirName) errs.push(`id "${block.id}" 与目录名 "${dirName}" 不一致`);
  const params = new Set(Object.keys(block.params));
  const textual = { parts: block.parts, expect: block.expect, sch: block.sch, pcb: block.pcb, nets: block.nets, blocks: block.blocks };
  for (const name of placeholdersIn(textual)) {
    if (!params.has(name)) errs.push(`占位符 \${${name}} 没有对应的参数`);
  }
  const portNames = new Set(Object.keys(block.ports));
  for (const [pname, port] of Object.entries(block.ports)) {
    for (const name of placeholdersIn([port.v_min, port.v_max, port.current_mA])) {
      if (!params.has(name)) errs.push(`端口 ${pname} 的占位符 \${${name}} 没有对应的参数`);
    }
    if (port.follows !== undefined) {
      if (port.role !== 'power-out') errs.push(`端口 ${pname}：只有 power-out 端口能写 follows`);
      if (!portNames.has(port.follows)) errs.push(`端口 ${pname} 的 follows 指向不存在的端口 ${port.follows}`);
    }
    if (port.role === 'power-out' && port.follows === undefined && (port.v_min === undefined || port.v_max === undefined)) {
      errs.push(`端口 ${pname} 是 power-out，必须写 v_min、v_max（或用 follows 跟随另一个端口）`);
    }
    if (port.role === 'power-in' && (port.v_min === undefined || port.v_max === undefined)) {
      errs.push(`端口 ${pname} 是 power-in，必须写允许的 v_min、v_max`);
    }
  }
  if (block.parts.length) {
    const nets = new Set(block.parts.flatMap((p) => Object.values(p.pins || {})));
    for (const [pname, port] of Object.entries(block.ports)) {
      if (!nets.has(port.net)) errs.push(`端口 ${pname} 的网络 ${port.net} 在 parts 的引脚里没有出现`);
    }
  }
  for (const [key, m] of Object.entries(block.metrics || {})) {
    if (!hasFunc(m.fn)) { errs.push(`指标 ${key} 引用了不存在的函数 ${m.fn}`); continue; }
    const f = FUNCS[m.fn];
    for (const a of Object.keys(f.args)) {
      if (m.args[a] === undefined && !(f.optional || []).includes(a)) errs.push(`指标 ${key}（${m.fn}）缺少参数 ${a}`);
    }
    for (const a of Object.keys(m.args)) if (!Object.prototype.hasOwnProperty.call(f.args, a)) errs.push(`指标 ${key}（${m.fn}）没有参数 ${a}`);
    const out = m.out || key;
    if (!Object.prototype.hasOwnProperty.call(f.outputs, out)) errs.push(`指标 ${key}：函数 ${m.fn} 没有输出 ${out}（有：${Object.keys(f.outputs).join('、')}）`);
    for (const ph of placeholdersIn(m.args)) {
      if (ph.startsWith('port:')) { if (!portNames.has(ph.slice(5))) errs.push(`指标 ${key} 引用了不存在的端口 ${ph.slice(5)}`); } else if (!params.has(ph)) errs.push(`指标 ${key} 的占位符 \${${ph}} 没有对应的参数`);
    }
  }
  errs.push(...validateDerive(block));
  errs.push(...validateRefs(block));
  // 默认值越界与其他错误一起报告；结构有误导致参数代入出错时，只报前面的错误
  try {
    for (const p of resolveParams(block, {}).problems) errs.push(`默认值有问题：${p.msg}`);
  } catch (e) {
    if (!errs.length) errs.push(`参数代入出错：${e.message}`);
  }
  return errs;
}

/** 位号的一致性：端口焊盘、BOM、原理图和 PCB 模板、几何缓存里出现的位号都必须是 parts 里的器件。 */
function validateRefs(block) {
  const errs = [];
  const refs = new Set(block.parts.map((p) => p.id));
  const pinsOf = new Map(block.parts.map((p) => [p.id, new Set(Object.keys(p.pins || {}))]));
  for (const p of block.parts) {
    if (p.catalog && !CATALOG[p.catalog]) errs.push(`器件 ${p.id} 的 catalog ${p.catalog} 不存在`);
  }
  for (const [pname, port] of Object.entries(block.ports)) {
    if (!port.pad) continue;
    const [ref, num] = port.pad.split('.');
    if (!refs.has(ref)) errs.push(`端口 ${pname} 的 pad ${port.pad}：没有器件 ${ref}`);
    else if (!pinsOf.get(ref).has(num)) errs.push(`端口 ${pname} 的 pad ${port.pad}：器件 ${ref} 没有引脚 ${num}`);
    else if (block.parts.find((p) => p.id === ref).pins[num] !== port.net) errs.push(`端口 ${pname} 的 pad ${port.pad} 接的是 ${block.parts.find((p) => p.id === ref).pins[num]}，不是端口网络 ${port.net}`);
  }
  for (const b of block.bom || []) if (!refs.has(b.ref)) errs.push(`bom 里的 ${b.ref} 不在 parts 里`);
  const place = (block.sch && block.sch.place) || {};
  for (const r of Object.keys(place)) if (!refs.has(r)) errs.push(`sch.place 里的 ${r} 不在 parts 里`);
  const pcbPlace = (block.pcb && block.pcb.place) || {};
  for (const r of Object.keys(pcbPlace)) if (!refs.has(r)) errs.push(`pcb.place 里的 ${r} 不在 parts 里`);
  if (block.pcb && block.pcb.place) for (const r of refs) if (!pcbPlace[r]) errs.push(`器件 ${r} 在 pcb.place 里没有坐标`);
  if (block.sch && block.sch.place) for (const r of refs) if (!place[r]) errs.push(`器件 ${r} 在 sch.place 里没有坐标`);
  return errs;
}

/**
 * 加载功能块库。
 * @returns {{blocks: Map<string, {block, file}>, problems: Array<{id, file, errors}>, dirs: string[]}}
 */
export function loadLibrary({ dirs = blockDirs() } = {}) {
  const blocks = new Map();
  const problems = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const file = path.join(dir, ent.name, 'block.json');
      if (!fs.existsSync(file)) continue;
      if (blocks.has(ent.name)) continue;
      const r = readJsonFile(file);
      if (!r.ok) { problems.push({ id: ent.name, file, errors: [r.missing ? '文件不存在' : `不是合法的 JSON（第 ${r.parse.line} 行）`] }); continue; }
      const errors = validateBlock(r.data, ent.name);
      if (errors.length) { problems.push({ id: ent.name, file, errors }); continue; }
      blocks.set(r.data.id, { block: r.data, file });
    }
  }
  return { blocks, problems, dirs };
}
