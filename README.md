# WishBoard · 许愿板

#嘉立创EDA AI生态热身赛

面向嘉立创 EDA 的许愿式硬件开发 Agent。目标是将自然语言需求转化为可编辑的硬件工程，并在需求变化时保留锁定约束、支持增量修订和可追溯验收。

## 当前状态

- 主线是改好真实工程：导入嘉立创 `.epro2`，检查布局与布线，导出新工程并读回核对。
- 本机看板支持圈选提问、手工编辑、AI 逐题送回方案，由用户对比、采用或退回。
- 摆放和布线分阶段进行。布局检查给出结论和证据；没有功能块时可用确定分组检查朝向与整齐度。
- 辅助模式按板保存，默认关；不影响手动调用工具，也不改变检查标准。
- 一句话许愿的十步流水线以 555 呼吸灯作演示；只从原理图开始的正式入口和锁定后的增量修订仍在计划中。
- 入口见 [SKILL.md](SKILL.md)，历次实现和实测记录见 [CHANGELOG.md](CHANGELOG.md)。

## 快速开始

需要 Node.js 20 或更高版本，没有第三方依赖，不需要安装 `npm install`。以下命令都在仓库根目录运行，不需要打开嘉立创EDA。
`node bin/wish.js help` 列出全部子命令。给模型用的入口是 [SKILL.md](SKILL.md)。

**1. 运行测试**

```bash
npm test
```

预期输出的末尾（用时因机器而异）：

```
ℹ tests 395
ℹ pass 395
ℹ fail 0
```

找不到官方 easyeda-eprj3 Skill 时，需要官方脚本的 3 个用例会跳过并写明原因（`skipped 3`）：verify 的官方检查、7 个功能块的官方 intent.js、L1 模板的官方 intent.js。

**2. 流水线演示：init → next → check（用例 01）**

```bash
node bin/wish.js init --work tmp/demo --wish-file cases/01-555-breathing-typec/wish.txt
node bin/wish.js next --work tmp/demo          # 打印第 1 步 spec 的步骤卡（≤ 60 行）
cp cases/01-555-breathing-typec/golden/spec.json tmp/demo/   # 代替模型写出 spec.json
node bin/wish.js check --work tmp/demo
```

`check` 的预期输出（退出码 0）：

```
第 1 步 spec 的检查结果
! W1 [SPEC-C05] 位置：cost.target_cny
     问题：没有成本目标：选型时无法比较价格
     修改：工具已在 questions 里加入成本问题（Q-COST），第 2 步问用户
· I1 [SPEC-C03] 位置：mechanical
     问题：有面向用户的接口（usb、sw），但没有安装方式，也没有尺寸约束：……（已经在 questions 里问了）
说明：工具已在 questions 里加入 Q-COST
说明：spec.json 已由工具更新（见上面几条说明），不要删掉工具加的内容
结论：通过（1 个提醒）
下一步：第 2 步 confirm。运行 node bin/wish.js next --work tmp/demo
```

再运行 `next` 会列出要一次性问用户的 5 个问题；没有人可以回答时用 `check --work tmp/demo --assume-defaults`。
`status --work tmp/demo` 查看十个步骤的状态。说明见 [docs/pipeline.md](docs/pipeline.md)。

**3. 用例回放**

```bash
node bin/wish.js case run 01 --replay
node bin/wish.js case run 04 --replay
```

预期（两条都是退出码 0，表示结果与 `expected.json` 一致）：

- 用例 01：默认按 L1 档位回放，一路跑到离线 verify，详见下一节。
- 用例 04（“5 V 输入，输出 12 V 给灯带，不允许用升压芯片”）：`✗ 第 1 步 spec：不通过（错误 SPEC-C01……）`，
  并生成一道必须由用户回答的选择题 `Q-C01-V12_OUT`（允许升压 / 换输入电源 / 换负载 / 其他）。

两个用例的说明见 [cases/01-555-breathing-typec/README.md](cases/01-555-breathing-typec/README.md) 和 [cases/04-conflict-boost/README.md](cases/04-conflict-boost/README.md)。

