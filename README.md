# WishBoard · 许愿板

#嘉立创EDA AI生态热身赛

面向嘉立创 EDA 的许愿式硬件开发 Agent。目标是将自然语言需求转化为可编辑的硬件工程，并在需求变化时保留锁定约束、支持增量修订和可追溯验收。

## 当前状态

2026-12-06：项目初始化。以下功能均为计划，尚未实现或验证。

## 设计目标

- 结构化需求与约束确认。
- 可追溯的器件选型与 BOM 成本估算。
- 基于官方 EasyEDA CLI 与 eprj3 Skill 生成、检查和导出工程。
- 锁定约束、增量修订及变更报告。
- 可复现的测试用例与多模型运行记录。

## 验收规划

详见 [验收表](ACCEPTANCE.md)。安装、运行命令及模型测试记录将在实际开发和验证后补充。

## 参考资源

- [EasyEDA CLI Skill](https://github.com/easyeda/easyeda-cli-skill)
- [EasyEDA eprj3 Skill](https://github.com/easyeda/easyeda-eprj3-skill)
- [easyeda-agent](https://github.com/zhoushoujianwork/easyeda-agent)（设计思路参考；未复制其代码）

致谢：布局子 Skill（`skills/wishboard-layout/`）中的部分 PCB 布局知识改写自 easyeda-agent（MIT 许可，Copyright (c) 2026 zhoushoujianwork and contributors），感谢原作者；许可全文见 [NOTICE](NOTICE)，逐条来源见 [sources.md](skills/wishboard-layout/references/sources.md)。
