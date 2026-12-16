# 项目验收表（初版）

以下为拟验收项，不代表功能已完成。通过标准、运行命令和实测证据将在开发过程中补充。

| 验收项 | 计划验证内容 | 状态 |
| --- | --- | --- |
| 需求结构化 | 从自然语言提取指标及约束，识别冲突 | 部分实现：规格格式 `schemas/spec.schema.json`（量化指标、锁定约束、假设、问题、矛盾）；一致性规则 SPEC-C01～C06（`wish check`），矛盾自动写入并生成必须由用户回答的选择题；确认步骤支持一次性问完和 `--assume-defaults`。用例 04 回放在第 1 步查出“不许升压却要 12 V”的矛盾。**未实现**：由模型从自然语言写规格的效果评测（目前用 golden 文件回放） |
| 选型与成本 | BOM 可追溯，成本与预算比较 | 暂缓（作者决定先聚焦画板子） |
| 工程生成 | 生成可编辑的原理图与 PCB 工程 | 已实现（用例 1）：离线合成已实现，`wish compose` 从 blocks.json 生成 design.json、geometry.json、bom.json（位号稳定、确定性）；`wish expand` 按 floorplan 或 L1 板模板写入 PCB 坐标、块内走线、安装孔和 `meta.layout`；`wish drc-lite` 做离线铜间距预检。块间走线由离线布线器 `wish route` 完成（L2、L3，任务 03c）。第 8 步 build（任务 04）在嘉立创EDA专业版客户端里用官方 build.js 构建 `.eprj3` 工程，几何缓存逐焊盘比较（≤ 0.1 mil），按声明画泪滴（同网络铜皮）、两面 GND 铺铜并删除孤岛，回读通孔钻孔；用例 01 的 L1、L2 都构建成功（`runs/2026-12-12_gpt-6.3-astra_case01-L1/`、`runs/2026-12-12_gpt-6.3-astra_case01-L2/`） |
| 工程校验 | ERC、DRC、DFM 与关键指标报告 | verify 汇总已实现（`wish verify`）：从 design.json 的器件值反算指标（555 周期、TP4056 充电电流）、布局质量（lint-pcb）、官方 validate / erc / netcheck / drc / intent（在临时副本上运行），输出 `reports/verify.md` 和 `verify.json`，列出最需要先修的 5 项。对基线：ERC、netcheck、DRC 与 `RUN.md` 第 4 节一致；validate 的 2 条报错识别为官方误报（空记录体的删除记录，见 `runs/2026-12-06_opus-5.5_555/review/verify-vs-run.md`），官方检查一关通过。第 9 步 verify 加了“客户端检查”关卡（客户端 PCB DRC、原理图 DRC、铺铜连通）；validate 的删除记录误报在真实工程上复现并被识别（`runs/2026-12-12_gpt-6.3-astra_case01-L1/RUN.md` 第 8 节）。第 10 步 export 导出 Gerber、钻孔、BOM、坐标文件并自动核对板框、钻孔数（= 过孔 + 通孔焊盘）、BOM、坐标；全部通过且文件哈希与 verify 时一致才记 done。**未实现**：DFM 的制造报价核对；LED 电流、续航等指标的自动反算规则 |
| 导入真实工程 | 读入已有嘉立创工程，核对网表并导出新文件 | 已实现 `wish import`（多板可选板）与 `export-epro2` 读回核对；回写限器件和网表不变的双层板，正式 DRC 仍需客户端。[范围](docs/import.md) |
| 看板协作 | 用户圈选、AI 分题回复，保留用户的决定 | 已实现本机看板、版本对比、采用、退回、继续改和手工编辑。[操作](docs/ui.md) |
| 摆放阶段与布局检查 | 摆放提案、合法性和布局质量、确认后进入布线 | 已实现。布局检查给出证据，不代替合法性判断；未分块时按确定分组检查朝向与整齐度。面向用户的纯原理图正式入口待实现。 |
| 考场与多模型评测 | 同一块板比较不同模型的摆放结果 | 已有离线评测和同板对照，结果不外推到其他板。[历史结果](docs/vision.md) |
| 增量修订 | 保持已锁定约束并输出变更报告 | 待实现 |
| 用例 1 | 锂电池供电的 555 呼吸灯，Type-C 充电 | 部分实现：`cases/01-555-breathing-typec/`（wish.txt，golden 的 spec、blocks、floorplan，expected.json）。<br>`wish case run 01 --replay --level L1` 跑通第 1～7 步，停在第 8 步 build（需要客户端），离线 verify 的规格和布局两关通过：周期 4.90 s、充电 0.308 A、LED 0.0107 A，lint 41/43（95.3 %，整板 0 非地过孔）。<br>`--level L2` 由模型的 floorplan 展开，第 7 步 `wish route` 布通 4 个块间网络，同样停在第 8 步 build，lint 39/43（90.7 %）、must 级 0 失败 0 无法判断、没有“待布线”网络。<br>**用真实客户端跑到完成**（任务 04）：L1（`runs/2026-12-12_gpt-6.3-astra_case01-L1/`）54 × 37 mm、lint 41/43、客户端 PCB DRC 0、官方 DRC 0 错误、ERC 0、netcheck 一致、导出四项核对通过，总耗时 570 s；L2（`runs/2026-12-12_gpt-6.3-astra_case01-L2/`）55 × 40 mm、lint 39/43，其余同 L1，507 s |
| 用例 2 | 51 核心板真实工程（作者实物验证） | 原板已制板并正常工作；已走通导入、检查、看板修改、导出新工程、嘉立创 EDA 打开、重建铺铜和客户端 DRC 无报错。实物验证指作者原板，不代表改版已制板。[导入与回写](docs/import.md) |
| 用例 3 | 需求变更增量修订：51 板加一颗 LED，其余锁定，计划在 07-1 | 待实现 |
| 模型兼容 | 记录模型版本、测试命令和实测结果 | 部分实现：已有同板多模型对照，跨板泛化验证待实现。[已有对照](docs/vision.md) |
| 布局质量规则 | 按 `skills/wishboard-layout/rules.json` 检查布局质量（安装孔、连接器朝向、去耦、线宽分级、板边距离、走线风格、避免短跳线式换层、无源件对齐/等间距/紧凑、朝向、丝印等），输出逐条结论 | 规则 63 条，自动检查已实现 50 条（`wish lint-pcb`，另 13 条只能人工检查）。基线通过率 13/39；**L1 整板模板 41/43（95.3 %，不含 WL-RTE-016～018 为 38/40）**：must 级 0 条不通过、0 条无法判断，should 级仅 WL-PART-002、WL-PWR-003 不通过（WL-RTE-014～018 与 WL-PART-005～007 均通过，整板 0 非地过孔、0 死头），原因和计划见 `boards/555-breathing-typec/README.md`，逐条对比见 `cases/01-555-breathing-typec/reports/l1-vs-baseline.md`。与人工评审对照，35 条可比规则中 33 条一致（`runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md`）；阈值未经实板校准 |
| 线宽计算 | 按 IPC-2221 由持续电流算最小线宽，按 WishBoard 分级给出干线和地线宽度，并为设计生成 `netClasses` 和 `nets`，列出会触发官方 D002 的现有线段 | 已实现（`wish trace-width`），复现 `routing.md` §1.1 表格（误差 ≤ 0.01 mil）；对基线生成 POWER 类（20 mil）和 GND 12 mil，列出 17 段会触发 D002 的线段 |
| 流水线与断点续跑 | 十个步骤各有步骤卡（≤ 60 行）和验收检查，进度存在工作目录的 state.json，中断后从原处继续；上游文件被改动时自动从对应步骤重做；连续 3 次不通过时建议降档或交给用户；L1、L2、L3 三档 | 已实现（`wish init / next / check / status / level`）：第 1～7、9 步离线可运行，第 7 步 L1（板模板）已实现，L2、L3 由离线布线器 `wish route` 布线（L3 保留模型写的走线，只补其余网络）。第 8 步 build、第 10 步 export 已实现（任务 04，需要嘉立创EDA专业版 ≥ 4.1.126）；没有客户端时 `wish next`、`wish check` 明确停下并说明“离线部分已经完成，可以停在这里”，不算失败 |
| 功能块库 | 经过验证的功能块，带参数、端口、指标算法、原理图和 PCB 模板，可组合成整板 | 部分实现：用例 1 的 7 个块（USB-C 受电、TP4056 充电、DW01A 保护、拨动开关、CMOS 555、LED 呼吸驱动、安装孔），原理图与 PCB 取自基线并由 `wish tidy --block-template` 按 E10 整理对齐。`wish block check` 全部通过：原理图自检、lint 无 must 失败、drc-lite 0 错误、块内连通、官方 intent.js 0 错误。参数越界能被查出。任务 04 在客户端核实：J1、J2、SW1 的朝向（`pcb.edge.confirmed: true`）；内联安装孔构建为圆形焊盘、金属化、接地；连接器和开关的通孔钻孔已从构建出的工程回读写回几何缓存（`wish block holes`）。**待确认**：立创编号与单价（任务 06）；SW1 拨到哪一侧接通（没有手册） |
| 指标计算 | 常用电路公式正向和反向计算，E 系列取值，标明出处 | 已实现（`wish calc 555 / rprog / led / rc / ldo / battery / series / trace-width`）；基线 555 周期 4.90 s、TP4056 3.9 kΩ → 0.308 A 与 RUN.md 一致；555 与 TP4056 的数据手册章节号标为“待核实” |
| 离线布线与摆放整理 | 离线布线、无源件对齐和等间距整理、分组代摆小件、复查改线 | 已实现。辅助模式下推荐 `wish tidy`、`place arrange` 和布线附加功能（规划、自解释、草图对比、多方案）；关闭仍可手动调用。基准与限制见 [布线记录](docs/route-bench.md)。B4 的记录保留在 `runs/2026-12-12_gpt-6.3-astra_case01-L2/b4-autoroute/`，脚本已删除，因为客户端自动布线不再使用。 |
| 可复现用例 | 评委不用模型就能复现检查结果 | 已实现回放框架（`wish case run <id> --replay`，与 expected.json 逐项比较）；用例 01、04 |