**3a. 用例 01 的 L1 回放：一句话需求 → 整板 design.json（离线）**

```bash
node bin/wish.js case run 01 --replay --level L1
```

预期（退出码 0），节选：

```
  ✓ 第 1 步 spec：通过（提醒 SPEC-C05）　[放入 golden/spec.json]
  ✓ 第 2 步 confirm：通过　[--assume-defaults]
  ✓ 第 3 步 architecture：通过　[放入 golden/blocks.json]
  ✓ 第 4 步 compose：通过
  ✓ 第 6 步 expand：通过
  ✓ 第 7 步 route：通过
  ■ 停在第 8 步 build：需要客户端
离线 verify（第 8 步需要客户端，接着运行 wish verify 的离线部分）：总结论 不通过
  ✗ pipeline：1 个步骤还没有通过，第一个是第 8 步 build
  ✓ spec：2 项达标，0 项不达标，0 项无法核对
  ✓ layout：质量分（通过率）41/43（95.3 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 2 条、无法判断 0 条（不卡关，只计入通过率）
  - official：没有提供工程（--project），不运行官方检查
……
  ✓ 指标 呼吸周期：预期 3～6 s，实际 4.8995 s
  ✓ 指标 充电电流：预期 0.25～0.4 A，实际 0.3077 A
  ✓ 指标 LED 电流：预期 0.005～0.02 A，实际 0.0107 A
结论：与预期一致
```

verify 的总结论是“不通过”，这是离线回放的预期结果：唯一原因是回放不调用客户端，停在第 8 步 build。用真实客户端跑到“完成”的记录见 `runs/2026-12-12_gpt-6.3-astra_case01-L1/`。规格和布局两关都通过，官方检查没有工程可查，记为跳过。

**3b. 用例 01 的 L2 回放：模型写平面布局，离线布线器布块间走线**

```bash
node bin/wish.js case run 01 --replay --level L2
```

模型写的 `golden/floorplan.json`（55 × 40 mm，和 L1 模板的布局明显不同：充电、USB 挪到下半部，振荡和 LED 驱动挪到上排并左右对调）经过 floorplan 检查并展开，
第 7 步由 `wish route` 布 4 个块间网络（VBAT、VSYS、TMR_OUT、VBUS），然后和 L1 一样停在第 8 步 build。预期（退出码 0），节选：

```
  ✓ 第 5 步 floorplan：通过　[放入 golden/floorplan.json]
  ✓ 第 6 步 expand：通过
  ✓ 第 7 步 route：通过
  ■ 停在第 8 步 build：需要客户端
……
  ✓ layout：质量分（通过率）39/43（90.7 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 4 条、无法判断 0 条（不卡关，只计入通过率）
……
  ✓ 布局通过率下限：预期 ≥ 80 %，实际 39/43（90.7 %）
  ✓ 布局 must 级：预期 没有不通过、没有无法判断，实际 不通过 0；无法判断 0
  ✓ 待布线的块间网络：预期 （无），实际 （无）
结论：与预期一致
```

加 `--keep` 保留工作目录，可以看 `routes.json`（工具走线带 `"auto": true`）和 `reports/route.json`（每个网络的结果、耗时）。

**3c. 布线基准（`npm run bench:route`）**

以下为修正 SW1 前的历史数据，同一套 62 条 lint 规则、没有改阈值。总线长两边都不含地网络。详细改前/改后对比、逐条规则差异、参数校准与预览图见 [docs/route-bench.md](docs/route-bench.md)。

