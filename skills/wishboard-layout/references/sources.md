# 来源与改写说明（sources）

本文记录本 Skill 每条规则的来源，以及相对来源做了哪些改写，供致谢和原创性核查使用。

## 1. 来源

| 来源 | 版本或说明 | 用法 |
|---|---|---|
| easyeda-agent | MIT 许可，Copyright (c) 2026 zhoushoujianwork and contributors；本地只读克隆，未复制进本仓库 | 吸收布局知识点，用自己的话重写，并改造成 design.json 和官方脚本的做法 |
| 官方 easyeda-eprj3 Skill | v2.2.11（SKILL.md、docs/ai-layout.md、docs/checks.md、docs/cli.md、docs/build.md、scripts 的参数说明） | 确定规则最终落在哪些字段和脚本上，以及要引用、不能重复的官方检查；routing.md 第 8.4 节的三种布线方式；`minAngle` 和 D012 的口径（WL-RTE-010）。只读文档，没有复制或运行它的代码 |
| IPC-2221 | 印制板设计通用标准中的导体载流公式 | 线宽与电流（WL-RTE-001）、过孔截面积估算（WL-RTE-008） |
| ISO 273、ISO 7089、ISO 7045 | 紧固件间隙孔、平垫圈、盘头螺钉尺寸 | 安装孔孔径与禁布半径（WL-MECH-002、003） |
| IEC 62368-1 | 音视频与信息技术设备安全标准 | 只在高压提醒（WL-PWR-006）中作为参考标准举例 |
| 基线运行 | runs/2026-12-06_opus-5.5_555（RUN.md、design.json、截图） | 由人工发现的 6 个问题归纳出原创规则；用作示例；`wish lint-pcb` 的校准对象 |
| WishBoard 作者经验 | 项目负责人的布线与装配经验 E1–E14，限定条件经讨论确定 | 见第 5 节 |
| 无线模组手册 | 例如乐鑫 ESP32 系列模组技术规格书中的 PCB 天线布局建议 | 天线净空（WL-SIG-005）；具体尺寸以所用模组手册为准，本 Skill 没有抄录尺寸 |
| DC-DC 芯片手册 | 各降压、升压芯片的 Layout Guidelines 一节 | 开关电源热回路（WL-PWR-007），属于行业通用原则 |
| 行业通用做法 | 电流采样电阻的四线（Kelvin）接法；45° 走线的版面习惯；两层板“一层横、一层竖”的布线方向；地缝合过孔 | WL-RTE-011、WL-RTE-010、routing.md 第 8.5 节、WL-RTE-012 |

读过的 easyeda-agent 文件（`.agents/skills/easyeda-agent/references/` 下）：
pcb-layout-conventions.md、pcb-design-rules.md、pcb-routing.md、pcb-layout.md、pcb.md、pcb-config.md。
其中实际吸收了知识点的是前两个文件、pcb-layout.md 中关于安装孔和两轮自检的部分，以及 pcb-routing.md 中“联合逃线与模块联动”“整板布线顺序与扇出、诊断”两节的思路
（见第 6 节）；其余内容主要是它自身工具的用法，没有采用，也没有在本 Skill 中提到它的命令。

## 2. 改写原则

1. 只吸收知识点，不复制代码，不照搬成段的原文；所有文字按 WishBoard 的场景重新组织和表述。
2. 改造成官方流程的做法：检查数据统一换成 design.json、`--geometry` 输出和 `meta.layout`；落地方式统一换成官方字段和官方脚本。
3. 来源中与它自身工具链绑定的执行步骤、命令和内部实现全部不采用，也不在本 Skill 中描述。
4. 来源中的经验阈值保留时注明“easyeda-agent 经验值”；本 Skill 自己定的阈值注明“WishBoard 默认值”；有标准依据的写明标准。
5. 线宽与电流只用 IPC-2221 公式计算，不使用没有出处的数字。easyeda-agent 的线宽查表只作对照：
   按 IPC-2221 外层、1 oz、温升 10 °C 计算，0.25 mm 约 0.88 A，0.5 mm 约 1.45 A，1.0 mm 约 2.39 A，2.0 mm 约 3.95 A，与原表数值一致。

