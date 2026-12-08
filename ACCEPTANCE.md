# 项目验收表（初版）

以下为拟验收项，不代表功能已完成。通过标准、运行命令和实测证据将在开发过程中补充。

| 验收项 | 计划验证内容 | 状态 |
| --- | --- | --- |
| 需求结构化 | 从自然语言提取指标及约束，识别冲突 | 部分实现：规格格式 `schemas/spec.schema.json`（量化指标、锁定约束、假设、问题、矛盾）；一致性规则 SPEC-C01～C06（`wish check`），矛盾自动写入并生成必须由用户回答的选择题；确认步骤支持一次性问完和 `--assume-defaults`。用例 04 回放在第 1 步查出“不许升压却要 12 V”的矛盾。**未实现**：由模型从自然语言写规格的效果评测（目前用 golden 文件回放） |
| 选型与成本 | BOM 可追溯，成本与预算比较 | 待实现 |
| 工程生成 | 生成可编辑的原理图与 PCB 工程 | 待实现 |
| 工程校验 | ERC、DRC、DFM 与关键指标报告 | verify 汇总已实现（`wish verify`）：从 design.json 的器件值反算指标（555 周期、TP4056 充电电流）、布局质量（lint-pcb）、官方 validate / erc / netcheck / drc / intent（在临时副本上运行），输出 `reports/verify.md` 和 `verify.json`，列出最需要先修的 5 项。对基线：ERC、netcheck、DRC 与 `RUN.md` 第 4 节一致；validate 的 2 条报错识别为官方误报（空记录体的删除记录，见 `runs/2026-12-06_opus-5.5_555/review/verify-vs-run.md`），官方检查一关通过。verify 通过只记“已校验”，done 要等第 10 步 export（任务 04）。**未实现**：DFM 的制造报价核对；LED 电流、续航等指标的自动反算规则 |
| 增量修订 | 保持已锁定约束并输出变更报告 | 待实现 |
| 用例 1 | 锂电池供电的 555 呼吸灯，Type-C 充电 | 部分实现：`cases/01-555-breathing-typec/`（wish.txt、golden/spec.json、expected.json），`wish case run 01 --replay` 通过第 1、2 步，停在第 3 步（功能块库由任务 03b 编写）；可对基线设计运行 verify |
| 用例 2 | ESP32-C3 温湿度采集板 | 待实现 |
| 用例 3 | 在用例 1 基础上增加低电量提示，板框不变 | 待实现 |
| 模型兼容 | 记录模型版本、测试命令和实测结果 | 待实现 |
| 布局质量规则 | 按 `skills/wishboard-layout/rules.json` 检查布局质量（安装孔、连接器朝向、去耦、线宽分级、板边距离、朝向、丝印等），输出逐条结论 | 规则 54 条，自动检查已实现 41 条（`wish lint-pcb`，另 13 条只能人工检查），基线通过率 10/31；与人工评审对照，35 条可比规则中 33 条一致（`runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md`）；阈值未经实板校准 |
| 线宽计算 | 按 IPC-2221 由持续电流算最小线宽，按 WishBoard 分级给出干线和地线宽度，并为设计生成 `netClasses` 和 `nets`，列出会触发官方 D002 的现有线段 | 已实现（`wish trace-width`），复现 `routing.md` §1.1 表格（误差 ≤ 0.01 mil）；对基线生成 POWER 类（20 mil）和 GND 12 mil，列出 17 段会触发 D002 的线段 |
| 流水线与断点续跑 | 十个步骤各有步骤卡（≤ 60 行）和验收检查，进度存在工作目录的 state.json，中断后从原处继续；上游文件被改动时自动从对应步骤重做；连续 3 次不通过时建议降档或交给用户；L1、L2、L3 三档 | 已实现骨架（`wish init / next / check / status / level`），第 1、2、3、9 步可运行；第 3 步的功能块库、第 4～8 步和第 10 步**未实现**（任务 03b、04），`wish next` 遇到时明确停下 |
| 指标计算 | 常用电路公式正向和反向计算，E 系列取值，标明出处 | 已实现（`wish calc 555 / rprog / led / rc / ldo / battery / series / trace-width`）；基线 555 周期 4.90 s、TP4056 3.9 kΩ → 0.308 A 与 RUN.md 一致；555 与 TP4056 的数据手册章节号标为“待核实” |
| 可复现用例 | 评委不用模型就能复现检查结果 | 已实现回放框架（`wish case run <id> --replay`，与 expected.json 逐项比较）；用例 01、04 |
