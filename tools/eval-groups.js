// node tools/eval-groups.js 工程.epro2 [--board 板名] --out 目录 [--answer self|已摆工程.epro2|design.json]
// 也可输入 design.json 或考场目录；--positions-from 原理图.epro2 补符号位置；--blocks 按功能块评估。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/cli/args.js';
import { openProject, readSchematic, importProject, buildProject, pcbNetlist } from '../src/import/index.js';
import { selectBoard } from '../src/import/project.js';
import { liveRecords } from '../src/import/epru.js';
import { buildContext } from '../src/lint/context.js';
import { group } from '../src/placement/group.js';
import { blockAnswers, placementAnswers, evaluate, LIMIT, CLOSE } from './group-score.js';
import { drawGroups } from './group-view.js';

const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const isProject = file => /\.epro2$/i.test(file);

function exam(dir) {
  const parts = json(path.join(dir, '器件.json')).map(p => ({ id: p.位号, ic: p.名称, value: p.值, footprint: p.封装,
    pins: Object.fromEntries(p.焊盘.map(q => [q.num, q.net || 'NC'])) }));
  const index = new Map(parts.map(p => [p.id, p])), powers = {};
  for (const n of json(path.join(dir, '网络.json'))) {
    if (n.类型 === '电源' || n.类型 === '地') powers[n.网络] = n.类型 === '电源' ? 'up' : 'down';
    for (const pin of n.引脚) {
      const dot = pin.indexOf('.'), p = index.get(pin.slice(0, dot));
      if (!p || dot < 1) throw Error(`无法匹配考场引脚 ${pin}`);
      p.pins[pin.slice(dot + 1)] = n.网络;
    }
  }
  return { parts, powers };
}

export function readInput(file, board) {
  let design, positions;
  if (isProject(file)) {
    const sch = readSchematic(selectBoard(openProject(file), board));
    if (!sch.parts.length) throw Error('没有带位号的原理图器件');
    ({ design } = buildProject({ project: {}, sch, pcb: null, lib: sch.lib }));
    positions = Object.fromEntries(sch.parts.map(p => [p.ref, p.position]));
  } else design = fs.statSync(file).isDirectory() ? exam(file) : json(file);
  const parts = design.parts.map(({ id, ic, value, footprint, pins }) => ({ id, ic, value, footprint, pins }));
  if (new Set(parts.map(p => p.id)).size !== parts.length) throw Error('位号重复，不能可靠分组');
  return { netlist: { parts, powers: design.powers, nets: design.nets }, positions };
}

// 换过封装的工程可能保留旧 PAD_NET。同号不同网不能靠遍历顺序覆盖，核对当前 PCB 封装的焊盘 ID。
function pcbAnswer(file, board) {
  const { project, sch, pcb, refmap } = importProject(file, { board });
  if (!pcb?.padNets.some(p => p.net)) throw Error('答案工程缺少 PCB 焊盘网络，请用 --answer 指定已摆工程');
  const skipped = [];
  const padNets = pcb.padNets.filter(p => {
    const comp = pcb.compById.get(p.comp), fp = sch.lib.footprints.get(comp?.footprintUuid);
    if (!p.net || !fp) return true;
    const pads = liveRecords(fp, 'PAD').filter(q => String(q.body.num) === p.num);
    if (pads.some(q => q.id === p.padId)) return true;
    // 某些工程的 PAD_NET 不用库内 ID。只有该脚存在实际匹配的记录才排除失配记录。
    if (!pcb.padNets.some(t => t.comp === p.comp && t.num === p.num && pads.some(q => q.id === t.padId))) return true;
    skipped.push({ 位号: comp.designator, ...p });
    return false;
  });
  const pcbNets = pcbNetlist({ ...pcb, padNets }, refmap);
  const built = buildProject({ project, sch, pcb, lib: sch.lib, refmap, pcbNets, options: { netlist: 'pcb' } });
  built.design.parts = built.design.parts.filter(p => refmap.schToPcb.has(p.id));
  return { ...built, skipped };
}

function loadAnswer(file, board, netlist) {
  const placed = isProject(file) ? pcbAnswer(file, board) :
    { design: json(file), geometry: json(path.join(path.dirname(file), 'geometry.json')) };
  const ids = new Set(netlist.parts.map(p => p.id));
  const ctx = buildContext(placed);
  // 机械安装孔可能只存在于已摆板的 design；不把它们当成待配对的电气器件。
  ctx.partList = ctx.partList.filter(p => ids.has(p.id) && p.kind !== 'mountingHole' && p.place && p.pads.length);
  const common = new Set(ctx.partList.map(p => p.id));
  ctx.pads = ctx.pads.filter(q => common.has(q.ref));
  if (!common.size) throw Error('没有共同且已摆、有焊盘的器件');
  return { ctx, answers: placementAnswers(ctx), details: { 距离阈值: LIMIT, 近似并列阈值: CLOSE,
    参与器件: common.size, 未参与: [...ids].filter(id => !common.has(id)), 排除旧焊盘记录: placed.skipped || [] } };
}

export function run(argv) {
  const a = parseArgs(argv, { positional: 1, values: ['board', 'out', 'answer', 'positions-from'], flags: ['blocks'] });
  const file = a._[0];
  if (!file || !a.out || (a.answer && a.blocks)) throw Error('用法：node tools/eval-groups.js <输入> --out <目录> [--board 板名] [--positions-from 工程] [--answer self|已摆工程|design.json 或 --blocks]');
  const input = readInput(file, a.board);
  const positions = a['positions-from'] ? readInput(a['positions-from'], a.board).positions : input.positions;
  if (a['positions-from'] && !positions) throw Error('符号位置要由 .epro2 提供');
  // 两种预测都在打开答案之前完成。原理图缺件时仍保留全网表推断，只在打分时取交集。
  const runs = [['纯网表', group(input.netlist)]];
  if (positions) runs.push(['含位置', group(input.netlist, { positions })]);
  let answer;
  if (a.blocks) answer = { answers: blockAnswers(json(file)) };
  if (a.answer) answer = loadAnswer(a.answer === 'self' ? file : a.answer, a.board, input.netlist);
  for (const [mode, result] of runs) {
    const dir = path.join(a.out, mode);
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, '分组.json'), result);
    if (!answer) continue;
    const score = evaluate(result, answer.answers);
    write(path.join(dir, '评估.json'), { ...answer.details, ...score });
    console.log(mode, JSON.stringify(score.统计));
    if (answer.ctx) drawGroups(answer.ctx, result, score, `${a.board || path.basename(file)} · ${mode}`, path.join(dir, '对照'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
