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
- 2026-12-11（任务 03g 复审）：布线之后清理块模板留下的死头、平面布局检查提示差一点没对齐的锚点（WL-RTE-018、FP-A01）：
  - 功能块模板里固定的锚点引线，在布线器改连别处焊盘后会只剩一头连着。第 7 步、B1/B2 基准和 L1 模板现在共用 `trimDeadEnds`：把块固定走线的悬空一端剪回到最近仍连着同网络铜的位置（整条悬空则整条删除），不改 `block.json`，剪掉的每一处记入 `meta.wishboard.routing.trimmed` 和 `reports/route.json`，清理后重查 drc-lite 连通性；再按清理后的实际 T 形接头去掉不再需要的泪滴声明；
  - 新增 should 规则 `WL-RTE-018`（走线不留死头，所有网络含 GND，通用 DFM 做法，作者经验 E13 的延伸），共 **62 条规则，49 条自动检查**；
  - `wish check`（第 5 步平面布局检查）新增 info 级提示 `FP-A01`（同网络锚点差一点没对齐）：**先试布，有效才提示**——有候选时在内存里 expand + wish route 试布，该网络确实有小台阶才继续；每个挪法在副本上重新试布，只有“小台阶减少、总弯不增加、非地过孔不增加、drc-lite 0、线长增加 ≤ 2 %、无新的平面布局错误”才列出，选项里写出试布的实际数字；B1 的 `golden/floorplan.json` 保持不变，L1 模板（`led` y = 40）锚点虽差 25 mil 但试布没有小台阶，不提示；第 5 步有候选时多出约 5 s（B1，试布 3 次）；
  - 结果：L1/B2 死头 1 → 0、T 形接头 7（7）→ 6（6）；B1 死头 3 → 0（连锁清理共 5 处）、T 形接头 6（6）→ 5（5）；B3、T1 本来就没有死头。非地过孔、drc-lite、WL-RTE-016/017 的结论都没有变差，详见 [docs/route-bench.md](docs/route-bench.md) 1.5 节。
- 2026-12-09（任务 03g）：布线美观——少弯拉直、焊盘内落点、焊盘到焊盘优先、T 形接头泪滴声明（WL-RTE-016 / 017，作者经验 E12 / E13）：
  - `wish lint-pcb` 新增两条 P7 should 规则：`WL-RTE-016`（走线不做多余的弯：小台阶、锯齿、连续 2～6 段真实几何可简化并给坐标建议）与 `WL-RTE-017`（焊盘到焊盘，走线中段 T 形接头须在 `meta.layout.teardrops` 中声明泪滴；当时共 61 条规则，48 条自动检查，全部阈值标“WishBoard 默认值，待校准”且可在 `meta.layout.routeBeauty` 覆盖）；
  - L1 模板 `boards/555-breathing-typec/routes.json` 清空（保留 0 条手写块间走线），L1 第 7 步改由 `wish route` 自动生成块间走线，彻底消除整理摆放后的过期手写拐点；
  - `wish route` 加入焊盘 `w/2` 内缩落点、`cost.tee = 120 / cost.teePower = 80` 与优化轮“串珠”候选拓扑、校准 `cost.turn = 20` + 后处理 `simplifyBends` 少弯拉直，并为剩余无法避免的 T 形接头自动写入 `meta.layout.teardrops`（格式见 `schemas/teardrops.schema.json`、`wish schema teardrops`；**泪滴由任务 04 在客户端生成**）；**L1/B2（40/42，95.2 %）、B1（39/42，92.9 %）、B3（24/40，60.0 %）与 T1（26/40，65.0 %）整板非地过孔全部为 0**（数字为加入 WL-RTE-018 后的 62 条规则口径），L1/B2/B3/T1 全部通过 WL-RTE-014～018，对比与历次版本重算表见下文及 [docs/route-bench.md](docs/route-bench.md)。
