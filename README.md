# WishBoard · 许愿板

#嘉立创EDA AI生态热身赛

面向嘉立创 EDA 的许愿式硬件开发 Agent。目标是将自然语言需求转化为可编辑的硬件工程，并在需求变化时保留锁定约束、支持增量修订和可追溯验收。

## 当前状态

- 2026-12-06：项目初始化。
- 2026-12-07：实现了两个离线工具：`wish lint-pcb`（按 `skills/wishboard-layout/rules.json` 检查布局质量，54 条规则中 41 条自动检查）
  和 `wish trace-width`（IPC-2221 线宽计算并生成 `netClasses`、`nets`）。只在一块基线板上校准过，阈值没有经过实板校准。
- 2026-12-07（任务 03）：主线骨架。十步流水线和断点续跑（`wish init / next / check / status / level`）、规格格式与一致性规则、
  功能块格式与架构检查（`wish blocks`、`wish schema`）、指标计算（`wish calc`）、校验汇总（`wish verify`）、用例回放（`wish case`），
  以及主 Skill 入口 [SKILL.md](SKILL.md)。流水线第 1、2、3、9 步已实现；真正的功能块库和第 4～8、10 步尚未实现（任务 03b、04）。
- 2026-12-08（任务 03b）：
  - 功能块库：用例 1 的 7 个功能块，原理图、PCB 模板和几何缓存取自基线，`wish block check` 全部通过；
  - 新增命令：`wish compose`（工程合成）、`wish expand`（平面布局展开）、`wish drc-lite`（离线铜间距预检）；
  - L1 整板模板 `boards/555-breathing-typec/`：lint 32/34，基线 10/31。

  流水线第 1～7、9 步离线可用。需要嘉立创EDA客户端的第 8 步 build、第 10 步 export 和 L2 自动布线尚未实现（任务 04）。
- 2026-12-08（任务 03c）：离线布线器 `wish route`（网格 A*、45° 拐角、换层、拆线重布、GND 扇出、输出前逐段复核、布不通时给 2～4 个试过的选项）。
  L2 的第 7 步不再等客户端，用例 01 的 L2 回放跑到第 8 步 build，与 L1 一致；GND 缝合过孔在 L2、L3 下挪到布线之后。
  算法见 [docs/route.md](docs/route.md)，基准见 [docs/route-bench.md](docs/route-bench.md)。
- 2026-12-08（任务 03d）：布线风格（WL-RTE-014，作者经验 E9）：`wish lint-pcb` 新增斜线角度与长度规则（55 条规则中 42 条自动检查，默认 `diagMax = 50 mil`）；
  `wish route` 加入后处理正交化，把超限长斜线换成横平竖直与拐角 ≤ 50 mil 的 45° 短倒角，通道太窄时保留原斜线并记入报告例外；
  同步将 5 个功能块模板内的 7 段 > 50 mil 斜线改为横平竖直加短倒角，L1/B1/B2 整板 lint 33/35（94.3 %），B3 19/33（57.6 %）。
- 2026-12-08（任务 03e）：无源件整齐摆放（WL-PART-005～007，作者经验 E10）：`wish lint-pcb` 新增 3 条无源件对齐、等间距、紧凑度规则（共 58 条规则，其中 45 条自动检查，阈值均为“WishBoard 默认值，待校准”且可在 `meta.layout.passiveAlign` 中覆盖）；
  新增 `wish tidy` 自动整理工具（整板模式与 `--block-template` 模式，确定性、支持 180° 翻转与顺序排列及几何交叉预检、守去耦/支撑/禁布约束、受影响网络交给 `wish route` 重布、换层过孔不增且不满足接受条件自动回滚并说明原因）；
  全部 7 个功能块模板已按新规则整理并通过 `wish block check`（含官方 `intent.js` 0 错误、块内 0 新增换层过孔），L1/B1/B2 整板 lint 36/38（94.7 %，WL-PART-005～007 全通过），T1 演示对比见 [docs/route-bench.md](docs/route-bench.md)。