| 基准 | 布通 | 总线长 mil | 非地过孔（换层 + 扇出 + 缝合） | 总弯数（小台阶 / 锯齿 / 可简化） | 死头（清理前 → 后） | T 形接头（泪滴声明）清理前 → 后 | 超 `diagMax` / 90° | drc | lint（62 条 / 不含 016～018） | 布线耗时 |
|---|---|---|---:|---|---|---|---|---|---|---|
| B1 用例 01 L2（新平面布局） | 4/4 | 3327.9 | 0（0 + 0 + 5） | 56（1 / 0 / 4） | 3 → 0 | 6（6）→ 5（5） | 0 / 0 | 0 | 39/42（92.9 %） / 37/39（94.9 %） | 1.59 s |
| B2 L1 模板布局（03g） | 4/4 | 2122.7 | 0（0 + 0 + 5） | 50（0 / 0 / 0） | 1 → 0 | 7（7）→ 6（6） | 0 / 0 | 0 | 40/42（95.2 %） / 37/39（94.9 %） | 0.89 s |
| B3 基线从头重布 | 24/24 | 7275.3（基线 8985） | 0（0 + 22 + 5） | 27（0 / 0 / 0） | 0 → 0 | 3（3）→ 3（3） | 0 / 0 | 0 | 24/40（60.0 %） / 21/37（56.8 %） | 4.08 s |
| T1 基线整理摆放 + 从头重布 | 24/24 | 7885.6（基线 8985） | 0（0 + 22 + 5） | 41（0 / 0 / 0） | 0 → 0 | 4（4）→ 4（4） | 0 / 0 | 0 | 26/40（65.0 %） / 23/37（62.2 %） | 3.06 s（含 tidy 29.10 s） |

B3、T1 两边都保留 U1 散热焊盘里的 4 个导热过孔（不计入过孔数）。B3、T1 两边的 must 级都是同样的 3 条不通过、1 条无法判断，都与固定大件/板框相关（没有安装孔 WL-MECH-002/003、去耦电容离 IC 太远 WL-PWR-001、连接器朝向没有声明 WL-MECH-001）。L1、B2、B3、T1 均整板通过 WL-RTE-014～018 且非地过孔全部为 0。B1 的 WL-RTE-016 仍有 1 处小台阶 + 4 处可简化，全部跨块边界（`golden/floorplan.json` 不改；`wish check` 的 FP-A01 先试布再提示：`prot` 与 `sw` 的 VBAT 锚点差 10 mil，试布得到“小台阶 1→0，总弯 56→54，过孔不变”，应用后 WL-RTE-016 剩 4 处可简化；4 处的逐项诊断见 [docs/route-bench.md](docs/route-bench.md) 1.5.1 节）。

**历次版本用03g 全套规则重算（62 条规则统一口径）**

新规则加入后分母变大，直接看旧报告里的百分比容易误读；用同一把尺子（03g 全套 62 条规则）重算历次版本，可看出各阶段真实进步：

| 版本 | 来源 | lint 通过率（62 条） | must 失败 / 未知 | 总弯数（小台阶 / 锯齿 / 可简化） | T 形接头（泪滴） | 死头 | 非地过孔 | 总线长 mil（不含地） | drc-lite | WL-RTE-014 / 015 / 016 / 017 / 018 |
|---|---|---:|---:|---|---|---:|---:|---:|---:|---|
| 官方基线（原始） | `runs/2026-12-06_opus-5.5_555/` | 13/39（33.3 %） | 4 / 1 | 28（1 / 1 / 3） | 23（0） | 1 | 0（15 地孔） | 8985.0 | 0 | pass / pass / fail / fail / fail |
| 官方基线（B3 对比口径） | 补两面地铜与线宽声明 | 15/40（37.5 %） | 3 / 1 | 28（1 / 1 / 3） | 23（0） | 1 | 0（15 地孔） | 8985.0 | 0 | pass / pass / fail / fail / fail |
| 03b L1 模板 | git `4e4385c`（手写块间走线） | 33/41（80.5 %） | 0 / 0 | 43（2 / 0 / 5） | 12（0） | 0 | 2 | 2651.6（块间） | 0 | fail / fail / fail / fail / pass |
| 03f L1 模板（改前） | git `3b22752`（手写块间走线） | 38/42（90.5 %） | 0 / 0 | 63（4 / 3 / 8） | 10（0） | 0 | 0 | 2651.6（块间） | 0 | pass / pass / fail / fail / pass |
| **L1 模板（03g）** | `boards/555-breathing-typec/`（自动） | **40/42（95.2 %）** | **0 / 0** | **50（0 / 0 / 0）** | **6（6）** | **0** | **0** | **2122.7（块间）** | **0** | **pass / pass / pass / pass / pass** |
| **现在 B3（03g）** | 基线副本从头重布 | **24/40（60.0 %）** | 3 / 1 | **27（0 / 0 / 0）** | **3（3）** | **0** | **0** | **7275.3** | **0** | **pass / pass / pass / pass / pass** |
| **现在 T1（03g）** | 基线副本整理摆放 + 从头重布 | **26/40（65.0 %）** | 3 / 1 | **41（0 / 0 / 0）** | **4（4）** | **0** | **0** | **7885.6** | **0** | **pass / pass / pass / pass / pass** |

