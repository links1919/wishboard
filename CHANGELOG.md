# WishBoard 更新记录

以下保留原 README 的逐项记录。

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

## 后续任务

- 04c：支持从原理图副本开始摆放，检查、试布和评分。
- 04d1：增加布线指标对比、热点清单、编号预览和按线段改线。
- 04d2：支持协商式布线、连接顺序规划、局部重布、减孔和补地过孔。
- 04e：支持多方案布线、看图复查与版本选择，修正地平面判定。
- 04e2：摆放检查增加飞线预览和现状清单，接入流水线。
- 04f：修复电源干线穿脚和局部重布回滚，调整比较顺序、机械规则与改线建议。
- 04g：把修改后的设计写回新的嘉立创工程并读回复核。
- 05-1：本机看板支持按问题圈选并向 AI 发送请求。
- 05-2：用户可以在看板上移动、旋转、布线、增删过孔及撤销重做。
- 05-1b：AI 可在导入的板上试移器件，按问题送回候选版本，由用户对比、采用或退回。
- 05-4：看板支持摆放协作和确认后进入布线。
- 05-5：支持采用后继续修改、撤回消息、保持看板在线，补查焊盘间距。
- 06-1：多板工程可选板导入，增加按网表分组与评估。
- 06-2：改进导入识别，将分组、代摆和分组显示接入摆放。
- 06-2b：摆小件时预留出线通道，支持指定面和重排失败保留原位。
- 06-2d：看板可重排候选副本，按开关提示 AI，优先满足晶振限距。
- 06-2e：摆放阶段共享布局检查，晶振负载电容优先靠芯片一侧。
- 06-2f：按作者标定调整阈值，统一器件间距，每轮守晶振净空，按功能块检查朝向。