- 2026-12-09（任务 03f）：减少不必要换层与自解释布线（WL-RTE-015，作者经验 E11）：
  - `wish lint-pcb` 新增规则 `WL-RTE-015`（避免短跳线式换层，共 **59 条规则，46 条自动检查**，默认 `jumpMax = 300 mil` 为“WishBoard 默认值，待校准”，可在 `meta.layout.jumpMax` 覆盖）；同步将 `WL-MECH-004` 本体下方检查对齐为只禁不接本连接器的无关网络穿过（固定脚 40 mil 禁区仍对所有网络有效），与 `cost.connectorBody` 口径一致；
  - `wish route` 新增 `--explain <网络>` 与 `--sketch "x1,y1;..."`（输出逐段与各项罚分明细、走廊 A* 生成草图路线并检查真实几何合法性与并排对比）；
  - 新增布完再优化（多起点贪心 + 曼哈顿 MST 逐边重布 + 底层跳线投影耦合让路，仅在整板代价下降时采纳，最多 3 轮）、修正 `cost.connectorBody`、校准 `cost.via = 300 / viaHighCurrent = 1200`（敏感网过孔代价按 `sensitiveWeight` 打折），并重画 `astable-555-cmos` 模板 `OSC_THR` 为顶层 U3 两排焊盘之间直连；**L1 模板（37/39）、B2（37/39）、B3（21/37）与 T1（23/37）整板非地过孔全部降至 0**，B1 非地过孔 4 → 2，对比见 [docs/route-bench.md](docs/route-bench.md)。
- “设计目标”中的其余功能仍是计划，尚未实现。

## 快速开始

需要 Node.js 20 或更高版本，没有第三方依赖，不需要安装 `npm install`。以下命令都在仓库根目录运行，不需要打开嘉立创EDA。
`node bin/wish.js help` 列出全部子命令。给模型用的入口是 [SKILL.md](SKILL.md)。

**1. 运行测试**

```bash
npm test
```

预期输出的末尾（用时因机器而异）：

```
ℹ tests 384
ℹ pass 384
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
  ■ 停在第 8 步 build：待客户端（任务 04）
离线 verify（第 8 步需要客户端，接着运行 wish verify 的离线部分）：总结论 不通过
  ✗ pipeline：1 个步骤还没有通过，第一个是第 8 步 build
  ✓ spec：2 项达标，0 项不达标，0 项无法核对
  ✓ layout：质量分（通过率）36/38（94.7 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 2 条、无法判断 0 条（不卡关，只计入通过率）
  - official：没有提供工程（--project），不运行官方检查
……
  ✓ 指标 呼吸周期：预期 3～6 s，实际 4.8995 s
  ✓ 指标 充电电流：预期 0.25～0.4 A，实际 0.3077 A
  ✓ 指标 LED 电流：预期 0.005～0.02 A，实际 0.0107 A
结论：与预期一致
```

verify 的总结论是“不通过”，这是本阶段的预期结果：唯一原因是第 8 步 build 要等客户端（任务 04）。规格和布局两关都通过，官方检查没有工程可查，记为跳过。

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
  ■ 停在第 8 步 build：待客户端（任务 04）
……
  ✓ layout：质量分（通过率）36/38（94.7 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 2 条、无法判断 0 条（不卡关，只计入通过率）
……
  ✓ 布局通过率下限：预期 ≥ 80 %，实际 36/38（94.7 %）
  ✓ 布局 must 级：预期 没有不通过、没有无法判断，实际 不通过 0；无法判断 0
  ✓ 待布线的块间网络：预期 （无），实际 （无）
