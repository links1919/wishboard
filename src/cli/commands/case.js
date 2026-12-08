// wish case：可运行的测试用例。list 列出用例；run <id> --replay 用 golden 文件回放，与 expected.json 比较。
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';
import { checkLevel } from '../../pipeline/steps.js';
import { listCases, replayCase, formatReplay } from '../../cases/replay.js';

async function caseCmd(argv, io) {
  const a = parseArgs(argv, { values: ['level'], flags: ['replay', 'keep', 'json'], positional: 2 });
  const [sub, id] = a._;
  if (sub === 'list' || !sub) {
    const all = listCases();
    if (a.json) { io.stdout(JSON.stringify(all.map(({ id: cid, title }) => ({ id: cid, title })), null, 2)); return 0; }
    io.stdout([`用例 ${all.length} 个：`, ...all.map((c) => `- ${c.id}${c.title ? `　${c.title}` : ''}`), '回放：node bin/wish.js case run <id> --replay'].join('\n'));
    return 0;
  }
  if (sub !== 'run') throw new InputError(`case 的子命令只有 list 和 run，收到 ${sub}`);
  if (!id) throw new InputError('用法：wish case run <用例 id 或编号> --replay [--level L1|L2|L3] [--keep]');
  if (!a.replay) throw new InputError('目前只支持回放：加 --replay（用 golden 文件代替模型的产出）');
  if (a.level) checkLevel(a.level);
  const r = await replayCase(id, { level: a.level, keep: !!a.keep });
  io.stdout(a.json ? JSON.stringify(r, null, 2) : formatReplay(r));
  return r.ok ? 0 : 1;
}

export const command = {
  name: 'case',
  order: 10,
  summary: '可运行的测试用例：list 列出，run <id> --replay 用 golden 文件回放并与 expected.json 比较',
  usage: ['node bin/wish.js case list | run <id> --replay [--level L1|L2|L3] [--keep] [--json]   # 用例回放，与 expected.json 比较'],
  options: [
    'list                列出全部用例（默认）',
    'run <id 或编号>     回放一个用例，例如 01 或 01-555-breathing-typec',
    '--replay            用 golden 文件代替模型的产出（目前只支持回放）',
    '--level L1|L2|L3    按指定档位回放；--keep 保留临时工作目录；--json 输出 JSON'
  ],
  examples: ['node bin/wish.js case run 01 --replay'],
  notes: ['用例目录默认是仓库的 cases/，环境变量 WISH_CASES_DIR 可以换成别的目录。'],
  exit: '0 与 expected.json 一致；1 不一致；2 输入错误',
  run: caseCmd
};