## 3. SKILL.md 中的改写

| 内容 | 来源 | 改写 |
|---|---|---|
| P0–P7 优先级总则 | pcb-layout-conventions.md §1、§10 | 保留八级的顺序和“整齐永远让位”“贴紧优先于散开”的裁决思路；每级改用小板例子（锂电保护回路列为 P2）；把极性与操作丝印放在 P6 但定为 must；增加“priority 管让步、severity 管能否交付”的区分 |
| 先粗后细的摆放顺序 | pcb-layout-conventions.md §1 的说明 | 改写为 10 步工作流，每步对应官方命令和规则 ID |
| 两轮自检 | pcb-layout.md「Layout 观察视图与连续两轮自检」 | 只保留“连续两轮无修改才算完成、任何修改都清零重来”的思想；具体做法改为用官方 `--geometry`、截图和重建来复核 |

## 4. 逐条来源

| 规则 | 来源 | 保留的知识点 | 主要改写 |
|---|---|---|---|
| WL-MECH-001 | conventions §2.1–§2.2；design-rules §3.5.1–§3.5.2；作者经验 E8 印证 | 贴边阈值 20 mil、插口朝外、对外与对内的角色区分、对外接口集中在少数边 | 朝向改为在 `meta.layout.connectors` 中声明，未声明时按封装外框推断；bbox 只含焊盘时判“无法判断”；补充插座外伸与官方 D014 的取舍 |
| WL-MECH-002 | conventions §2.3；pcb-layout.md「螺丝孔与安装孔」 | 需要安装孔、四角布置、优先用库器件 | 孔径改用 ISO 273；“何时需要”的条件为 WishBoard 默认值；落地方式改为 `parts[]` 中的器件 |
| WL-MECH-003 | conventions §2.3；作者经验 E3、E14 | 禁布半径按紧固件参数化、孔心距板边至少 3 mm、禁布圆内不放器件 | 半径改为“螺钉头或垫圈外径 / 2 + 0.3 mm”，并给出 ISO 7089、ISO 7045 尺寸；增加还没放孔时的四角预检；按 E3 区分接地孔和绝缘孔 |
| WL-MECH-004 | WishBoard 原创；参考 design-rules §3.4 | — | 由基线问题 #4 归纳：固定脚 1 mm 内对所有网络禁走线；本体下方（焊盘包络）只禁止不接本连接器的无关网络穿过，与布线器 `cost.connectorBody` 口径一致 |
| WL-MECH-005 | conventions §2.4；design-rules §3.5.3 | 插口前 5 mm 走廊、插头护套比座子宽 | 护套宽度缺省值“座子宽 + 2 mm”为 WishBoard 默认值；检查改为基于朝向声明 |
| WL-MECH-006 | conventions §2.1；作者经验 E8 印证 | 面板器件按机械位置先放 | 具体化为开关和按键（含轻触按键）朝外、可以操作 |
| WL-MECH-007 | 作者经验 E3；ISO 7089 | — | 接地安装孔的焊盘外径和 6–8 个 GND 过孔环；判定方法为 WishBoard 原创 |
| WL-OUT-001 | conventions §2.5 | 默认做圆角、半径受安装孔约束、在铺铜前做 | 默认半径取 2 mm；给出圆角与禁布圆的约束公式（本 Skill 推导）；说明官方只能生成矩形 |
| WL-OUT-002 | WishBoard 原创 | — | — |
| WL-OUT-003 | conventions §8.5；design-rules §3.4 | 1 mm 通用带、V-cut 带、边缘连接器豁免 | 去掉高速和高器件的分带（超出重点范围） |
| WL-PART-001 | conventions §4.1–§4.2 | 功能块成不重叠的区域、50 mil 间隔、“闯入者” | 以 design.json 的 `blocks[]` 为分块依据 |
| WL-PART-002 | conventions §4.4、§5.5 | 输入 → 转换 → 负载单调排布 | 用 `blocks[]` 顺序或 `meta.layout.flow` 表达流向；判据改为块中心折线不自交 |
| WL-PART-003 | conventions §2.4、§4.1 | IC 外扩 250 mil 范围、CC 电阻距接口 ≤ 150 mil | 判据改为用 `blocks[]` 和 bbox 计算 |
| WL-PART-004 | conventions §4.3 | 100 mil 与 250 mil 间隔、单一地不割地 | 小板上少见，降为 advisory |
| WL-PART-005 | 作者经验 E10 | — | 同功能块内邻近（外框间距 ≤ 150 mil）的两脚无源件不允许 (0.5, 15] mil 的“差一点对齐”；沿用 WL-PART-001 的分块与焊盘包络中心，与 WL-DFM-002/004 分工不重复计分 |
| WL-PART-006 | 作者经验 E10 | — | 同一行或同一列连续 ≥ 3 个对齐无源件的相邻中心间距差 ≤ 2 mil、本体间隙 ≥ 20 mil；与 WL-DFM-001/002/004 分工不重复计分 |
| WL-PART-007 | 作者经验 E10 | — | 块内无源件外框面积填充率 ≥ 25 %（按基线、L1 与 7 个功能块实测分布定默认值）且无距其余无源件 > 150 mil 的掉队器件 |
| WL-PWR-001 | conventions §5.1、§5.2、§5.5；作者经验 E5 印证；must 阈值 250 mil 为作者实物板校准（2026-12-12） | 两层板 50–100 mil 目标、150 mil 上限、同层、地过孔 100 mil 内、储能电容 500 mil 内、不强求一脚一电容 | 明确与官方 W002、I002 的分工（官方查有没有，本规则查近不近） |
| WL-PWR-002 | WishBoard 原创 | — | 基于官方 `nets`、`netClasses` 和 D002；由基线问题 #3 归纳 |
| WL-PWR-003 | conventions §4.4、§5.4、§5.5 | 主干单调成线 | 增加绕行比 1.3（WishBoard 默认值）和 `meta.layout.powerPaths`；开关电源热回路移到 WL-PWR-007 |
| WL-PWR-004 | WishBoard 原创 | — | 依据锂电保护 IC 典型应用电路的通用布局做法 |
| WL-PWR-005 | conventions §2.4、§5.5 | 保护器件 ≤ 200 mil、按顺序串在入口 | — |
| WL-PWR-006 | conventions §3 | 高压与隔离优先于一切、低压板可跳过 | 降为 advisory 并交给人工；具体间距指向安全标准 |
| WL-PWR-007 | 行业通用（DC-DC 芯片手册的 Layout Guidelines）；conventions §5.4 中开关输入回路的一句 | 热回路面积最小、同层，SW 节点铜小，反馈远离电感 | 正式立为 must 规则；补充升压电路的热回路；因为识别不出回路元件，定为人工检查 |
| WL-THM-001 | conventions §6.5；design-rules §8.3 | 外露焊盘和导热过孔是主要散热路径 | 增加功耗估算公式和 TP4056 算例 |
| WL-THM-002 | conventions §6.2–§6.3、§10 第 1 条 | 热源与怕热器件 200 mil、发热器件自己的陶瓷电容例外 | — |
| WL-SIG-001 | conventions §4.1；design-rules §1.4 | 支撑件贴近芯片、3W 间距思路 | 增加 500 mil 长度阈值（WishBoard 默认值） |
| WL-SIG-002 | conventions §7.1、§10 第 6 条；作者经验 E6 | 晶振 300 mil 内、200 mil 隔离区、放在开阔一侧 | 按 E6 增加包地和每 ≤ 200 mil 一个 GND 过孔，以及“单点接地的包地会变成天线” |
| WL-SIG-003 | design-rules §7.1–§7.2 | 差分对同层、平行、等长 | 阈值改为 WishBoard 默认值；说明官方 I003、I006 的作用；补充“0.1 mm 线宽加 0.1 mm 间距约 90 Ω”只适用于薄介质四层板（行业通用的叠层常识） |
| WL-SIG-004 | conventions §5.1、§7.5–§7.7 | 四层板去耦距离放宽、参考平面连续 | 只保留方向性提醒；天线净空移到 WL-SIG-005 |
| WL-SIG-005 | 行业通用（无线模组手册的天线净空要求） | — | 两层板同样适用，P0 must；净空区写进 `meta.layout.keepouts`；判定方法为 WishBoard 原创 |
| WL-SIG-006 | 作者经验 E7；“晶振下一层保留完整地”是另一种行业通用做法 | — | 全层禁铺为 WishBoard 默认值（项目负责人决定），手册明确要求时让位于手册 |
| WL-RTE-001 | IPC-2221；design-rules §1.3、§6.3 对照 | — | 用公式计算代替查表，并核对原表与公式结果一致 |
| WL-RTE-002 | WishBoard 原创 | — | 方阻按铜电阻率计算；由基线问题 #3 归纳 |
| WL-RTE-003 | WishBoard 原创；参考 conventions §8.5 | — | 由基线问题 #5 归纳 |
| WL-RTE-004 | WishBoard 原创 | — | — |
| WL-RTE-005 | design-rules §4.3；conventions §7.5 | 回流路径连续、两层板底层做完整地 | 改为按结果判定：底层的走线要少而长，不要零散的短跳线；底层非地走线全 ≤ 300 mil 直接通过，有 > 300 mil 且声明了底层地铺铜并提供 `--geometry` 时用 `src/metrics/planes.js` 量底层地平面，最大一块占比 ≥ 99 %（WishBoard 默认值，待校准，依据作者实物板、旧/新引擎与 B1 实测对照）且无死铜即通过，否则不通过；无铺铜声明或缺 `--geometry` 时沿用 ≤ 300 mil 长度判定 |
| WL-RTE-006 | design-rules §5、§8.4 | 铺铜策略、去孤岛、板边地过孔 | 落地为 `eda.js pour`；缝合过孔单独立为 WL-RTE-012 |
| WL-RTE-007 | conventions §5.1；作者经验 E1 | 电容地焊盘 100 mil 内有地过孔 | 扩展到所有 GND 贴片焊盘，并允许接地通孔焊盘；按 E1 要求每个地焊盘有自己的过孔（同一器件上相邻、同层直连的引脚算一组）、过孔不压焊盘、同网络过孔边缘到焊盘边缘 ≥ `sameNetViaToPad_mil`（默认 6 mil） |
| WL-RTE-008 | IPC-2221；design-rules §2.3、§8.3 | 电源换层用过孔阵列 | 改为“至少 2 个过孔 + 孔壁截面积估算” |
| WL-RTE-009 | conventions §8.2.1、§8.8 | 小器件两端走线对称，防立碑和偏转 | 增加“线宽不超过焊盘窄边” |
| WL-RTE-010 | 行业通用版面习惯；官方 `minAngle` 与 D012 的说明 | — | 理由改为“版面习惯”，不采用“直角造成阻抗突变和腐蚀坑”的说法（见第 7 节）；定为 P7 should；拐点统计和焊盘内豁免为 WishBoard 原创 |
| WL-RTE-011 | 行业通用（四线法 Kelvin 采样） | — | 定为 advisory、人工检查 |
| WL-RTE-012 | 作者经验 E2 | — | 200 mil 网格为 WishBoard 默认值；网格判定为 WishBoard 原创 |
| WL-RTE-013 | 作者经验 E4；IPC-2221 | — | 1 A 分界和 `meta.layout.pours` 格式为 WishBoard 默认值 |
| WL-RTE-014 | 作者经验 E9 | — | 长线横平竖直、斜线只做拐角短倒角；`diagMax` 默认 50 mil（WishBoard 默认值，待校准）、焊盘引出 30 mil 豁免与非 45° 一律不通过的判定口径为 WishBoard 原创；与 WL-RTE-010 分工，不重复计分 |
| WL-RTE-015 | 作者经验 E11 | — | 能在同一层走通的就不要换层：同一网络两个换层过孔之间在另一层走的长度 ≤ `jumpMax`（默认 300 mil，WishBoard 默认值，待校准，可在 `meta.layout.jumpMax` 覆盖）判为可疑短跳线；豁免 GND 扇出/缝合过孔、导热过孔、穿越禁布区或安装孔禁布圆的必要换层 |
| WL-RTE-016 | 作者经验 E12 | — | 走线不做多余的弯（P7 should）：检查 ① 小台阶（平行错开 < `stepMax` 默认 30 mil 且直线或单次 45° 替代合法）、② 锯齿（`zigzagWindow` 默认 150 mil 内转向 ≥ `zigzagTurns` 默认 3 次）、③ 可简化（连续 2～6 段用 drc-lite 真实几何复核可用更少弯的直线/L/Z 合法替代，并在建议中给坐标）；与 WL-RTE-004/010/014 分工不重复计分 |
| WL-RTE-018 | 通用 DFM 做法（悬空走线相当于天线）；作者经验 E13（焊盘到焊盘）的延伸 | — | 走线不留死头：所有网络（含 GND）每条走线的两个端点必须落在同网络焊盘铜内、同网络过孔环内，或同层同网络另一条走线上（容差半个线宽，不小于 0.5 mil）；报告网络、层和坐标（P7 should，无新增阈值） |
| WL-RTE-017 | 作者经验 E13 | — | 焊盘到焊盘，少用 T 形接头；实在避免不了的走线中段 T 形接头必须在 `meta.layout.teardrops` 中声明泪滴（P7 should，匹配容差 `teardropTol` 默认 2 mil；泪滴由任务 04 在客户端生成）；豁免焊盘内与过孔处分叉，通过时在报告中列出泪滴数量 |
| WL-DFM-001 | conventions §8.1–§8.2 | 12 mil、8 mil、20 mil 三档间距 | 用 `--geometry` 的 bbox 近似 courtyard，与官方 D013 一致 |
| WL-DFM-002 | conventions §8.3、§9.3 | 同类件至多两种朝向、只用 0° 和 90°、块内一种 | 增加去耦电容例外 |
| WL-DFM-003 | conventions §8.4 | 极性和 1 脚方向一致 | 用 `parts[].polarity` 判断阴极 |
| WL-DFM-004 | conventions §9.1–§9.2 | 5 mil 判据、25 mil 目标网格、公制间距器件例外 | 公制器件改用“与相连焊盘对齐”的判据 |
| WL-DFM-005 | conventions §8.7 | 电源轨要有测试点、40 mil 焊盘、100 mil 间距 | 降为 advisory；允许通孔焊盘兼作测试点 |
| WL-SILK-001 | conventions §9.4.1；design-rules §11.2 | 引脚级标注、标在本体外侧以免装配后被盖住 | 突出电池接口的极性 |
| WL-SILK-002 | WishBoard 原创；参考 design-rules §11.2 | — | 由基线问题 #2 归纳 |
| WL-SILK-003 | design-rules §11.2 | 连接器标功能名、文字放在板内侧 | 增加电压 |
| WL-SILK-004 | WishBoard 原创 | — | 行业通用做法；由基线问题 #2 归纳 |
| WL-SILK-005 | conventions §9.4 | 只用 0° 和 90°、靠近本体、同类同侧 | 说明与官方 D011 的分工 |
| WL-SILK-006 | design-rules §11.1 | 字高 1.0 mm、线宽 0.15 mm | 注明以板厂当前工艺为准；补充脚本参数的局限 |
| WL-SILK-007 | WishBoard 原创 | — | 依据官方 add-pcb-text.js 的参数说明 |

