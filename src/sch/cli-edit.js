// wish sch new / show / edit。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../cli/args.js';
import { quotePath, wishCmd } from '../cli/common.js';
import { InputError, readJson } from '../lint/load.js';
import { ensureDir } from '../util/atomic.js';
import { readSheet } from './sheet.js';
import { applyEdits } from './edit.js';
import { blankProject } from './blank.js';

const at = ([x, y]) => `(${x},${y})`;
const arrow = ([x, y]) => (x ? (x > 0 ? '→' : '←') : y > 0 ? '↓' : '↑');

function writeNew(file, bytes) {
  if (fs.existsSync(file)) throw new InputError(`${file} 已经存在，换一个文件名`);
  const dir = path.dirname(path.resolve(file));
  if (!fs.existsSync(dir)) ensureDir(dir);
  fs.writeFileSync(file, bytes, { flag: 'wx' });
}

/** 给 AI 看的文字：每个器件一行，下面是引脚的编号、名字、坐标、朝向和网络。 */
export function describe(sheet, refs) {
  const only = refs && new Set(refs), out = [];
  const parts = sheet.parts.filter(p => !only || only.has(p.ref));
  if (!only) {
    out.push(`图页 ${sheet.page}${sheet.pages.length > 1 ? `（共 ${sheet.pages.join('、')}）` : ''}：${parts.length} 个器件，${Object.keys(sheet.nets).length} 个网络。坐标 [x,y]，1 单位 = 10 mil，格点 5，上方是负 y`);
    if (sheet.area) out.push(`图框 ${at(sheet.area.slice(0, 2))}–${at(sheet.area.slice(2))}`);
    const boxes = sheet.parts.map(p => p.box);
    if (boxes.length) out.push(`器件占用 (${Math.min(...boxes.map(b => b[0]))},${Math.min(...boxes.map(b => b[1]))})–(${Math.max(...boxes.map(b => b[2]))},${Math.max(...boxes.map(b => b[3]))})`);
  }
  for (const p of parts) {
    out.push([p.ref, p.value || '-', p.name, p.code, at(p.at), p.rot && `转${p.rot}`, p.mirror && '镜像', `外框${at(p.box.slice(0, 2))}–${at(p.box.slice(2))}`].filter(Boolean).join('  '));
    const pins = p.pins.map(q => `${q.num}${q.name && q.name !== q.num ? ` ${q.name}` : ''} ${at(q.at)}${arrow(q.out)} ${q.net ?? (q.nc ? '不连接' : '未接')}`);
    for (let i = 0; i < pins.length; i += 3) out.push('  ' + pins.slice(i, i + 3).join(' | '));
  }
  if (!only) {
    if (sheet.powers.length) out.push('电源和地符号：' + sheet.powers.map(p => p.net + at(p.at)).join(' '));
    if (sheet.frames.length) out.push('分区框：' + sheet.frames.map(f => `${at(f.box.slice(0, 2))}–${at(f.box.slice(2))}`).join(' '));
    if (sheet.texts.length) out.push('文字：' + sheet.texts.map(t => `“${t.text}”${at(t.at)}`).join(' '));
    out.push(...sheet.warnings);
  }
  return out.join('\n');
}

const commands = {
  new(argv, io) {
    const a = parseArgs(argv, { values: ['name', 'out'] });
    if (!a.name || !a.out) throw new InputError('需要 --name <名称> --out <新工程.epro2>');
    writeNew(a.out, blankProject({ name: a.name }));
    io.stdout(`已新建 ${a.out}：一页空原理图（A4 图框，可画范围 (10,-815)–(1160,-10)）和一块空板\n接着写改图.json，运行 ${wishCmd()} sch edit ${quotePath(a.out)} --file 改图.json --out <新工程.epro2>`);
    return 0;
  },
  show(argv, io) {
    const a = parseArgs(argv, { values: ['ref', 'page'], flags: ['json'], positional: 1 });
    if (!a._[0]) throw new InputError('需要工程文件：sch show <工程.epro2>');
    const { stream, ...sheet } = readSheet(a._[0], { page: a.page });
    const refs = a.ref?.split(/[,，]/).map(r => r.trim()).filter(Boolean);
    const lost = refs?.filter(r => !sheet.parts.some(p => p.ref === r)) ?? [];
    if (lost.length) throw new InputError(`图里没有 ${lost.join('、')}`);
    io.stdout(a.json ? JSON.stringify(refs ? sheet.parts.filter(p => refs.includes(p.ref)) : sheet) : describe(sheet, refs));
    return 0;
  },
  edit(argv, io) {
    const a = parseArgs(argv, { values: ['file', 'out', 'page'], positional: 1 });
    if (!a._[0] || !a.file || !a.out) throw new InputError('需要 sch edit <工程.epro2> --file <改图.json> --out <新工程.epro2>');
    if (fs.existsSync(a.out)) throw new InputError(`${a.out} 已经存在，换一个文件名`);
    const { bytes, did, errors } = applyEdits(a._[0], readJson(a.file, '改图文件'), { page: a.page });
    if (errors.length) throw new InputError(`没有写出文件，先改这几处：\n  ${errors.join('\n  ')}`);
    writeNew(a.out, bytes);
    io.stdout(`${did.join('\n')}\n已写出 ${a.out}`);
    return 0;
  }
};

export const run = async (op, argv, io) => commands[op](argv, io);
