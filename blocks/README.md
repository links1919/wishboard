# 功能块库

真正的功能块由**任务 03b** 编写，放在 `blocks/<块 id>/block.json`。格式见 [docs/blocks-format.md](../docs/blocks-format.md) 和 [schemas/block.schema.json](../schemas/block.schema.json)。

本任务（03）只实现了格式定义、加载和架构检查。测试用的最小块放在 `test/fixtures/blocks/`，不能用于真实设计。

查看可用的块：

```bash
node bin/wish.js blocks list
node bin/wish.js blocks show <块 id>
```

`WISH_BLOCKS_PATH` 环境变量可以再指定其他块目录（多个目录用系统路径分隔符隔开，Windows 是 `;`，其他系统是 `:`），会排在本目录之前。
