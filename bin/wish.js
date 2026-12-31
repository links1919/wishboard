#!/usr/bin/env node
// WishBoard 命令行入口：node bin/wish.js <子命令> ...
// 子命令由 src/cli/commands/ 下的模块自动注册：init、status、next、check、level、schema、blocks、calc、verify、case、
// lint-pcb、trace-width。node bin/wish.js help 列出全部用法。只用 Node 内置模块。
// 先看版本再加载别的，旧版 Node 会在加载时报看不懂的错。
if (parseInt(process.versions.node, 10) < 20) {
  console.error('WishBoard 要 Node.js 20 或更新，这台电脑上是 ' + process.versions.node + '。到 https://nodejs.org/zh-cn/download 下载长期支持版（LTS），装好再打开。');
  process.exitCode = 1;
} else {
  const { main } = await import('../src/cli/main.js');
  process.exitCode = await main(process.argv.slice(2));
}