结论：与预期一致
```

加 `--keep` 保留工作目录，可以看 `routes.json`（工具走线带 `"auto": true`）和 `reports/route.json`（每个网络的结果、耗时）。

**3c. 布线基准（`npm run bench:route`）**

同一套 lint 规则、没有改阈值。总线长两边都不含地网络。详细结果、逐条规则差异、斜走加价的前后对比和预览图见 [docs/route-bench.md](docs/route-bench.md)。

| 基准 | 布通 | 总线长 mil | 过孔（换层 + 扇出 + 缝合） | 短跳线 | 超 `diagMax` 斜段 / 最长 | 90° 拐角 | drc-lite 错误 | lint（含 / 不含 WL-RTE-015） | 布线耗时 |
|---|---|---|---|---:|---|---|---|---|---|
| B1 用例 01 L2（新平面布局） | 4/4 | 3250.1（L1 模板的人工走线 2651.6，布局不同） | 2 + 0 + 5 | 2 | 0 / 49.5 mil | 0 | 0 | 36/39 / 36/38（人工 36/39 / 36/38） | 2.07 s |
| B2 L1 模板布局，去掉人工走线重布 | 4/4 | 2432.0（人工 2651.6） | 0 + 0 + 6 | 1 | 0 / 49.5 mil | 0 | 0 | 36/39 / 36/38（与人工逐条相同） | 1.25 s |
| B3 基线从头重布 | 24/24 | 6974.4（基线同一组网络 8985，全部 14912.7） | 2 + 22 + 5（基线 15） | 1 | 0 / 49.5 mil | 0（基线 31） | 0 | 19/37 / 19/36（基线 15/37 / 14/36） | 2.30 s |
| T1 基线整理摆放 + 从头重布 | 24/24 | 7492.5（基线同一组网络 8985） | 4 + 22 + 5（基线 15；VBAT 0 过孔） | 2 | 0 / 49.5 mil | 0（基线 31） | 0 | 21/37 / 21/36（WL-RTE-007 全通过） | 2.52 s（含 tidy 55.64 s） |

B3、T1 两边都保留 U1 散热焊盘里的 4 个导热过孔（不计入过孔数）。B3、T1 两边的 must 级都是同样的 3 条不通过、1 条无法判断，都与固定大件/板框相关（没有安装孔 WL-MECH-002/003、去耦电容离 IC 太远 WL-PWR-001、连接器朝向没有声明 WL-MECH-001）。B1、B2 与 L1 模板均整板通过 WL-RTE-014 与 WL-PART-005～007。

L1 整板模板与基线对比（同一套规则，没有改阈值）：

| | 基线（人工辅助） | L1 整板模板 |
|---|---|---|
| 板子 | 48.26 × 27.94 mm，没有安装孔 | 54 × 37 mm，4 个 M2.5 接地孔 |
| lint 通过率（不计不适用和人工） | 13/36（36.1 %） | **36/39（92.3 %，不含 WL-RTE-015 为 36/38）** |
| must 级不通过 / 无法判断 | 4 / 1 | **0 / 0** |
| drc-lite 错误 | 0 | 0 |
| 连通性 | GND 未连通（地铜在客户端铺，design.json 没有声明） | 全部连通（GND 按声明的铺铜计） |
| 官方 DRC | 0 错误、6 个 D010 警告、得分 82 | 待任务 04 构建后运行 |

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

预期：逐条打印 59 条规则的结论（通过 / 不通过 / 无法判断 / 不适用 / 人工检查）、证据和修改建议，最后是汇总：

```
汇总：共 59 条；通过 13，不通过 20，无法判断 3，不适用 10，人工检查 13
通过率（不计不适用和人工检查）：13 / 36 = 36.1%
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

## 长期方向：局部最优解库

现在的 WishBoard 用步骤卡带路、用功能块模板出图、用工具验收，这是为能力较弱的模型搭的脚手架。模型越强，需要的步骤指导越少；步骤写得越细，越可能限制强模型的发挥。我们认为不会过时的是两样东西：**经过验证的设计知识**，以及**自动把关的检查工具**。

所以长期方向是：把一块 PCB 看成若干“局部最优解”的组合，再由社区共同维护这些最优解。局部最优解包括整板的模块预布局，也包括电源、晶振、接口等模块内部的布局。

- 每个局部最优解是一个功能块，包含参数、多个变体（如紧凑版、散热版、不同朝向）、检查分数、验证等级和来源；
- 块可以从数据手册重新设计，也可以从开源工程中提取，还可以来自强模型在自由档位设计、且分数更高的版本。入库前必须通过自动检查和人工审核；
- 强模型产出更好的局部解，弱模型直接复用。库在使用中不断改进，不需要重新训练模型。

现状：用例 01 的 7 个功能块和 L1 整板模板已经完成，可以看作一个很小的局部最优解库。同一道题，L1 模板的 lint 通过率是 36/38（不含 WL-PART-005～007 为 33/35），官方工具做的基线是 12/35。提取、检索和择优的最小示例还在计划中；选型数据还在找数据来源。完整的库需要社区长期维护，本项目只验证这条路走得通。详见 [docs/vision.md](docs/vision.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [SKILL.md](SKILL.md) | 给模型的入口：铁律、步骤、档位、与官方 Skill 的关系 |
| [docs/pipeline.md](docs/pipeline.md) | 十个步骤、state.json、断点续跑、能力档位 |
| [docs/spec.md](docs/spec.md) | 规格格式、一致性规则、确认步骤，与官方 intake 的区别 |
| [docs/blocks-format.md](docs/blocks-format.md) | 功能块格式（在官方 recipe 基础上扩展）、架构检查、派生参数和器件目录、PCB 模板、`wish block check` |
| [docs/layout.md](docs/layout.md) | compose、floorplan、expand、route、L1 整板模板、`wish drc-lite` |
| [docs/route.md](docs/route.md) | 离线布线器 `wish route`：算法、参数默认值、失败报告、不支持的功能、思路来源 |
| [docs/route-bench.md](docs/route-bench.md) | 布线基准 B1～B3 的结果、逐条规则差异和预览图 |
| [blocks/README.md](blocks/README.md) | 功能块清单 |
| [docs/vision.md](docs/vision.md) | 长期方向：局部最优解库的设想、优缺点、困难和最小验证计划 |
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
