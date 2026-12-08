// wish boards list | show <板 id>：整板模板（L1），见 boards/ 和 src/boards/index.js。
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, displayPath } from '../../lint/load.js';
import { listBoards, loadBoard } from '../../boards/index.js';
import { formatJson } from '../../util/json.js';

// ---------------------------------------------------------------- boards
function boardsCmd(argv, io) {
  const a = parseArgs(argv, { values: [], flags: ['json'], positional: 2 });
  const [sub, id] = a._;
  if (sub === 'list' || !sub) {
    const all = listBoards();
    if (a.json) { io.stdout(JSON.stringify(all.map(({ id: bid, title }) => ({ id: bid, title })), null, 2)); return 0; }
    io.stdout([`整板模板 ${all.length} 个（L1 用）：`, ...all.map((b) => `- ${b.id}　${b.title}`), '查看：node bin/wish.js boards show <板 id>'].join('\n'));
    return 0;
  }
  if (sub !== 'show') throw new InputError(`boards 的子命令只有 list 和 show，收到 ${sub}`);
  if (!id) throw new InputError('用法：wish boards show <板 id>');
  const b = loadBoard(id);
  if (a.json) { io.stdout(JSON.stringify({ id: b.id, blocks: b.blocks, floorplan: b.floorplan, routes: b.routes, intent: b.intent }, null, 2)); return 0; }
  const fp = b.floorplan;
  const L = [`${b.id}：${fp.board.width_mm} × ${fp.board.height_mm} mm，安装孔 ${fp.mounting ? `${fp.mounting.screw || ''} ${fp.mounting.type}` : '默认'}，${Object.keys(fp.blocks).length} 个功能块，块间走线 ${b.routes ? b.routes.tracks.length : 0} 条`];
  for (const [inst, at] of Object.entries(fp.blocks)) {
    const it = b.blocks.instances.find((x) => x.id === inst);
    L.push(`  ${inst}（${it ? it.block : '?'}）：x ${at.x}，y ${at.y}，rot ${at.rot || 0}`);
  }
  L.push('L1 的 blocks.json（整份抄进工作目录，只改 params）：');
  L.push(formatJson(b.blocks).trimEnd());
  L.push(`说明：${displayPath(path.join(b.dir, 'README.md'))}`);
  io.stdout(L.join('\n'));
  return 0;
}

export const command = {
  name: 'boards', order: 8,
  summary: '整板模板（L1）：list 列出，show 看布局和可以直接抄的 blocks.json',
  usage: ['node bin/wish.js boards list | show <板 id> [--json]          # L1 整板模板'],
  options: ['list                列出全部板模板（默认）', 'show <板 id>        板子尺寸、各块位置、L1 用的 blocks.json', '--json              输出 JSON'],
  examples: ['node bin/wish.js boards show 555-breathing-typec'],
  exit: '0；2 板模板不存在或参数错误',
  run: boardsCmd
};
