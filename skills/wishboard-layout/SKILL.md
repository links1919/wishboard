---
name: wishboard-layout
description: WishBoard 的 PCB 布局质量子 Skill。用官方 easyeda-eprj3 Skill 编写 design.json 的板框、器件位置、走线、铺铜和丝印时使用：决定怎样布局才合理，并按 rules.json 的规则自检布局好不好。重点覆盖两层、最长边小于约 100 mm、器件少于约 50 个的小板。
---

# WishBoard 布局子 Skill（wishboard-layout）

官方 eprj3 Skill 解决“画对”：字段怎么写、工程怎么生成、连通性和制造下限怎么检查。
本 Skill 解决“画好”：器件放在哪里、线画多宽、板上标什么，以及怎样判断一块板布得好不好。

## 1. 什么时候用

- 用官方 eprj3 Skill 生成工程，开始写 `board`、`pcb.place`、`pcb.tracks`、`pcb.vias` 之前。
- 构建完成后，做铺铜、丝印、板框修改等客户端步骤之前。
- 评审一块已经能通过官方检查的板子，想知道它“好不好”的时候。

| | 官方 eprj3 Skill | 本 Skill |
|---|---|---|
| 目标 | 画对：工程能生成，连通、间距、钻孔等满足制造下限 | 画好：结构能装、电源回路合理、能生产、能看懂 |
| 写入 | design.json → .eprj3 工程；客户端脚本 | 不写任何新格式，全部通过官方字段和脚本落地 |
| 检查 | D001–D014、E001–E008、W001–W003、I001–I006、netcheck | rules.json 中的 WL-* 规则（64 条），其中 51 条由 `wish lint-pcb` 自动检查；不重复官方检查，只在需要时引用 |

规则到官方字段和脚本的对应关系见 [references/eprj3-mapping.md](references/eprj3-mapping.md)。

## 2. 适用范围

- **重点覆盖**：两层板、最长边小于约 100 mm、器件少于约 50 个的小板（比赛用例就是这一档），外层 1 oz 铜，常规 FR-4。
- **只给方向性提醒**（severity = advisory）：四层及以上、高速接口、射频（WL-SIG-004）；市电和隔离（WL-PWR-006）。
- **不覆盖**：底层贴装、拼板和工艺边、BGA 扇出、阻抗计算。遇到这些情况时，在报告里写明需要人工评审。

## 3. 优先级总则

规则互相冲突时按下表取舍：**编号小的优先**；同一级内 must 先于 should，should 先于 advisory。
priority 决定冲突时谁让步；severity 决定违反后能不能交付。

| 级别 | 管什么 | 小板上的例子 |
|---|---|---|
| P0 | 机械与装配 | Type-C 贴边、插口朝外；四角留安装孔；连接器固定脚旁不穿线；无线模组天线净空 |
| P1 | 电气安全 | 接口 TVS 紧贴连接器；有市电时的隔离（本 Skill 只提醒） |
| P2 | 大电流回路与关键去耦 | 锂电保护回路（DW01A + FS8205A）紧凑；开关电源热回路小；充电芯片输入电容贴近引脚；按电流定线宽 |
| P3 | 回流路径与敏感信号 | 底层以地为主；地焊盘就近打孔；555 定时节点短 |
| P4 | 热 | 充电芯片的导热焊盘打过孔；热源远离电池和电解电容 |
| P5 | 功能分区与信号流 | 按 blocks[] 分区，按“输入 → 充电 → 电池 → 负载”排布 |
| P6 | 可制造与可使用 | 器件间距、离板边距离、极性和操作丝印、板名版本 |
| P7 | 整齐 | 无源件朝向统一、网格对齐、成排对齐/等距/组内紧凑、位号朝向、走线 45° 倒角、横平竖直、少弯拉直与焊盘到焊盘/T 形接头泪滴 |

几条具体约定：

