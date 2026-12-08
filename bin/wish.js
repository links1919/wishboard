#!/usr/bin/env node
// WishBoard 命令行入口：node bin/wish.js <子命令> ...
// 子命令由 src/cli/commands/ 下的模块自动注册：init、status、next、check、level、schema、blocks、calc、verify、case、
// lint-pcb、trace-width。node bin/wish.js help 列出全部用法。只用 Node 内置模块。
import { main } from '../src/cli/main.js';

process.exitCode = await main(process.argv.slice(2));
