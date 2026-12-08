// wish blocks：查看功能块库。list 列出全部块；show 给出参数、端口、指标和一份可以直接抄的实例模板。
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';
import { closest } from '../../schema/validator.js';
import { loadLibrary } from '../../blocks/load.js';

const ID_HINT = { 'power-input': 'pwr_in', charger: 'chg', protection: 'prot', 'power-switch': 'sw', regulator: 'reg', battery: 'bat',
  oscillator: 'osc', 'led-driver': 'drv', indicator: 'ind', mcu: 'mcu', sensor: 'sens', comm: 'comm', connector: 'conn', mechanical: 'mech', other: 'blk' };
const ROLE_CN = { 'power-in': '用电', 'power-out': '供电', 'signal-in': '信号输入', 'signal-out': '信号输出', gnd: '地' };

function portText(name, p) {
  const v = p.follows ? `跟随 ${p.follows}` : p.v_min !== undefined ? `${p.v_min}～${p.v_max} V` : '';
  const i = p.current_mA !== undefined ? `${p.current_mA} mA` : '';
  return `${name}（${[ROLE_CN[p.role], v, i].filter(Boolean).join('，')}）`;
}

function list(lib, io, json) {
  if (json) {
    io.stdout(JSON.stringify({ dirs: lib.dirs.map(displayPath), blocks: [...lib.blocks.values()].map(({ block, file }) => ({ id: block.id, title: block.title, category: block.category, test_only: !!block.test_only, file: displayPath(file) })), problems: lib.problems }, null, 2));
    return 0;
  }
  const lines = [`功能块 ${lib.blocks.size} 个（查找目录：${lib.dirs.map(displayPath).join('；')}）`];
  if (!lib.blocks.size) lines.push('（库是空的：真正的功能块由任务 03b 编写）');
  for (const { block } of lib.blocks.values()) {
    lines.push(`- ${block.id}　${block.title}　[${block.category}]${block.test_only ? '　（仅测试用）' : ''}`);
    lines.push(`    端口：${Object.entries(block.ports).map(([n, p]) => portText(n, p)).join('、')}`);
    if (block.metrics) lines.push(`    指标：${Object.keys(block.metrics).join('、')}`);
  }
  for (const p of lib.problems) lines.push(`! ${p.id} 格式有误，已忽略：${p.errors.join('；')}`);
  lines.push('查看某个块：node bin/wish.js blocks show <块 id>');
  io.stdout(lines.join('\n'));
  return 0;
}

function show(lib, id, io, json) {
  const entry = lib.blocks.get(id);
  if (!entry) {
    const ids = [...lib.blocks.keys()];
    const near = closest(id, ids) || ids.find((k) => k.includes(id));
    throw new InputError(`没有功能块 ${id}${near ? `（是不是想写 ${near}？）` : ''}；用 wish blocks list 查看全部`);
  }
  const b = entry.block;
  if (json) { io.stdout(JSON.stringify(b, null, 2)); return 0; }
  const lines = [`${b.id} —— ${b.title}　v${b.version}　[${b.category}]${b.test_only ? '　（仅测试用，不能用于真实设计）' : ''}`];
  if (b.description) lines.push(`说明：${b.description}`);
  lines.push('参数（不写就用默认值）：');
  const params = Object.entries(b.params);
  if (!params.length) lines.push('  （无）');
  for (const [n, p] of params) {
    const rng = p.choices ? `可选 ${p.choices.join(' / ')}` : `范围 ${p.min ?? '—'}～${p.max ?? '—'}`;
    lines.push(`  ${n}：默认 ${JSON.stringify(p.default)}，单位 ${p.unit || '无'}，${rng}${p.series ? `，${p.series}` : ''}。${p.desc}`);
  }
  lines.push('端口（每个都要接网络，或写 "NC"）：');
  for (const [n, p] of Object.entries(b.ports)) lines.push(`  ${portText(n, p)}${p.desc ? `　${p.desc}` : ''}`);
  if (b.metrics) {
    lines.push('能算的指标：');
    for (const [k, m] of Object.entries(b.metrics)) lines.push(`  ${k} ← ${m.fn}(${Object.entries(m.args).map(([a, v]) => `${a}=${v}`).join(', ')})`);
  }
  const edge = b.pcb && b.pcb.edge;
  lines.push(`必须贴板边：${edge && edge.required ? `是（未旋转时朝 ${edge.side || '?'}）` : '否'}`);
  const inst = { id: ID_HINT[b.category] || 'blk', block: b.id, params: {}, ports: Object.fromEntries(Object.entries(b.ports).map(([n, p]) => [n, p.role === 'gnd' ? 'GND' : n])) };
  lines.push('实例模板（抄进 blocks.json 的 instances，改 id、要改的参数和网络名）：');
  lines.push(JSON.stringify(inst));
  lines.push(`文件：${displayPath(entry.file)}`);
  io.stdout(lines.join('\n'));
  return 0;
}

function blocks(argv, io) {
  const a = parseArgs(argv, { values: [], flags: ['json'], positional: 2 });
  const [sub, id] = a._;
  const lib = loadLibrary();
  if (sub === 'list' || !sub) return list(lib, io, a.json);
  if (sub === 'show') {
    if (!id) throw new InputError('用法：wish blocks show <块 id>');
    return show(lib, id, io, a.json);
  }
  throw new InputError(`blocks 的子命令只有 list 和 show，收到 ${sub}`);
}

export const command = {
  name: 'blocks',
  order: 7,
  summary: '查看功能块库：list 列出全部块，show 看一个块的参数、端口和实例模板（第 3 步用）',
  usage: ['node bin/wish.js blocks list | show <块 id> [--json]          # 功能块库（WISH_BLOCKS_PATH 可加目录）'],
  options: ['list                列出库里的全部功能块（默认）', 'show <块 id>        一个块的参数、端口、实例模板', '--json              输出 JSON'],
  examples: ['node bin/wish.js blocks list'],
  notes: ['块的查找目录：环境变量 WISH_BLOCKS_PATH（多个目录用系统路径分隔符隔开）在前，仓库的 blocks/ 在后。'],
  exit: '0；2 块 id 不存在或参数错误',
  run: blocks
};
