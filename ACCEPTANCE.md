# 项目验收表（初版）

以下为拟验收项，不代表功能已完成。通过标准、运行命令和实测证据将在开发过程中补充。

| 验收项 | 计划验证内容 | 状态 |
| --- | --- | --- |
| 需求结构化 | 从自然语言提取指标及约束，识别冲突 | 部分实现：规格格式 `schemas/spec.schema.json`（量化指标、锁定约束、假设、问题、矛盾）；一致性规则 SPEC-C01～C06（`wish check`），矛盾自动写入并生成必须由用户回答的选择题；确认步骤支持一次性问完和 `--assume-defaults`。用例 04 回放在第 1 步查出“不许升压却要 12 V”的矛盾。**未实现**：由模型从自然语言写规格的效果评测（目前用 golden 文件回放） |
| 选型与成本 | BOM 可追溯，成本与预算比较 | 待实现 |
| 工程生成 | 生成可编辑的原理图与 PCB 工程 | 部分实现：离线合成已实现，`wish compose` 从 blocks.json 生成 design.json、geometry.json、bom.json（位号稳定、确定性）；`wish expand` 按 floorplan 或 L1 板模板写入 PCB 坐标、块内走线、安装孔和 `meta.layout`；`wish drc-lite` 做离线铜间距预检。块间走线由离线布线器 `wish route` 完成（L2、L3，任务 03c）。**未实现**：客户端构建 `.eprj3` 工程（第 8 步 build）、铺铜，待任务 04 |
| 工程校验 | ERC、DRC、DFM 与关键指标报告 | verify 汇总已实现（`wish verify`）：从 design.json 的器件值反算指标（555 周期、TP4056 充电电流）、布局质量（lint-pcb）、官方 validate / erc / netcheck / drc / intent（在临时副本上运行），输出 `reports/verify.md` 和 `verify.json`，列出最需要先修的 5 项。对基线：ERC、netcheck、DRC 与 `RUN.md` 第 4 节一致；validate 的 2 条报错识别为官方误报（空记录体的删除记录，见 `runs/2026-12-06_opus-5.5_555/review/verify-vs-run.md`），官方检查一关通过。verify 通过只记“已校验”，done 要等第 10 步 export（任务 04）。**未实现**：DFM 的制造报价核对；LED 电流、续航等指标的自动反算规则 |
| 增量修订 | 保持已锁定约束并输出变更报告 | 待实现 |
| 用例 1 | 锂电池供电的 555 呼吸灯，Type-C 充电 | 部分实现：`cases/01-555-breathing-typec/`（wish.txt，golden 的 spec、blocks、floorplan，expected.json）。<br>`wish case run 01 --replay --level L1` 跑通第 1～7 步，停在第 8 步 build（待客户端），离线 verify 的规格和布局两关通过：周期 4.90 s、充电 0.308 A、LED 0.0107 A，lint 37/39（94.9 %，不含 WL-RTE-015 为 36/38，整板 0 非地过孔）。<br>`--level L2` 由模型的 floorplan 展开，第 7 步 `wish route` 布通 4 个块间网络，同样停在第 8 步 build，lint 36/39（不含 WL-RTE-015 为 36/38）、must 级 0 失败 0 无法判断、没有“待布线”网络。<br>**未实现**：客户端构建和官方 DRC（任务 04） |
| 用例 2 | ESP32-C3 温湿度采集板 | 待实现 |
| 用例 3 | 在用例 1 基础上增加低电量提示，板框不变 | 待实现 |
| 模型兼容 | 记录模型版本、测试命令和实测结果 | 待实现 |
| 布局质量规则 | 按 `skills/wishboard-layout/rules.json` 检查布局质量（安装孔、连接器朝向、去耦、线宽分级、板边距离、走线风格、避免短跳线式换层、无源件对齐/等间距/紧凑、朝向、丝印等），输出逐条结论 | 规则 59 条，自动检查已实现 46 条（`wish lint-pcb`，另 13 条只能人工检查）。基线通过率 13/36；**L1 整板模板 37/39（94.9 %，不含 WL-RTE-015 为 36/38，不含 WL-PART-005～007 为 34/36）**：must 级 0 条不通过、0 条无法判断，should 级仅 WL-PART-002、WL-PWR-003 不通过（WL-RTE-014、WL-RTE-015 与 WL-PART-005～007 均通过，整板 0 非地过孔），原因和计划见 `boards/555-breathing-typec/README.md`，逐条对比见 `cases/01-555-breathing-typec/reports/l1-vs-baseline.md`。与人工评审对照，35 条可比规则中 33 条一致（`runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md`）；阈值未经实板校准 |
| 线宽计算 | 按 IPC-2221 由持续电流算最小线宽，按 WishBoard 分级给出干线和地线宽度，并为设计生成 `netClasses` 和 `nets`，列出会触发官方 D002 的现有线段 | 已实现（`wish trace-width`），复现 `routing.md` §1.1 表格（误差 ≤ 0.01 mil）；对基线生成 POWER 类（20 mil）和 GND 12 mil，列出 17 段会触发 D002 的线段 |
| 流水线与断点续跑 | 十个步骤各有步骤卡（≤ 60 行）和验收检查，进度存在工作目录的 state.json，中断后从原处继续；上游文件被改动时自动从对应步骤重做；连续 3 次不通过时建议降档或交给用户；L1、L2、L3 三档 | 已实现（`wish init / next / check / status / level`）：第 1～7、9 步离线可运行，第 7 步 L1（板模板）已实现，L2、L3 由离线布线器 `wish route` 布线（L3 保留模型写的走线，只补其余网络）。**未实现**：第 8 步 build、第 10 步 export（任务 04），`wish next` 遇到时明确停下 |
| 功能块库 | 经过验证的功能块，带参数、端口、指标算法、原理图和 PCB 模板，可组合成整板 | 部分实现：用例 1 的 7 个块（USB-C 受电、TP4056 充电、DW01A 保护、拨动开关、CMOS 555、LED 呼吸驱动、安装孔），原理图与 PCB 取自基线并由 `wish tidy --block-template` 按 E10 整理对齐。`wish block check` 全部通过：原理图自检、lint 无 must 失败、drc-lite 0 错误、块内连通、官方 intent.js 0 错误。参数越界能被查出。**待确认**：J1、J2、SW1 的朝向，立创编号与单价（任务 06）。**待任务 04 验证**：内联安装孔的构建 |
| 指标计算 | 常用电路公式正向和反向计算，E 系列取值，标明出处 | 已实现（`wish calc 555 / rprog / led / rc / ldo / battery / series / trace-width`）；基线 555 周期 4.90 s、TP4056 3.9 kΩ → 0.308 A 与 RUN.md 一致；555 与 TP4056 的数据手册章节号标为“待核实” |
| 离线布线与摆放整理 | 不用客户端，按规则自动整理无源件摆放（`wish tidy`）并自动布线（`wish route`）：成排对齐、等间距、统一朝向极性、避免交叉与新增换层过孔、布完再优化减孔（含耦合让路）、`--explain`/`--sketch` 自解释、长线横平竖直、拐角 ≤ 50 mil 的 45° 短倒角、逐段复核、确定性 | 已实现（`wish route`、`wish tidy`，任务 03c～03f）。基准（`npm run bench:route`，同一套规则没改阈值）：B1 4/4 布通、整板非地过孔 2（优化前 4）、lint 36/39（不含 015 为 36/38）；B2 4/4 布通、整板非地过孔 0（优化前 4）、线长 2016.3 mil（短于人工 24 %）、lint 37/39（不含 015 为 36/38）；B3 基线从头重布 24/24 布通、整板非地过孔 0（优化前 8）、drc-lite 0、90° 拐角 0（基线 31）、lint 21/37（不含 015 为 20/36）；T1 基线先 `wish tidy` 再从头重布 24/24 布通、整板非地过孔 0（优化前 8，VBAT 沿 Q1 上方 0 过孔、DW_OD 0 过孔）、drc-lite 0、lint 23/37（不含 015 为 22/36，WL-MECH-004、WL-RTE-007 与 WL-RTE-015 全通过）。详见 `docs/route.md`、`docs/route-bench.md` |
| 可复现用例 | 评委不用模型就能复现检查结果 | 已实现回放框架（`wish case run <id> --replay`，与 expected.json 逐项比较）；用例 01、04 |