1. **机械定电气，不反过来。** 连接器、开关、安装孔的位置定下来以后，其他器件绕着它们放，不为了腾地方去挪它们。
2. **贴紧优先于散开。** 发热芯片自己的输入、输出陶瓷电容要贴着芯片（P2）；热规则（P4）只管独立的热源和怕热的器件。
3. **整齐永远让位。** 为了贴近引脚而转向的去耦电容，不必为了朝向统一再转回去。
4. **极性、操作标识和板名版本排在 P6，但 severity 是 must。** 它们几乎不和其他规则抢空间，缺了却会直接导致接错或无法追溯。
5. **摆放顺序不等于优先级。** 先按功能块粗摆（P5），再按 P2、P4 的要求就地调整。

## 4. 布局工作流

每一步都列出主要对应的规则。`<project>` 指工程目录；`scripts/` 下的脚本属于官方 Skill，
`bin/wish.js` 属于 WishBoard 仓库（在仓库根目录运行，只读输入文件，不需要客户端）。

**第 1 步：读器件几何。**
```bash
node scripts/build.js --design design.json --dir <project> --geometry
```
记下每个封装的 bbox、焊盘位置与尺寸、焊盘所属网络。填好 `pcb.place` 后再跑一次，可以拿到每个焊盘的绝对坐标（`boardAt`）。
注意：bbox 有时只包住焊盘、不含本体（基线中的 J2 就是这样），这时连接器插口在哪一侧要查规格书。

**第 2 步：定板框、安装孔和连接器（P0）。**
- 尺寸先按毫米取整，再换算成 mil 写入 `board`（WL-OUT-002）。
- 按紧固件规格在四角放安装孔，并留出禁布圆；在 `meta.layout.mounting.type` 中写明接地孔或绝缘孔，接地孔打一圈 GND 过孔（WL-MECH-002、WL-MECH-003、WL-MECH-007）。
- 对外连接器、开关和按键贴边、插口朝外，前方留出插拔走廊；在 `meta.layout.connectors` 写明朝向（WL-MECH-001、WL-MECH-005、WL-MECH-006）。
- 标出连接器固定脚周围（40 mil，对所有网络有效）和本体下方（只禁不接本连接器的其他网络）的不走线区（WL-MECH-004）。
- 有带天线的无线模组时，模组和天线净空区也在这一步定下来，写进 `meta.layout.keepouts`（WL-SIG-005）。

**第 3 步：功能分区（P5）。**
按 `blocks[]` 给每个功能块划区域，按功率流、信号流排顺序，块之间不重叠（WL-PART-001、WL-PART-002）。

**第 4 步：电源与去耦（P2）。**
去耦电容贴近电源脚（WL-PWR-001）；主干器件顺着电流方向排（WL-PWR-003）；电池保护回路紧凑（WL-PWR-004）；保护器件紧贴接口（WL-PWR-005）；
开关电源热回路面积最小、同层（WL-PWR-007）。

**第 5 步：摆其余器件（P3–P7）。**
- 支撑器件贴近芯片（WL-PART-003）；高阻节点短（WL-SIG-001）；晶振贴近芯片并打过孔包地（WL-SIG-002）；
  晶振、电感下方的禁铺区写进 `meta.layout.keepouts`（WL-SIG-006）；噪声源与敏感电路分开（WL-PART-004）。
- 每个 IC 四周留出所有焊盘同时引出的通道（references/routing.md 第 8.1 节）。
- 导热焊盘与过孔、热源间距（WL-THM-001、WL-THM-002）。
- 器件间距、离板边距离、朝向、网格（WL-DFM-001～004、WL-OUT-003）；同组无源件成排对齐、等间距、组内紧凑（WL-PART-005～007，可用 `wish tidy` 自动整理）。

