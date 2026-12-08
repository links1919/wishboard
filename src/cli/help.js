// 子命令的 --help / -h：用法、参数、一个可以直接复制运行的例子、退出码。每份 ≤ 30 行（测试遍历全部子命令断言）。
// 命令对象可以提供：summary（一句话）、options（参数说明行）、examples（例子，在仓库根目录可直接运行）、
// exit（退出码说明）、notes（补充说明行），或者 help(argv) 自己生成（例如 calc <种类> --help）。

export const HELP_FLAGS = ['--help', '-h'];
export const HELP_MAX_LINES = 30;

export function wantsHelp(argv) {
  return argv.some((a) => HELP_FLAGS.includes(a));
}

export function withoutHelp(argv) {
  return argv.filter((a) => !HELP_FLAGS.includes(a));
}

/** 按统一格式拼出一份帮助。fields 与命令对象的字段同名。 */
export function formatHelp({ name, summary, usage = [], options = [], optionsTitle = '参数', examples = [], exit, notes = [] }) {
  const lines = [`wish ${name}${summary ? `：${summary}` : ''}`, '用法：', ...usage.map((u) => `  ${u}`)];
  if (options.length) lines.push(`${optionsTitle}：`, ...options.map((o) => `  ${o}`));
  if (examples.length) lines.push('例子（在仓库根目录直接运行）：', ...examples.map((e) => `  ${e}`));
  for (const n of notes) lines.push(n);
  if (exit) lines.push(`退出码：${exit}`);
  return lines.join('\n');
}

/** 子命令的帮助：命令自己有 help(argv) 就用它，否则按字段拼。 */
export function commandHelp(cmd, argv = []) {
  if (typeof cmd.help === 'function') return cmd.help(withoutHelp(argv));
  return formatHelp(cmd);
}
