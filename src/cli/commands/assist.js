import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';
import { assist } from '../../assist.js';

export const command = {
  name: 'assist', order: 66,
  summary: '设置或查看这块板的辅助提示（默认关，不限制手动调用工具）',
  usage: ['node bin/wish.js assist on|off|status (--place <目录> | --dir <目录> | --work <目录>)'],
  options: ['--place 摆放目录；--dir 复查目录；--work 工作目录。三选一。'],
  examples: ['node bin/wish.js assist status --dir test/fixtures/555-baseline'],
  exit: '0 成功；2 输入错误',
  run([action, ...argv], io) {
    if (!['on', 'off', 'status'].includes(action)) throw new InputError('assist 需要 on、off 或 status');
    const a = parseArgs(argv, { values: ['place', 'dir', 'work'] });
    const dir = a.place || a.dir || a.work;
    if (Object.keys(a).length !== 1 || !dir) throw new InputError('--place、--dir、--work 必须三选一');
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`找不到板子目录：${dir}`);
    let enabled;
    try { enabled = assist(path.join(dir, 'ui'), action === 'status' ? undefined : action === 'on'); }
    catch (e) { throw new InputError(`无法读写辅助开关：${e.message}`); }
    io.stdout(`辅助模式：${enabled ? 'on' : 'off'}`);
    return 0;
  }
};
