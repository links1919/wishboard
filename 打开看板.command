#!/bin/sh
# macOS 双击打开；双击被拦，或在 Linux 上，在终端运行：sh 打开看板.command
cd "$(dirname "$0")" || exit 1
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
page=https://nodejs.org/zh-cn/download
if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(parseInt(process.versions.node)<20?1:0)'; then
  echo "还差 Node.js 20 或更新的版本。到 $page 下载长期支持版（LTS），装好再打开看板。"
  open "$page" 2>/dev/null || xdg-open "$page" 2>/dev/null
  exit 1
fi
node bin/wish.js ui