表中 conventions 指 pcb-layout-conventions.md，design-rules 指 pcb-design-rules.md。

## 5. 作者经验（E1–E14）

下面 14 条是项目负责人（WishBoard 作者）自己的布线与装配经验，规则的 `source` 字段写“WishBoard 作者经验”或“作者布线经验 E10/E11/E12/E13”“作者经验 E14”。
“限定条件”一列是与项目负责人讨论后确定的，照写，没有放宽。

| # | 经验 | 落到的规则 | 限定条件 |
|---|---|---|---|
| E1 | GND、VCC 这类网络多打过孔扇出 | WL-RTE-007（强化）：每个 GND 焊盘有自己的地过孔，不和相邻焊盘共用；IC 电源脚靠另一层铺铜供电时也要就近打过孔；大电流脚按 WL-RTE-008 打多个过孔 | 过孔不能打在焊盘上（盘中孔需要特殊工艺）。过孔边缘离焊盘边缘至少满足官方间距 |
| E2 | 全部布完线后，在空白处多加过孔 | WL-RTE-012（新增）：空白区地缝合过孔，以 `net: "GND"` 写进 `pcb.vias`，默认间距约 200 mil（5 mm） | 只在两层都会铺 GND 的区域打；天线净空区（WL-SIG-005）和安装孔禁布区内不打；不能让过孔把信号线的通道堵死 |
| E3 | 4 个螺丝孔周围打几圈过孔 | WL-MECH-003（修改）、WL-MECH-007（新增）：安装孔分接地孔（默认）和绝缘孔，`meta.layout.mounting.type` | 两类孔都不允许其他网络的走线和过孔进入禁布圆。接地孔只是允许 GND 铜和 GND 过孔进入 |
| E4 | 电源线可以用宽大的多边形铺铜代替导线 | WL-RTE-013（新增）：持续电流 ≥ 1 A 为 should，其他为 advisory；参数记进 `meta.layout.pours` | 两层板上，电源铺铜放在顶层，不能切断底层的地。铺铜的最窄处也要满足 IPC-2221 计算的宽度 |
| E5 | 重要的电容靠近要接的引脚 | WL-PWR-001（`source` 补“作者经验印证”，规则内容不变） | — |
| E6 | 晶振打过孔包地，靠近要接的引脚 | WL-SIG-002（强化）：包地并每隔 ≤ 200 mil 打一个 GND 过孔；晶振到 MCU 引脚的走线目标 ≤ 300 mil | 包地铜必须多点接地。只有一点接地、甚至悬空的包地反而会变成天线（已写进 rationale） |
| E7 | 晶振和电感下方禁止铺铜 | WL-SIG-006（新增）：正下方任何层都不走信号线；晶振和非屏蔽电感全层禁铺，屏蔽电感保留地 | rationale 中如实写明：业内另有“晶振下一层保留完整地作屏蔽”的做法，WishBoard 选择全层禁铺，手册明确要求时让位于手册。禁铺区四周仍按 WL-SIG-002 用地铜包围、多打地过孔 |
| E8 | 按钮、开关、接口等要靠近板边 | WL-MECH-001、WL-MECH-006（`source` 补“作者经验印证”；WL-MECH-006 的适用范围明确包括按键） | — |
| E9 | 长距离只走水平或竖直；斜线只在改变方向时用一小段，起倒角作用 | WL-RTE-014（新增，P7 should）：45° 斜线长度 ≤ `diagMax`（默认 50 mil，WishBoard 默认值，待校准，可在 `meta.layout.diagMax` 覆盖）；非 45° 任意角度斜线一律不通过 | 从焊盘引出的第一段且整段离同网络焊盘边缘 ≤ 30 mil 豁免（细间距引脚的引出线）；与 WL-RTE-010 分工（WL-RTE-010 查拐点夹角，WL-RTE-014 查斜线角度与长度），不重复计分 |
| E10 | 无源件成排成列严格对齐、等间距（本体留 ≥ 20 mil）、朝向一致、对着引脚放、组内紧凑无掉队、丝印同侧 | WL-PART-005（差一点对齐）、WL-PART-006（同一排等间距与手焊间隙）、WL-PART-007（填充率与掉队器件），均为 P7 should；朝向与焊盘对齐已有 WL-DFM-002/004、丝印已有 WL-SILK-005 | 所有阈值均为 WishBoard 默认值（待校准），可在 `meta.layout.passiveAlign` 覆盖；功能块归属沿用 WL-PART-001；整齐让位于 P0–P6（如去耦距离 WL-PWR-001、支撑距离 WL-PART-003），不与 WL-DFM-001/002/004 重复计分 |
| E11 | 能在同一层走通的，就不要换层 | WL-RTE-015（新增，P3 should）：同一网络两个过孔之间在另一层走的跳线段长度 ≤ `jumpMax`（默认 300 mil，WishBoard 默认值，待校准，可在 `meta.layout.jumpMax` 覆盖）判为可疑短跳线 | 豁免：GND 扇出过孔、缝合过孔、导热过孔；穿越禁布区或安装孔禁布圆的必要换层；大电流换层点并联过孔（< 100 mil）合并为同一换层簇不误判 |
| E12 | 走线不做多余的弯（去掉小台阶、锯齿和可简化弯折；偏差在焊盘内缩范围内直线进焊盘） | WL-RTE-016（新增，P7 should）：① 小台阶（< 30 mil）、② 锯齿（150 mil 内 ≥ 3 次转向）、③ 连续 2～6 段可用直线/L/Z 合法替代减少弯数并给出建议坐标 | 所有阈值均为 WishBoard 默认值（待校准），可在 `meta.layout.routeBeauty` 覆盖；第 ③ 项按 drc-lite 真实几何复核，避障强制的小台阶不误报；不与 WL-RTE-004、010、014 重复计分 |
| E13 | 走线尽量焊盘到焊盘（串珠），不在走线中段分叉；实在避免不了的 T 形接头要加泪滴 | WL-RTE-017（新增，P7 should）：找出所有落在走线中段的 T 形接头，未在 `meta.layout.teardrops` 声明泪滴则不通过，已声明则通过并列出数量 | 焊盘内和过孔处分叉不计；匹配容差 `teardropTol`（默认 2 mil）为 WishBoard 默认值（待校准），可在 `meta.layout.routeBeauty.teardropTol` 覆盖；design.json 只保存声明，**泪滴由任务 04 在客户端生成**。延伸：悬空的走线头（死头）同样违背“焊盘到焊盘”，由 WL-RTE-018 检查，工具在布线后自动清理块模板留下的死头 |
| E14 | 安装用 M3 螺钉 + 铜柱，不带垫圈（作者确认，2026-12-12） | WL-MECH-003：没有声明 `meta.layout.mounting.washer: true` 就按无垫圈算，禁布半径 = 螺钉头或铜柱半径，M3 默认 3.0 mm（WishBoard 默认值，待校准）；导入器按孔径推断螺钉规格时写 `screwSource: "按孔径推断"` | 只对未声明垫圈的板子生效；WishBoard 自己生成的安装孔（`src/blocks/mounting.js`）仍按声明的垫圈布置，默认孔径与外形不变 |

