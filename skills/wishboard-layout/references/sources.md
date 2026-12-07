# 来源与改写说明（sources）

本文记录本 Skill 每条规则的来源，以及相对来源做了哪些改写，供致谢和原创性核查使用。

## 1. 来源

| 来源 | 版本或说明 | 用法 |
|---|---|---|
| easyeda-agent | MIT 许可，Copyright (c) 2026 zhoushoujianwork and contributors；本地只读克隆，未复制进本仓库 | 吸收布局知识点，用自己的话重写，并改造成 design.json 和官方脚本的做法 |
| 官方 easyeda-eprj3 Skill | v2.2.11（SKILL.md、docs/ai-layout.md、docs/checks.md、docs/cli.md、docs/build.md、scripts 的参数说明） | 确定规则最终落在哪些字段和脚本上，以及要引用、不能重复的官方检查 |
| IPC-2221 | 印制板设计通用标准中的导体载流公式 | 线宽与电流（WL-RTE-001）、过孔截面积估算（WL-RTE-008） |
| ISO 273、ISO 7089、ISO 7045 | 紧固件间隙孔、平垫圈、盘头螺钉尺寸 | 安装孔孔径与禁布半径（WL-MECH-002、003） |
| IEC 62368-1 | 音视频与信息技术设备安全标准 | 只在高压提醒（WL-PWR-006）中作为参考标准举例 |
| 基线运行 | runs/2026-12-06_opus-5.5_555（RUN.md、design.json、截图） | 由人工发现的 6 个问题归纳出原创规则；用作示例 |

读过的 easyeda-agent 文件（`.agents/skills/easyeda-agent/references/` 下）：
pcb-layout-conventions.md、pcb-design-rules.md、pcb-routing.md、pcb-layout.md、pcb.md、pcb-config.md。
其中实际吸收了知识点的是前两个文件，以及 pcb-layout.md 中关于安装孔和两轮自检的部分；其余文件主要是它自身工具的用法，没有采用。

## 2. 改写原则

