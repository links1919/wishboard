// wish import：读嘉立创 EDA 专业版工程（.epro2），输出 design.json + geometry.json + import-report。纯离线，不启动客户端。
import { read } from '../../util/atomic.js';
import { formatJson } from '../../util/json.js';
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';

async function importCmd(argv, io) {
  const a = parseArgs(argv, { values: ['out', 'board', 'netlist', 'label-alias', 'power-alias'], flags: ['allow-netlist-diff', 'json'], positional: 1 });
  const file = a._[0];
  if (!file) throw new InputError('wish import 需要一个 .epro2 工程文件：wish import <工程.epro2> [--board <板名>] --out <目录>');
  if (!a.out) throw new InputError('wish import 需要 --out <目录>（写 design.json、geometry.json、import-report.json/.md）');
  if (a.netlist !== undefined && !['sch', 'pcb'].includes(a.netlist)) throw new InputError(`--netlist 只能是 sch 或 pcb，收到 ${a.netlist}`);
  if (a['label-alias'] !== undefined && !['none', 'slash'].includes(a['label-alias'])) throw new InputError(`--label-alias 只能是 none 或 slash，收到 ${a['label-alias']}`);
  if (a['power-alias'] !== undefined && !['none', 'flag'].includes(a['power-alias'])) throw new InputError(`--power-alias 只能是 none 或 flag，收到 ${a['power-alias']}`);
  const { importProject, writeImport, ImportError } = await import('../../import/index.js');
  let r, bytes;
  try {
    bytes = fs.readFileSync(file);
    r = importProject(bytes, { board: a.board, netlist: a.netlist || 'sch', labelAlias: a['label-alias'] || 'slash', powerAlias: a['power-alias'] || 'flag', allowNetlistDiff: !!a['allow-netlist-diff'] });
    r.report.source.file = path.basename(file);
  } catch (e) {
    if (e instanceof ImportError) throw new InputError(`${e.code}：${e.message}`);
    if (e && e.code === 'ENOENT') throw new InputError(`找不到文件：${file}`);
    throw e;
  }
  const dir = path.resolve(a.out), prior = read(path.join(dir,'进度.json'));
  // 同一份底稿可在核对差异后重新导入；不要让别的工程继承这块板的确认。
  if (prior && (!prior.已有PCB || ['design','geometry'].some(k =>
    formatJson(read(path.join(dir,k+'.json'))) !== formatJson(r[k])))) {
    throw new InputError('目标目录已有另一块板的进度，请另选 --out 目录');
  }
  const files = writeImport(r,dir);
  if (r.pcb?.comps.length) {
    const { fromPcb, recordSource } = await import('../../stages/create.js');
    try { fromPcb(dir,r); recordSource(dir,file,bytes); } catch (e) { throw new InputError(e.message); }
  }
  const rp = r.report;
  if (a.json) { io.stdout(JSON.stringify(rp, null, 2)); return r.ok ? 0 : 1; }
  const c = rp.counts;
  const lines = [
    `导入完成：${rp.source.title || path.basename(file)}（编辑器 ${rp.source.editorVersion || '未知'}）`,
    `  板子 ${rp.board.width}×${rp.board.height} mil，圆角 ${rp.board.cornerRadius} mil；器件 ${c.schParts}（背面 ${c.bottomParts}）+ 安装孔 ${c.mountingHoles}，焊盘 ${c.pads}，网络 ${c.designNets}`,
    `  走线 ${c.trackSegments} 段 → ${c.trackPolylines} 条折线，过孔 ${c.vias}，铺铜 ${c.pours}，禁布区 ${c.keepouts}，泪滴 ${c.teardrops}`
  ];
  const cmp = rp.netlist.comparison;
  lines.push(cmp ? `  网表比对（原理图 vs PCB，按成员集合）：一致 ${cmp.stats.matched} 个，不一致 ${cmp.stats.differing} 组${cmp.ok ? '' : '（见 import-report.md）'}` : `  网表比对：未做（${rp.netlist.comparisonSkipped}）`);
  for (const w of rp.warnings.slice(0, 10)) lines.push(`  警告：${w}`);
  lines.push(`  写出：${displayPath(files.design)}、${displayPath(files.geometry)}、${displayPath(files.reportJson)}、${displayPath(files.reportMd)}`);
  io.stdout(lines.join('\n'));
  for (const e of r.errors) io.stderr(`错误 ${e.code}：${e.message}`);
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'import',
  order: 83,
  summary: '读嘉立创 EDA 专业版工程（.epro2）→ design.json + geometry.json + 导入报告（离线，不启动客户端）',
  usage: ['node bin/wish.js import <工程.epro2> [--board <板名>] --out <目录> [--netlist sch|pcb] [--label-alias slash|none] [--power-alias flag|none] [--allow-netlist-diff] [--json]'],
  options: [
    '--out 目录             写 design.json、geometry.json、import-report.json、import-report.md',
    '--board 板名           多板工程必填，只导入该板的原理图和 PCB',
    '--netlist sch|pcb      design.json 的网络取自原理图（默认）还是 PCB 的 PAD_NET',
    '--label-alias none     关掉标签别名（默认 slash：名字含 "/" 的标签 T2/P1.0 和只写一段的标签 P1.0 当同一个网络，对照作者工程的推断）',
    '--power-alias none     关掉电源符号别名（默认 flag：Power-5V 符号上改名成通用的 VCC/VDD，这个 VCC 就是 +5V，对照作者工程的推断）',
    '--allow-netlist-diff   原理图与 PCB 网表不一致时也算成功（默认：报错、退出码 1，但文件照样写出供检查）'
  ],
  examples: ['node bin/wish.js import test/fixtures/import/mini.epro2 --out work/import'],
  notes: [
    '只读：工程文件在内存里解压，不写临时文件，不修改原文件。读器件、封装焊盘、网表、PCB 位置/正反面/走线/过孔/板框/铺铜/禁布区/泪滴。',
    '背面器件、圆角板框要客户端配合才能原样重建（官方 build.js 只放顶层、矩形板），见 docs/import.md。'
  ],
  exit: '0 导入成功且网表一致；1 原理图与 PCB 网表不一致（文件已写出）；2 输入错误（文件不存在、不是 .epro2）',
  run: importCmd
};
