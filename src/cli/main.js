// wish 命令行：子命令分发。子命令放在 src/cli/commands/ 下，每个模块导出
//   command = { name, order, usage: string[], run(argv, io) → 退出码 }，或多个命令的数组 commands。
// 启动时按文件发现子命令，新增命令只需要加一个文件。每个子命令都支持 --help / -h（格式见 help.js）。
// 退出码约定：0 通过或正常；1 验收不通过（lint 违反 --fail-on 级别、check/verify 不通过）；2 输入错误。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InputError } from '../lint/load.js';
import { wantsHelp, commandHelp } from './help.js';

const COMMANDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'commands');

let cache = null;
export async function loadCommands() {
  if (cache) return cache;
  const files = fs.readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.js')).sort();
  const list = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(COMMANDS_DIR, f)).href);
    for (const c of [mod.command, ...(mod.commands || [])]) if (c && c.name) list.push(c);
  }
  list.sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.name.localeCompare(b.name));
  cache = list;
  return list;
}

function helpText(commands) {
  const lines = ['用法：'];
  for (const c of commands) for (const u of c.usage) lines.push(`  ${u}`);
  lines.push('', '每个子命令加 --help（或 -h）看参数说明和可以直接运行的例子，例如 node bin/wish.js check --help。');
  lines.push('退出码：0 通过或正常；1 验收不通过（lint 违反 --fail-on 级别、check / verify / case 不通过）；2 输入错误。');
  return lines.join('\n');
}

// 陪审团的 AI 只看自己那份临时拷贝：别的板目录不许碰，也不许开看板、领消息、建新板。
function fence(copy, cmd, args) {
  if (['ui', 'new', 'import', 'init'].includes(cmd)) throw new InputError('陪审团只看不改，不能用 ' + cmd);
  args.forEach((a, i) => {
    const [, value = args[i + 1] ?? ''] = /^--(?:place|board|dir|work|out)(?:=(.*))?$/.exec(a) || [null, copy];
    const rel = path.relative(copy, path.resolve(value));
    if (rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) throw new InputError('陪审团只能在自己的拷贝里看和试改：' + copy);
  });
}

export async function main(argv, io = { stdout: (s) => process.stdout.write(`${s}\n`), stderr: (s) => process.stderr.write(`${s}\n`) }) {
  const commands = await loadCommands();
  const HELP = helpText(commands);
  const [cmd, ...rest] = argv;
  const found = commands.find((c) => c.name === cmd);
  try {
    if (cmd === 'help' && rest.length) {
      const sub = commands.find((c) => c.name === rest[0]);
      if (!sub) throw new InputError(`未知子命令：${rest[0]}`);
      io.stdout(commandHelp(sub, rest.slice(1)));
      return 0;
    }
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { io.stdout(HELP); return cmd ? 0 : 2; }
    if (!found) throw new InputError(`未知子命令：${cmd}`);
    if (wantsHelp(rest)) { io.stdout(commandHelp(found, rest)); return 0; }
    if (process.env.WISHBOARD_JURY) fence(process.env.WISHBOARD_JURY, cmd, rest);
    return await found.run(rest, io);
  } catch (e) {
    if (e instanceof InputError) {
      io.stderr(`错误：${e.message}`);
      if (!found) io.stderr(HELP);
      return 2;
    }
    throw e;
  } finally {
    if (process.env.WISHBOARD_AI_BOARD && !(cmd === 'ui' && rest[0] === 'inbox')) {
      try {
        const { inbox } = await import('../ui/live.js');
        await inbox(io.stderr);
      } catch { /* 看板暂不可用，保留原命令的结果 */ }
    }
  }
}
