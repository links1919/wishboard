# WishBoard · 许愿板

#嘉立创EDA AI生态热身赛

面向嘉立创 EDA 的许愿式硬件开发 Agent。目标是将自然语言需求转化为可编辑的硬件工程，并在需求变化时保留锁定约束、支持增量修订和可追溯验收。

## 当前状态

- 2026-12-06：项目初始化。
- 2026-12-07：实现了两个离线工具：`wish lint-pcb`（按 `skills/wishboard-layout/rules.json` 检查布局质量，54 条规则中 41 条自动检查）
  和 `wish trace-width`（IPC-2221 线宽计算并生成 `netClasses`、`nets`）。只在一块基线板上校准过，阈值没有经过实板校准。
- “设计目标”中的其余功能仍是计划，尚未实现。

## 快速开始

需要 Node.js 20 或更高版本，没有第三方依赖，不需要安装 `npm install`。以下命令都在仓库根目录运行，只读输入文件，不需要打开嘉立创EDA。

**1. 运行测试**

```bash
npm test
```

预期输出的末尾（用时因机器而异）：

```
ℹ tests 166
ℹ pass 166
ℹ fail 0
```

**2. 对基线板运行布局检查**

```bash
node bin/wish.js lint-pcb \
  --design runs/2026-12-06_opus-5.5_555/design/design.json \
  --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json
```

预期：逐条打印 54 条规则的结论（通过 / 不通过 / 无法判断 / 不适用 / 人工检查）、证据和修改建议，最后是汇总：

```
汇总：共 54 条；通过 10，不通过 18，无法判断 3，不适用 10，人工检查 13
通过率（不计不适用和人工检查）：10 / 31 = 32.3%
```

基线有 must 级别的不通过，所以退出码是 1（0 表示没有违反 `--fail-on` 级别的规则，2 表示输入错误）。
加 `--format md --out <文件>` 输出 Markdown 报告，加 `--format json` 输出 JSON。
完整报告见 [lint-pcb-report.md](runs/2026-12-06_opus-5.5_555/review/lint-pcb-report.md)，
与人工评审的对照见 [lint-vs-manual.md](runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md)。

**3. 计算一次线宽**

```bash
node bin/wish.js trace-width --current 0.31
```

预期输出（退出码 0）：

```
IPC-2221 线宽计算（外层，1 oz，ΔT = 10 °C）
  持续电流 0.31 A → 最小线宽 2.35 mil（0.060 mm）
WishBoard 推荐值（WL-RTE-002 分级，策略值，未经实板校准）：
  电源干线 ≥ max(20 mil, 2.35 mil) → 20 mil（0.508 mm）
  地走线   ≥ max(12 mil, 2.35 mil) → 12 mil（主要靠铺铜时的下限；承载同一回路时与干线同宽）
  信号线   10 mil（仅供对照，不用于电源）
```

用 `--design <design.json> --out <新文件>` 可以按电流为整个设计生成 `netClasses` 和 `nets`，写到新文件，不修改输入；
默认不覆盖已有的线宽声明，加 `--force` 才覆盖。`node bin/wish.js help` 列出全部参数。

## 设计目标

- 结构化需求与约束确认。
- 可追溯的器件选型与 BOM 成本估算。
- 基于官方 EasyEDA CLI 与 eprj3 Skill 生成、检查和导出工程。
- 锁定约束、增量修订及变更报告。
- 可复现的测试用例与多模型运行记录。

## 验收规划

详见 [验收表](ACCEPTANCE.md)。已实现部分的运行命令见上面的“快速开始”；模型测试记录将在实际开发和验证后补充。

## 参考资源

- [EasyEDA CLI Skill](https://github.com/easyeda/easyeda-cli-skill)
- [EasyEDA eprj3 Skill](https://github.com/easyeda/easyeda-eprj3-skill)
- [easyeda-agent](https://github.com/zhoushoujianwork/easyeda-agent)（设计思路参考；未复制其代码）

致谢：布局子 Skill（`skills/wishboard-layout/`）中的部分 PCB 布局知识改写自 easyeda-agent（MIT 许可，Copyright (c) 2026 zhoushoujianwork and contributors），感谢原作者；许可全文见 [NOTICE](NOTICE)，逐条来源见 [sources.md](skills/wishboard-layout/references/sources.md)。