**第 6 步：按电流定线宽并布线。**
- **必做：在 `meta.layout.powerPaths` 中声明每条电源主干的起止焊盘和持续电流**（格式见 references/eprj3-mapping.md 第 4 节）。
  没有声明时，lint 和线宽工具只能按整板电流（`meta.current_mA`）保守推断，结论里会标明“按整板电流推断”，
  小电流支路也会被当成干线，WL-PWR-003 也无法判断。然后用工具算线宽并生成 `nets` 和 `netClasses`：
  ```bash
  node bin/wish.js trace-width --current 0.31                                  # 单次计算
  node bin/wish.js trace-width --design design.json --out design.widths.json   # 写到新文件，不改输入
  ```
  线宽按 IPC-2221 算出最小值（WL-RTE-001），再按 WishBoard 分级定干线宽度（WL-RTE-002），写入 `nets` 和 `netClasses`（WL-PWR-002）。
  默认不覆盖已有声明（`--force` 才覆盖）；输出中列出的窄线段，写入后官方 DRC 会报 D002，要先加宽。
- 按 references/routing.md 第 8 节画线：先检查每个焊盘都有出口，再把电源主干和关键网络写进 `pcb.tracks`，然后处理其余网络。
  推荐全部显式写 `pcb.tracks`。客户端自动布线（`eda.js route`）会保留已有走线，但不按声明的线宽、连 GND 也走线、间距只按工艺下限（WishBoard `docs/route-bench.md` B4），只作备用。
- 地焊盘各自打地过孔，同一器件上相邻、同层直连的同网络引脚可以共用一组过孔；过孔边缘离同网络焊盘 ≥ 6 mil（WL-RTE-007）；能在同一层走通的就不要打短跳线式换层（≤ `jumpMax`，默认 300 mil，WL-RTE-015）；拐角用 45°（WL-RTE-010）；长线横平竖直、45° 斜线只做拐角短倒角（≤ `diagMax`，默认 50 mil，WL-RTE-014）；走线不做多余小台阶、锯齿或可简化弯折（WL-RTE-016）；优先焊盘到焊盘串珠连接，无法避免的走线中段 T 形接头在 `meta.layout.teardrops` 中声明泪滴（WL-RTE-017；WishBoard 流水线的第 8 步 build 按声明在客户端画成同网络铜皮）；采样电阻用 Kelvin 接法（WL-RTE-011）；
  布完在空白处补地缝合过孔，写进 `pcb.vias`（WL-RTE-012）。
- 检查走线离板边距离、绕行、底层用法、换层过孔、焊盘出线、差分对（WL-RTE-003～005、008、009，WL-SIG-003）。

**第 7 步：铺铜（构建后，在客户端）。**
```bash
node scripts/eda.js pour --dir <project> --net GND --outline x1,y1,x2,y2 --layers 1,2
```
需要修改板框（例如圆角，WL-OUT-001）时，在铺铜之前改。铺完检查孤岛（WL-RTE-006）。
在 WishBoard 流水线里不用手工运行：第 8 步 build 按 `meta.layout.pours` 铺铜、删除孤岛、读飞线确认连通（WishBoard `docs/client.md` 第 7 节）。
持续电流 ≥ 1 A 的电源网络在顶层用铺铜承载（WL-RTE-013）。每次铺铜的参数都记进 `meta.layout.pours`，重建后按记录重铺。

**第 8 步：丝印和标识（构建后，在客户端）。**
```bash
node scripts/add-pcb-text.js --dir <project> --pcb PCB1 --value "WishBoard-555 V1.0" --x <x> --y <y> --layer 3
```
补齐极性、操作标识、接口名、板名、版本和日期（WL-SILK-001～004）；整理位号（WL-SILK-005）；核对字高（WL-SILK-006）。
**一定要写 `--layer 3`**：脚本默认的第 1 层是顶层铜（WL-SILK-007）。

**第 9 步：自检两轮。** 按第 5 节的清单进行。

