import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';

export const command = {
  name: 'ui', order: 65, summary: '在本机网页上看板、圈选和告诉 AI',
  usage: ['wish ui [--no-open]', 'wish ui reply|ask (--work <工作目录> | --dir <复查目录> | --place <摆放目录>) --request rN --file <文件>', 'wish ui import <工程.epro2> [--name 名称] [--no-open]', 'wish ui start|wait|status|stop [--work <工作目录> | --dir <复查目录> | --place <摆放目录>] [--no-open | --timeout 秒]'],
  options: ['start 在后台启动；--no-open 只打印网址；--place 打开考场格式的摆放目录（器件.json、网络.json、板子.json、placement.json）', 'wait、status 默认查看我的所有板子，wait 按发送顺序领取一条，默认等 100 秒，最多 540 秒', 'wish ui inbox 查看本轮 AI 的新留言，不等待', 'status 查看未回复消息；stop 停止服务并保留记录'],
  examples: ['node bin/wish.js ui status --work work/demo'],
  exit: '0 正常（包括空等），2 输入或服务错误',
  async run([action, ...argv], io) {
    if (action === 'inbox') {
      parseArgs(argv, {});
      if (process.env.WISHBOARD_AI_BOARD) {
        const { inbox } = await import('../../ui/live.js');
        if (await inbox(io.stdout)) return 0;
      }
      io.stdout('暂时没有新消息');
      return 0;
    }
    if (!action || action.startsWith('--')) {
      if (action) argv.unshift(action);
      action = 'start';
    }
    if (!['import', 'start', 'wait', 'status', 'stop', 'reply', 'ask'].includes(action)) throw new InputError('请指定 import、start、wait、reply、ask、status 或 stop');
    const options = action === 'import' ? parseArgs(argv, { positional: 1, values: ['name'], flags: ['no-open'] }) : parseArgs(argv, { values: ['reply', 'ask'].includes(action) ? ['work', 'dir', 'place', 'request', 'file'] : action === 'wait' ? ['work', 'dir', 'place', 'timeout'] : ['work', 'dir', 'place'], flags: action === 'start' ? ['no-open'] : [] });
    const { runUi } = await import('../../ui/cli.js');
    try { return await runUi(action, options, io); } catch (e) { throw new InputError(e.message); }
  }
};