L1 整板模板与基线对比（同一套 62 条规则，没有改阈值）：

| | 基线（人工辅助） | L1 整板模板（03g 自动布线） |
|---|---|---|
| 板子 | 48.26 × 27.94 mm，没有安装孔 | 54 × 37 mm，4 个 M2.5 接地孔 |
| lint 通过率（不计不适用和人工） | 13/39（33.3 %） | **40/42（95.2 %，不含 WL-RTE-016～018 为 37/39）** |
| must 级不通过 / 无法判断 | 4 / 1 | **0 / 0** |
| drc-lite 错误 | 0 | 0 |
| 连通性 | GND 未连通（地铜在客户端铺，design.json 没有声明） | 全部连通（GND 按声明的铺铜计） |
| 官方 DRC | 0 错误、6 个 D010 警告、得分 82 | 0 错误、6 个 D010 警告、得分 82（任务 04 构建后实测，`runs/2026-12-12_gpt-6.3-astra_case01-L1/`） |
| 客户端 PCB DRC（铺铜后） | 0 违规 | **0 违规**；铺铜后 GND 飞线 0 |

模板的设计说明见 [boards/555-breathing-typec/README.md](boards/555-breathing-typec/README.md)，逐条对比见 [l1-vs-baseline.md](cases/01-555-breathing-typec/reports/l1-vs-baseline.md)。

**4. 对基线板运行校验汇总**

```bash
node bin/wish.js verify   --spec cases/01-555-breathing-typec/golden/spec.json   --design runs/2026-12-06_opus-5.5_555/design/design.json   --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json   --project runs/2026-12-06_opus-5.5_555/project   --out tmp/verify-baseline
```

预期（退出码 1）：规格达标通过（周期 4.9 s、充电电流 0.3077 A）；布局质量不通过（must 级不通过 4 条、无法判断 1 条）；
官方检查通过：ERC、netcheck、DRC、intent 通过，validate 的 2 条报错是空记录体的删除记录，列在“已识别的误报”里（证据见
`runs/2026-12-06_opus-5.5_555/review/verify-vs-run.md`）。官方脚本只在工程的临时副本上运行。报告写到 `tmp/verify-baseline/verify.md` 和 `verify.json`。
没有安装官方 Skill 时官方检查记为“跳过”。与基线 `RUN.md` 的对照见 [docs/verify.md](docs/verify.md)。

**5. 指标计算**

```bash
node bin/wish.js calc 555 --ra 47k --rb 330k --c 10uF      # 周期 4.9 s，占空比 53.3 %
node bin/wish.js calc 555 --period 4.9 --duty 53.3%        # 推荐 RA 47k、RB 330k、C 10uF
node bin/wish.js calc rprog --r 3.9k                       # TP4056 充电电流 307.7 mA
```

还有 `calc led`、`rc`、`ldo`、`battery`、`series`、`trace-width`，每条输出都附公式出处。说明见 [docs/metrics.md](docs/metrics.md)。

**6. 对基线板运行布局检查**

```bash
node bin/wish.js lint-pcb \
  --design runs/2026-12-06_opus-5.5_555/design/design.json \
  --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json
```

预期：逐条打印 64 条规则的结论（通过 / 不通过 / 无法判断 / 不适用 / 人工检查）、证据和修改建议，最后是汇总：

```
汇总：共 64 条；通过 14，不通过 22，无法判断 3，不适用 12，人工检查 13
通过率（不计不适用和人工检查）：14 / 39 = 35.9%
```