**第 10 步：lint 自检，再交给官方检查。**
```bash
node bin/wish.js lint-pcb --design design.json --geometry geometry.json            # 终端报告
node bin/wish.js lint-pcb --design design.json --geometry geometry.json --format md --out lint-report.md
node scripts/drc.js --dir <project>
node scripts/netcheck.js --dir <project> --design design.json
```
`geometry.json` 是填好 `pcb.place` 后第 1 步命令的输出。lint 的退出码：0 表示没有 must 级别的不通过（`--fail-on` 可调），
1 表示有，2 表示输入错误。先处理 P0–P2 的不通过项；“无法判断”多半是缺少 `meta.layout` 声明，补上再跑。
“人工检查”的 13 条要按第 5 节的清单逐条看。
最后以客户端 DRC 的结果为准。官方检查或 lint 报错时先修错误；改了任何东西都要回到第 9 步，重新自检两轮。

> **重建会丢东西。** 第 7、8 步和板框修改都不在 design.json 里，`build.js --force` 重建后会全部丢失。
> 把这些步骤的参数写进 `meta.layout`（铺铜 `pours`、禁布区 `keepouts`、丝印 `silk`）或保存成脚本，每次重建后按原样重做。
> 地缝合过孔和安装孔过孔环直接写进 `pcb.vias`，不会丢。

## 5. 自检清单（两轮）

**第 1 轮：整板检查。** 先用最新的 `--geometry` 输出跑一遍 `wish lint-pcb`，再按清单逐项核对它给不出结论的项目
（“无法判断”和“人工检查”），并看整板截图（`node scripts/eda.js screenshot --dir <project> --out <dir> --doc pcb`）。
发现问题就改；改了以后本轮不算数，从第 1 轮重新开始。

**第 2 轮：复核。** 只有第 1 轮没有任何修改时才进入。重新构建或重新加载工程，重新导出几何数据和截图，
用新数据再过一遍清单，不沿用第 1 轮的测量结果。这一轮只要改了任何东西（哪怕很小），连续计数清零，回到第 1 轮。

**连续两轮都没有修改，布局自检才算完成。** 每轮都记录：用了哪些数据文件和截图、逐项结论
（通过 / 不通过 / 无法判断 / 不适用）、改了什么。

机械与板框
- [ ] 安装孔的数量、孔径、位置和禁布圆；接地孔的焊盘外径和过孔环（WL-MECH-002、WL-MECH-003、WL-MECH-007）
- [ ] 对外连接器贴边、插口朝外，朝向已写入 `meta.layout.connectors`（WL-MECH-001）
- [ ] 插拔走廊留空，开关和按键朝外（WL-MECH-005、WL-MECH-006）
- [ ] 无线模组天线伸出或贴齐板边，净空区内所有层无铜、无线、无过孔、无器件（WL-SIG-005）
- [ ] 连接器固定脚周围 40 mil 无走线，本体下方没有不接本连接器的其他网络穿过（WL-MECH-004）
- [ ] 四角圆角、尺寸取整（WL-OUT-001、WL-OUT-002）
- [ ] 非边缘器件离板边 ≥ 1 mm（WL-OUT-003）

分区与电源
- [ ] 功能块不重叠、按流向排布、支撑器件贴近芯片（WL-PART-001、WL-PART-002、WL-PART-003）
- [ ] 噪声源与敏感电路分开（WL-PART-004）；同组无源件成排对齐（无差一点对齐）、等间距（本体间隙 ≥ 20 mil）、组内紧凑无掉队（WL-PART-005～007）
- [ ] 去耦电容到电源脚 ≤ 150 mil（WL-PWR-001）
- [ ] 电源网络在 `nets`、`netClasses` 中声明了线宽（WL-PWR-002）
- [ ] 电源主干不折返、电池保护回路紧凑、保护器件紧贴接口（WL-PWR-003、WL-PWR-004、WL-PWR-005）
- [ ] 开关电源热回路面积最小、同层，SW 铜小，反馈线远离电感（WL-PWR-007，人工检查）
- [ ] 有没有高压或隔离电路需要人工评审（WL-PWR-006）