这些经验转成阈值时用的数字（200 mil 网格、6–8 个过孔、外扩 20 mil、1 A 分界等）都是 WishBoard 默认值，没有经过实板校准。

项目负责人审核后对 E1 的补充决定（2026-12-07）：
- 同一器件上相邻、同网络、并且用同层铜直接相连的引脚（例如 FS8205A 的 2、3 脚）算一组，共用这一组自己的过孔，但不能和其他器件的焊盘共用。
- 同网络的“过孔边缘到焊盘边缘”不用电气间距，另设参数 `sameNetViaToPad_mil`，默认 6 mil（阻焊开窗约 2 mil 加阻焊桥约 4 mil；
  WishBoard 默认值，待按嘉立创工艺核实）。风险是焊锡被吸进过孔，不是短路。上表 E1 的限定条件按此执行于同网络的情况；
  不同网络仍按官方间距，由官方 DRC 检查。

项目负责人审核后的补充决定（2026-12-12，04b 审核意见）：
- **分级原则**：must 必须是“功能缺陷”（短路、装不上、不能工作）。作者实物验证过能工作的板子（51 单片机核心板，已制板并正常工作，证据级别“实物验证（作者确认，2026-12-12）”）不应有 must 级不通过；出现了说明规则太严，要校准规则，不是改板子。同一条规则可以分两级，结果里用 `severity` 标出实际级别。这条原则也写在 rules.json 的 `severities.must`。
- **WL-MECH-002**：must 只管“板上有安装孔”；孔数不足、孔径超出可接受范围（M2 Φ2.0–2.5、M2.5 Φ2.5–3.0、M3 Φ3.0–3.5 mm）是 should。M3 的 Φ3.0 mm 为作者实物验证，3.2/3.4 mm 取自 ISO 273 精密级/中等级。生成安装孔的默认孔径（`src/blocks/holes.js`、`src/blocks/mounting.js`）不变。
- **WL-MECH-003**：禁布圆内有非 GND 铜（焊盘、走线、过孔）= must；螺钉头伸出板外、圆内有器件本体、绝缘孔里有 GND 铜 = should。禁布半径见 E14。
- **WL-PWR-001**：去耦电容到电源脚中心距，> 250 mil 才是 must（WishBoard 默认值，待校准；作者实物板校准），两层板 150 mil 作为目标保留为 should（150–250 mil 为 should 不通过）。
- **header 器件类**：排针、板对板插针（型号含 HDR、PinHeader、排针、BTB 等，并且是 2.54 mm 间距的通孔器件）单独成类，只豁免 WL-OUT-003 的板边距离；不进入 WL-MECH-001、WL-MECH-004 的对外连接器判断。

