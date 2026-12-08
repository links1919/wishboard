#!/usr/bin/env node
// WishBoard 命令行入口：node bin/wish.js <子命令> ...
// 子命令：lint-pcb（布局质量检查）、trace-width（IPC-2221 线宽计算）。只用 Node 内置模块。
import { main } from '../src/cli/main.js';

process.exitCode = await main(process.argv.slice(2));