基线有 must 级别的不通过，所以退出码是 1（0 表示没有违反 `--fail-on` 级别的规则，2 表示输入错误）。
加 `--format md --out <文件>` 输出 Markdown 报告，加 `--format json` 输出 JSON。
完整报告见 [lint-pcb-report.md](runs/2026-12-06_opus-5.5_555/review/lint-pcb-report.md)，
与人工评审的对照见 [lint-vs-manual.md](runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md)。

**7. 计算一次线宽**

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

## 长期方向：布局结构知识（写成检查）

模型会变强，但板上的距离仍要量，作者的偏好仍要问，规则仍要用真实板子核对。把知识写成“怎样算摆好了”，而不是规定每个器件的坐标。例如，晶振中心到时钟脚的距离不超过 400 mil，负载电容的位置也按焊盘距离检查。

`place check` 和摆放看板不论是否启用分组都显示布局检查。没通过的 must 和 should 规则各列一行证据和建议，建议级只汇总编号，不影响摆放合法性。`arrange` 是给弱模型的辅助工具，默认关闭。06-2f 补充重跑中，保留主件和 LED1、改用工具摆小件后，Astra 和 MiniMax 的非地过孔分别多 3 个和 2 个，Sonnet 不变，Hy4 和 DeepSeek 分别少 2 个和 8 个。没人需要为了做检查而接受工具的摆法。

现有流水线保留 7 个功能块，不再新增模板。参考板用作检查的证据和标定数据。**计划**支持按作者或工程覆盖通用规则，作者偏好优先；目前还不能覆盖。详见 [长期方向](docs/vision.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [SKILL.md](SKILL.md) | 给模型的入口：铁律、步骤、档位、与官方 Skill 的关系 |
| [docs/pipeline.md](docs/pipeline.md) | 十个步骤、state.json、断点续跑、能力档位 |
| [docs/spec.md](docs/spec.md) | 规格格式、一致性规则、确认步骤，与官方 intake 的区别 |
| [docs/blocks-format.md](docs/blocks-format.md) | 功能块格式（在官方 recipe 基础上扩展）、架构检查、派生参数和器件目录、PCB 模板、`wish block check` |
| [docs/layout.md](docs/layout.md) | compose、floorplan、expand、route、L1 整板模板、`wish drc-lite` |
| [docs/route.md](docs/route.md) | 离线布线器 `wish route`：算法、参数默认值、失败报告、不支持的功能、思路来源 |
| [docs/route-bench.md](docs/route-bench.md) | 布线基准 B1～B3 的结果、逐条规则差异和预览图；B5（用户手工板对照）的方法；S1/S2 规模压力 |
| [docs/import.md](docs/import.md) | `wish import`：读嘉立创EDA专业版 `.epro2`，格式细节、坐标约定、网表比对、隐私约定、给 04c 用的接口 |
| [blocks/README.md](blocks/README.md) | 功能块清单 |
| [docs/vision.md](docs/vision.md) | 长期方向：布局结构知识、验证和作者偏好 |
| [docs/metrics.md](docs/metrics.md) | `wish calc` 的公式与出处 |
| [docs/verify.md](docs/verify.md) | `wish verify` 的关卡、基线对照，用例回放 |

## 验收规划

详见 [验收表](ACCEPTANCE.md)。已实现部分的运行命令见上面的“快速开始”；模型测试记录将在实际开发和验证后补充。

## 参考资源

- [EasyEDA CLI Skill](https://github.com/easyeda/easyeda-cli-skill)
- [EasyEDA eprj3 Skill](https://github.com/easyeda/easyeda-eprj3-skill)
- [easyeda-agent](https://github.com/zhoushoujianwork/easyeda-agent)（设计思路参考；未复制其代码）

致谢：布局子 Skill（`skills/wishboard-layout/`）中的部分 PCB 布局知识改写自 easyeda-agent（MIT 许可，Copyright (c) 2026 zhoushoujianwork and contributors），感谢原作者；许可全文见 [NOTICE](NOTICE)，逐条来源见 [sources.md](skills/wishboard-layout/references/sources.md)。

许可证：MIT，见 [LICENSE](LICENSE)。