## 6. 布线方法（routing.md 第 8 节）的来源

| 内容 | 来源 | 怎样改写 |
|---|---|---|
| 布局阶段预留引线通道、多个网络要能同时引出 | easyeda-agent pcb-routing.md“联合逃线与模块联动”一节的思路 | 只保留“单独可达不等于同时可达”的观点，用两层小板的例子重写；不采用它的命令和数据结构 |
| 布线前检查每个焊盘有出口或能打过孔 | 同一节中“逐脚可布性”的思路 | 改成人工可以执行的逐焊盘检查，并补充“先布的线会堵住别的出口” |
| 先布电源主干和关键网络，再处理其余网络 | easyeda-agent pcb-routing.md“整板布线顺序与扇出、诊断”一节；行业通用做法 | 改成“先写进 `pcb.tracks`”，与官方流程衔接 |
| 三种布线方式及取舍 | 官方 eprj3 Skill 的 SKILL.md 和 docs/ai-layout.md | 用自己的话总结三种方式各自的好处和代价；“自动布线是否保留已有走线”标为未验证（任务 03） |
| 从焊盘长方向引出、同网络相邻焊盘各自引出后再汇合（防连锡） | easyeda-agent pcb-design-rules.md §4.1 | 改写为手写折线的操作步骤 |
| 一层横、一层竖；两层板底层的走线要少而长，不要零散的短跳线，判定看地平面是否仍是一整块；拐角 45° | 行业通用做法；WL-RTE-005、WL-RTE-010 | — |

## 7. 没有采用的内容

- 与 easyeda-agent 自身工具链绑定的执行步骤、命令、数据结构和内部实现。
- 对官方开发板和商业产品的拆解对标（conventions §7.8–§7.10），与两层小板关系不大。
- BGA 扇出、Mark 点、分板与拼板（conventions §8.6、§8.9、§8.10），背钻和盲埋孔（design-rules §8.1–§8.2），
  Mark 点、工艺边与拼板（design-rules §9–§10），都超出重点范围。
- 电容容值排序（conventions §5.3），来源本身已经把它降为提示，且 design.json 中容值并不总是可用。
- design-rules §4.1 把 90° 直角说成“阻抗突变、制造腐蚀坑”并禁止。这个理由不准确：对低速板，直角在电气上没有实质影响；
  腐蚀坑针对的是锐角。WL-RTE-010 只按版面习惯要求 45°，定为 P7 should。圆弧走线官方格式不支持，也没有采用。
- pcb-routing.md 中与它自身布线工具绑定的步骤和命令。

## 8. 致谢

感谢 easyeda-agent 的作者 zhoushoujianwork 及贡献者。本 Skill 中改写自该项目的布局知识按 MIT 许可使用，
许可全文见仓库根目录的 NOTICE。