1. 只吸收知识点，不复制代码，不照搬成段的原文；所有文字按 WishBoard 的场景重新组织和表述。
2. 改造成官方流程的做法：检查数据统一换成 design.json、`--geometry` 输出和建议的 `meta.layout`；落地方式统一换成官方字段和官方脚本。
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
| WL-MECH-001 | conventions §2.1–§2.2；design-rules §3.5.1–§3.5.2 | 贴边阈值 20 mil、插口朝外、对外与对内的角色区分、对外接口集中在少数边 | 朝向改为在 `meta.layout.connectors` 中声明；bbox 只含焊盘时判“无法判断”；补充插座外伸与官方 D014 的取舍 |
| WL-MECH-002 | conventions §2.3；pcb-layout.md「螺丝孔与安装孔」 | 需要安装孔、四角布置、优先用库器件 | 孔径改用 ISO 273；“何时需要”的条件为 WishBoard 默认值；落地方式改为 `parts[]` 中的器件 |
| WL-MECH-003 | conventions §2.3 | 禁布半径按紧固件参数化、孔心距板边至少 3 mm、禁布圆内不放器件 | 半径改为“螺钉头或垫圈外径 / 2 + 0.3 mm”，并给出 ISO 7089、ISO 7045 尺寸；增加还没放孔时的四角预检 |
| WL-MECH-004 | WishBoard 原创；参考 design-rules §3.4 | — | 由基线问题 #4 归纳：固定脚 1 mm 内不走线、不在本体下穿线 |
| WL-MECH-005 | conventions §2.4；design-rules §3.5.3 | 插口前 5 mm 走廊、插头护套比座子宽 | 护套宽度缺省值“座子宽 + 2 mm”为 WishBoard 默认值；检查改为基于朝向声明 |
| WL-MECH-006 | conventions §2.1 | 面板器件按机械位置先放 | 具体化为开关和按键朝外、可以操作 |
| WL-OUT-001 | conventions §2.5 | 默认做圆角、半径受安装孔约束、在铺铜前做 | 默认半径取 2 mm；给出圆角与禁布圆的约束公式（本 Skill 推导）；说明官方只能生成矩形 |
| WL-OUT-002 | WishBoard 原创 | — | — |
| WL-OUT-003 | conventions §8.5；design-rules §3.4 | 1 mm 通用带、V-cut 带、边缘连接器豁免 | 去掉高速和高器件的分带（超出重点范围） |
| WL-PART-001 | conventions §4.1–§4.2 | 功能块成不重叠的区域、50 mil 间隔、“闯入者” | 以 design.json 的 `blocks[]` 为分块依据 |
| WL-PART-002 | conventions §4.4、§5.5 | 输入 → 转换 → 负载单调排布 | 用 `blocks[]` 顺序或 `meta.layout.flow` 表达流向；判据改为块中心折线不自交 |
| WL-PART-003 | conventions §2.4、§4.1 | IC 外扩 250 mil 范围、CC 电阻距接口 ≤ 150 mil | 判据改为用 `blocks[]` 和 bbox 计算 |
| WL-PART-004 | conventions §4.3 | 100 mil 与 250 mil 间隔、单一地不割地 | 小板上少见，降为 advisory |
| WL-PWR-001 | conventions §5.1、§5.2、§5.5 | 两层板 50–100 mil 目标、150 mil 上限、同层、地过孔 100 mil 内、储能电容 500 mil 内、不强求一脚一电容 | 明确与官方 W002、I002 的分工（官方查有没有，本规则查近不近） |
| WL-PWR-002 | WishBoard 原创 | — | 基于官方 `nets`、`netClasses` 和 D002；由基线问题 #3 归纳 |
| WL-PWR-003 | conventions §4.4、§5.4、§5.5 | 主干单调成线、开关输入回路 150 mil 内且同层 | 增加绕行比 1.3（WishBoard 默认值）和 `meta.layout.powerPaths` |
| WL-PWR-004 | WishBoard 原创 | — | 依据锂电保护 IC 典型应用电路的通用布局做法 |
| WL-PWR-005 | conventions §2.4、§5.5 | 保护器件 ≤ 200 mil、按顺序串在入口 | — |
| WL-PWR-006 | conventions §3 | 高压与隔离优先于一切、低压板可跳过 | 降为 advisory 并交给人工；具体间距指向安全标准 |
| WL-THM-001 | conventions §6.5；design-rules §8.3 | 外露焊盘和导热过孔是主要散热路径 | 增加功耗估算公式和 TP4056 算例 |
| WL-THM-002 | conventions §6.2–§6.3、§10 第 1 条 | 热源与怕热器件 200 mil、发热器件自己的陶瓷电容例外 | — |
| WL-SIG-001 | conventions §4.1；design-rules §1.4 | 支撑件贴近芯片、3W 间距思路 | 增加 500 mil 长度阈值（WishBoard 默认值） |
| WL-SIG-002 | conventions §7.1、§10 第 6 条 | 晶振 300 mil 内、200 mil 隔离区、放在开阔一侧 | — |
| WL-SIG-003 | design-rules §7.1–§7.2 | 差分对同层、平行、等长 | 阈值改为 WishBoard 默认值；说明官方 I003、I006 的作用 |
| WL-SIG-004 | conventions §5.1、§7.5–§7.7 | 四层板去耦距离放宽、参考平面连续 | 只保留方向性提醒 |
| WL-RTE-001 | IPC-2221；design-rules §1.3、§6.3 对照 | — | 用公式计算代替查表，并核对原表与公式结果一致 |
| WL-RTE-002 | WishBoard 原创 | — | 方阻按铜电阻率计算；由基线问题 #3 归纳 |
| WL-RTE-003 | WishBoard 原创；参考 conventions §8.5 | — | 由基线问题 #5 归纳 |
| WL-RTE-004 | WishBoard 原创 | — | — |
| WL-RTE-005 | design-rules §4.3；conventions §7.5 | 回流路径连续、两层板底层做完整地 | 增加底层跳线 300 mil 阈值（WishBoard 默认值） |
| WL-RTE-006 | design-rules §5、§8.4 | 铺铜策略、去孤岛、板边地过孔 | 落地为 `eda.js pour`；缝合过孔间距为 WishBoard 默认值 |
| WL-RTE-007 | conventions §5.1 | 电容地焊盘 100 mil 内有地过孔 | 扩展到所有 GND 贴片焊盘，并允许接地通孔焊盘 |
| WL-RTE-008 | IPC-2221；design-rules §2.3、§8.3 | 电源换层用过孔阵列 | 改为“至少 2 个过孔 + 孔壁截面积估算” |
| WL-RTE-009 | conventions §8.2.1、§8.8 | 小器件两端走线对称，防立碑和偏转 | 增加“线宽不超过焊盘窄边” |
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

## 5. 没有采用的内容

- 与 easyeda-agent 自身工具链绑定的执行步骤、命令、数据结构和内部实现。
- 对官方开发板和商业产品的拆解对标（conventions §7.8–§7.10），与两层小板关系不大。
- BGA 扇出、Mark 点、分板与拼板（conventions §8.6、§8.9、§8.10），背钻和盲埋孔（design-rules §8.1–§8.2），
  Mark 点、工艺边与拼板（design-rules §9–§10），都超出重点范围。
- 电容容值排序（conventions §5.3），来源本身已经把它降为提示，且 design.json 中容值并不总是可用。

## 6. 致谢

感谢 easyeda-agent 的作者 zhoushoujianwork 及贡献者。本 Skill 中改写自该项目的布局知识按 MIT 许可使用，
许可全文见仓库根目录的 NOTICE。