- 2026-12-11（任务 04）：客户端闭环。第 8 步 build、第 10 步 export 接上嘉立创EDA专业版客户端（`src/client/`，说明见 [docs/client.md](docs/client.md)）：
  - 第 8 步：离线预检 → 构建 → 逐焊盘比对几何 → 画泪滴（客户端没有泪滴接口，按 `meta.layout.teardrops` 画铜皮，画前离线复核间距）→ GND 铺铜并删除孤岛 →
    客户端 PCB DRC 和原理图 DRC → 整板和局部截图 → 回读钻孔数据；
  - `wish verify` 新增“客户端检查”关卡；第 10 步导出 Gerber、BOM、坐标文件，并核对板框、钻孔数、BOM 和坐标；
  - 用例 01 的 L1、L2 用真实客户端跑到“完成”，客户端 PCB DRC 都是 0，记录见
    [runs/2026-12-12_gpt-6.3-astra_case01-L1/](runs/2026-12-12_gpt-6.3-astra_case01-L1/RUN.md) 和 [runs/2026-12-12_gpt-6.3-astra_case01-L2/](runs/2026-12-12_gpt-6.3-astra_case01-L2/RUN.md)；
  - 新增命令 `wish readback`（客户端里的铜读回 design.json）和 `wish block holes`（回读的钻孔数据写回功能块几何缓存，J1、SW1 的通孔焊盘已写回）；
  - 新增 WL-MECH-008（共 63 条规则），SW1 外移后 L1、L2 分别为 41/43、39/43，L2 多一对 VSYS 过孔。两板客户端 PCB DRC 均为 0；
  - 客户端自动布线作备用方案实测（修正 SW1 前）（B4，lint 28/42，`wish route` 39/42），不接进流水线，见 [docs/route-bench.md](docs/route-bench.md) 第 9 节；
  - 没有客户端时第 8 步停下并提示，离线部分（第 1～7、9 步）照常可用。
- 2026-12-12（任务 04b）：
  - 新增 `wish import`：读嘉立创EDA专业版工程（`.epro2`，原理图 + PCB + 封装库）→ `design.json` + `geometry.json` + 导入报告；全程离线，不启动客户端，零第三方依赖；支持圆角板框、背面器件、多边形禁布区（EasyEDA 的 `COPPER` 区域按“只禁铺铜”导入，令牌 `POUR`），原理图与 PCB 网表不一致时逐条列出，用法、格式和限制见 [docs/import.md](docs/import.md)；
  - drc-lite、`wish route`、lint、预览都认圆角板框和多边形禁布区；WL-DFM-001 不比较一个只在顶面、一个只在底面的器件；WL-DFM-004 按导入前工程里的坐标判断网格；
  - 布线基准新增 B5（用户手工板对照：导入用户自己手工布线的工程，去掉走线后用 `wish route` 默认参数重布，和手工结果比；只在设了 `WISHBOARD_USER_REF` 时运行，数字和预览图写到仓库外）和规模压力 S1/S2（`npm run bench:scale`，基线 2 × 2、3 × 3 拼板，约 124、279 个器件，全部布通；布完后的阶段占耗时 95 % 以上，瓶颈和建议见 [docs/route-bench.md](docs/route-bench.md) 第 11 节）。
- 2026-12-12（任务 04b 审核后修改）：
  - 规则校准（作者实物验证的 51 核心板，分级原则“must = 功能缺陷”，见 `skills/wishboard-layout/rules.json` 的 `severities.must`）：WL-MECH-002 孔径按可接受范围判（M3 3.0–3.5 mm），孔数不足、孔径超范围为 should；WL-MECH-003 默认不带垫圈（作者经验 E14），M3 禁布半径 3.0 mm，禁布圆内非 GND 铜才是 must；WL-PWR-001 > 250 mil 才是 must，150 mil 保留为 should 目标；新增器件类 `header`（排针），只豁免 WL-OUT-003 的板边距离；
  - `wish import`：斜杠别名（`--label-alias`）和电源符号别名（`--power-alias`）默认开，可关；导入的工程按它自己的设计规则判（见 [docs/import.md](docs/import.md)）；
  - `wish route`：晶振和非屏蔽电感的下方（外框 + 20 mil，两层）别的网络的走线和过孔一律禁止（WL-SIG-006 的硬约束）；椭圆焊盘按真实形状算间距；性能优化（障碍物外接矩形缓存、网格哈希索引），输出逐字不变，S2 从 348 s 降到 20 s；`wish status` 改为只读（不再写 state.json）。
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
汇总：共 64 条；通过 13，不通过 23，无法判断 3，不适用 12，人工检查 13
通过率（不计不适用和人工检查）：13 / 39 = 33.3%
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

现状：用例 01 的 7 个功能块和 L1 整板模板已经完成，可以看作一个很小的局部最优解库。同一道题，在当前 64 条规则下 L1 模板的 lint 通过率是 41/43（95.3 %），官方工具做的基线是 13/39（33.3 %）。提取、检索和择优的最小示例还在计划中；选型数据还在找数据来源。完整的库需要社区长期维护，本项目只验证这条路走得通。详见 [docs/vision.md](docs/vision.md)。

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