热与信号
- [ ] 导热焊盘与过孔、热源与怕热器件的间距（WL-THM-001、WL-THM-002）
- [ ] 高阻节点、晶振贴近与包地过孔、差分对（WL-SIG-001、WL-SIG-002、WL-SIG-003）；四层板和高速提醒（WL-SIG-004）
- [ ] 晶振、电感正下方没有走线和过孔，禁铺区已声明（WL-SIG-006）

布线与铺铜
- [ ] 线宽 ≥ IPC-2221 计算值，干线分级且全程同宽（WL-RTE-001、WL-RTE-002）
- [ ] 走线不贴板边、不绕远（WL-RTE-003、WL-RTE-004）
- [ ] 底层以地为主、铺铜完整、每个地焊盘有自己的地过孔、避免短跳线式换层（WL-RTE-005、WL-RTE-006、WL-RTE-007、WL-RTE-015）
- [ ] 大电流换层多过孔、焊盘出线规范（WL-RTE-008、WL-RTE-009）
- [ ] 拐角 45°（WL-RTE-010）；长线横平竖直、斜线只做短倒角（WL-RTE-014）；不做多余的弯（WL-RTE-016）；优先焊盘到焊盘，剩余 T 形接头声明泪滴（WL-RTE-017）；走线不留死头（WL-RTE-018）；采样电阻 Kelvin 接法（WL-RTE-011，人工检查）
- [ ] 空白区有地缝合过孔（WL-RTE-012）；≥ 1 A 的电源用顶层铺铜承载，最窄处满足 IPC-2221（WL-RTE-013）

可制造性
- [ ] 器件间距、无源件朝向、极性与 1 脚方向、网格对齐（WL-DFM-001～004）
- [ ] 电源轨测试点（WL-DFM-005）

丝印
- [ ] 极性、操作标识、接口名、板名版本日期（WL-SILK-001～004）
- [ ] 位号、字高、文字所在层（WL-SILK-005～007）

## 6. 如实声明

**检查状态。** `wish lint-pcb`（WishBoard 仓库 `src/lint/`）已经实现：离线运行，只读 design.json、`--geometry` 输出和
`meta.layout`，结果是确定的；不连接客户端，也不运行官方脚本。rules.json 每条规则的 `check.implemented` 如实标明是否已实现，
能判断到什么程度以 `check.method` 和 `check.limits` 为准。
**所有阈值都没有经过实板校准**；注明“WishBoard 默认值”的是策略值，需要在更多用例中校准。
目前只用一块基线板（555 呼吸灯）校准过：lint 对它的通过率为 10 / 31（不计“不适用”和“人工检查”），
与人工评审逐条对照的结果见 runs/2026-12-06_opus-5.5_555/review/lint-vs-manual.md。

**已经自动检查的规则（51 条，`check.implemented = true`）**
- 只需要 design.json 和 `--geometry`（19 条）：WL-MECH-004，WL-OUT-002，WL-PART-001、003，WL-PWR-001、004，WL-THM-001，
  WL-SIG-002、003，WL-RTE-003、004、005、009、010、018、019（电源干线穿窄芯片焊盘），WL-DFM-001～004。
- 还要用到 `meta.layout` 中的布局意图（30 条；没有声明时按网络名、位号推断，用默认值或给出“无法判断”）：
  WL-MECH-001、005、006、WL-OUT-003（连接器朝向），WL-MECH-002、003、007（安装孔规格和类型），
  WL-PWR-002、003，WL-RTE-001、002、008、013（电源路径和电流、铺铜），WL-PART-002（流向），
  WL-PART-004、WL-THM-002、WL-PWR-005（器件分类），WL-PART-005～007（无源件对齐、等距与紧凑度阈值 `passiveAlign`），WL-SIG-001（敏感网络），
  WL-SIG-005、006（禁布区），WL-RTE-007（通孔焊盘、铺铜层），WL-RTE-012（缝合间距、禁布区），WL-RTE-014（斜段长度上限 `diagMax`），WL-RTE-015（短跳线换层长度上限 `jumpMax`、禁布区），WL-RTE-016（多余弯折阈值 `routeBeauty`），WL-RTE-017（T 形接头泪滴声明 `teardrops` 与容差 `routeBeauty.teardropTol`），WL-DFM-005（测试点）。

**只能人工检查或在客户端检查的规则（13 条，`check.auto = false`）**：WL-OUT-001、WL-PWR-006、WL-PWR-007、WL-SIG-004、
WL-RTE-006、WL-RTE-011、WL-SILK-001～007。lint 只把它们列为“人工检查”。原因：圆角、铺铜和丝印都不在 design.json 里；
高压和高速设计需要人工判断；开关电源热回路和采样电阻在 design.json 中识别不出组成元件和引线位置。

**lint 已知的局限**
- 官方 `--geometry` 对库器件不输出钻孔，lint 分不出通孔和贴片焊盘；确实是通孔的要在 `meta.layout.throughHole` 中声明
  （以后打算从构建好的工程中自动提取，任务 03）。
- 没有 `meta.layout.powerPaths` 时，电流类规则和线宽工具按整板电流推断，偏保守；
  WL-MECH-004 把所有不接网络的焊盘（固定脚或未用触点）都按固定脚检查，也偏保守。
- 同网络过孔到焊盘的下限 `sameNetViaToPad_mil`（默认 6 mil）还没有按嘉立创工艺核实。
- 器件外形用 bbox 近似（与官方 D013、D014 一致），bbox 可能只包住焊盘，也可能包含丝印框。
- 客户端里的铺铜、禁布区、丝印和位号位置 lint 都看不到；`meta.layout.pours`、`keepouts` 只是记录，lint 按记录判断。
- geometry 与 design.json 的焊盘网络不一致时，以 design.json 为准，并在报告说明中列出。

**官方工具的限制**（eprj3 Skill v2.2.11，客户端 4.1.126）
- `pcb.place` 只能把器件放在顶层；底层贴装要在客户端手动修改，本地 DRC 也不会镜像底层焊盘。
- 走线只能是折线：没有圆弧走线，也没有泪滴。
- `board` 只能是从 (0,0) 开始的矩形；圆角和异形板要在客户端修改。
- 没有安装孔字段，只能作为器件放入（具体做法尚未验证）。
- 铺铜、丝印文字、位号位置、板框修改、禁布区都是构建后的客户端步骤，不在 design.json 里，`build.js --force` 重建后全部丢失。
- D013、D014 用封装 bbox 的旋转外接矩形近似本体，不是真实的 courtyard；本 Skill 的间距规则沿用同一近似。
- `nets` 中的线宽对整个网络的每一段生效（D002），没有“只对主干生效”的写法。
- 本地 DRC 只是预检，最终以客户端 DRC 为准。

## 7. 文件索引

| 文件 | 内容 |
|---|---|
| [rules.json](rules.json) | 规则目录，共 64 条（51 条已由 `wish lint-pcb` 自动检查） |
| [references/placement.md](references/placement.md) | 布局：机械与连接器 → 分区 → 电源与去耦 → 热 → 信号 → DFM → 对齐 |
| [references/routing.md](references/routing.md) | 布线：按电流定线宽、回流路径、地过孔、过孔、铺铜、走线离板边的距离、走线形状、差分对、布线方法 |
| [references/silkscreen.md](references/silkscreen.md) | 丝印：位号、极性、操作标识、接口名、板名、版本、日期 |
| [references/board-outline.md](references/board-outline.md) | 板框、圆角、安装孔、板边净空、连接器插口方向 |
| [references/eprj3-mapping.md](references/eprj3-mapping.md) | 规则在 design.json 字段或客户端脚本中的实现；`meta.layout` 格式；官方限制 |
| [references/sources.md](references/sources.md) | 每条规则的来源和改写说明；作者经验 E1–E14 |

部分布局知识改写自 easyeda-agent（MIT 许可），详见仓库根目录的 NOTICE 和 [references/sources.md](references/sources.md)。
