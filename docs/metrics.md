# 指标计算（`wish calc`）

模型需要数值时一律运行 `wish calc`，不要自己心算。每个子命令都有正向（器件值 → 指标）和反向（目标 → 推荐 E 系列器件值），
输出都附公式出处。同一套公式也被功能块的 `metrics`（第 3 步）和 `wish verify` 的指标反算（第 9 步）使用，代码在 `src/metrics/`。

退出码：0 正常；1 结果超出器件极限；2 参数错误。所有子命令都可以加 `--json`，每一种都有 `--help`（列出全部参数和单位写法）。

超出极限时，照常先输出完整的计算结果和出处，最后才写超限说明（以 `!` 开头，下一行写极限和来源）。`--json` 输出里：

```json
{ "calc": "rprog", "ok": false, "outputs": { "charge_current": 1.2 },
  "violations": [ { "limit": "TP4056 最大充电电流 1 A", "actual": "1.2 A",
                    "message": "1.2 A 超过 TP4056 的最大充电电流 1 A（R_PROG 不能小于 1.2 kΩ）",
                    "source": "TP4056 数据手册：可编程充电电流最大 1 A（章节号待核实）" } ] }
```

没有超限时 `ok: true`、`violations: []`。会产生超限的情况：555 定时电阻超出 1 kΩ～1 MΩ、TP4056 充电电流超过 1 A、
LED 的 Vs ≤ Vf、LDO 结温超过上限（默认 125 °C，或 `--tj-max` 给的值）。

## 1. 子命令

| 命令 | 正向 | 反向 |
|---|---|---|
| `calc 555` | `--ra 47k --rb 330k --c 10uF` → t_H、t_L、周期、频率、占空比 | `--period 4.9 [--duty 0.53] [--c 10uF] [--series E24]` → RA、RB（E 系列）、C（E6），给出最好的一组和两组备选 |
| `calc rprog` | `--r 3.9k` → TP4056 充电电流 | `--current 300mA [--series E24\|E96]` → 最接近的电阻，以及电流不超过目标的电阻 |
| `calc led` | `--vs 5 --vf 2 --r 1k` → LED 电流、电阻功耗 | `--vs 5 --vf 2 --current 3mA` → 不小于理想值的 E 系列电阻（电流不超过目标） |
| `calc rc` | `--r 10k --c 100nF` → τ、截止频率 | `--tau 1ms --c 100nF` 求 R（E24），或 `--fc 1kHz --r 10k` 求 C（E12） |
| `calc ldo` | `--vin 5 --vout 3.3 --i 200mA [--iq 5uA] [--theta 180] [--ta 25] [--tj-max 125]` → 功耗、效率、温升、结温 | — |
| `calc battery` | `--capacity 500mAh --current 20mA [--usable 0.8]` → 续航 | `--hours 24 --current 20mA` → 需要的容量 |
| `calc series` | `--value 3.43k [--series E96]` → 最接近、向上、向下的系列值 | — |
| `calc trace-width` | `--current 0.31 [--dt 10] [--oz 1] [--layer outer]`，与原来的 `wish trace-width --current` 输出相同 | — |

数值可以带单位和前缀：`47k`、`4k7`、`4R7`、`10uF`、`100n`、`300mA`、`500mAh`、`4.9s`、`500ms`、`53%`。
占空比写 0～1 的小数或百分数。

## 2. 公式与出处

| 函数 | 公式 | 出处 | 不确定的地方 |
|---|---|---|---|
| `ne555.astable` | t_H = 0.693 (RA + RB) C，t_L = 0.693 RB C，周期 = t_H + t_L，占空比 = t_H / 周期 | TI《LM555 Timer》（SNAS548）、《LMC555 CMOS Timer》（SNAS558）的 Astable Operation 一节；0.693 ≈ ln 2 | 文档编号和章节号**待核实**；反向推荐时 RA、RB 限在 1 kΩ～1 MΩ 是 WishBoard 的经验范围，**待核实**；基本接法的占空比只能大于 50 % |
| `tp4056.charge` | I_BAT = 1200 / R_PROG（恒流阶段 V_PROG = 1 V），最大 1 A | 南京拓微《TP4056》数据手册 PROG 引脚说明 | 章节号**待核实**；手册另有 R_PROG 对照表，在大电流端与公式不完全一致，本工具只用公式 |
| `led.current` | I = (Vs − Vf) / R，P_R = I² R | 欧姆定律 | Vf 要取所选 LED 数据手册在目标电流下的值 |
| `rc.filter` | τ = R C，f_c = 1 / (2π R C) | 一阶 RC 电路的通用结论 | — |
| `ldo.thermal` | P = (Vin − Vout) I + Vin I_q，ΔT = P θJA | 线性稳压器功耗的通用结论；θJA 取器件手册的热参数（JESD51 测试板条件） | 实际 PCB 上的热阻与手册不同；结温上限默认 125 °C 是 WishBoard 默认值，以器件手册为准 |
| `battery.life` | 续航 = 容量 × 可用比例 / 平均电流 | — | 可用比例默认 0.8 是 **WishBoard 默认值**，不来自数据手册 |

线宽（`trace-width`）的公式和出处见 `src/metrics/widths.js` 与 `skills/wishboard-layout/references/routing.md`。

## 3. E 系列

`src/metrics/eseries.js` 直接列出 IEC 60063 的 E6、E12、E24、E96 表值，不用公式现算：E24 的 2.7、3.0、3.3、3.6、3.9、4.3、4.7、8.2
与 10^(i/24) 四舍五入的结果不一致。取值按比例（对数距离）找最接近的值，也可以指定只向上或只向下取。

## 4. 已知值（测试里断言）

| 输入 | 结果 | 来源 |
|---|---|---|
| 555：RA 47 kΩ、RB 330 kΩ、C 10 µF | 周期 4.8995 s，占空比 53.3 % | 基线 `RUN.md`（约 4.9 s） |
| 555 反向：周期 4.9 s、占空比 53.3 % | 47k / 330k / 10uF | 回到基线取值 |
| TP4056：R_PROG 3.9 kΩ | 0.3077 A | 基线 `RUN.md`（约 300 mA） |
| TP4056 反向：300 mA | E24 3.9k；E96 4.02k | |
| LED：5 V、Vf 2 V、1 kΩ | 3 mA，电阻 9 mW | 自构造 |
| RC：10 kΩ、100 nF | τ 1 ms，f_c 159.2 Hz | 自构造 |
| LDO：5 V → 3.3 V、200 mA、θJA 180 °C/W | 0.34 W，温升 61.2 °C | 自构造 |
| 电池：500 mAh、20 mA | 20 h（可用比例 0.8） | 自构造 |

## 5. 待核实清单

下面是代码和文档里所有标“待核实”或“WishBoard 默认值”的数，按所在位置列出。它们都不卡提交；核实后改对应文件，
并删掉这里的条目。“WishBoard 默认值”指项目自己定的策略值，不来自标准或数据手册，也没有经过实板校准。

### 5.1 公式出处与器件极限（任务 03）

| # | 在哪个文件 | 缺什么 | 去哪里核实 |
|---|---|---|---|
| M1 | `src/metrics/circuits.js` `SOURCES.ne555` | TI《LM555 Timer》《LMC555 CMOS Timer》的文档编号（SNAS548、SNAS558）和 Astable Operation 所在的章节号 | ti.com 上两份数据手册的最新版，看封面编号和目录 |
| M2 | `src/metrics/circuits.js` `SOURCES.tp4056` | 《TP4056》数据手册里 PROG 公式、“最大 1 A”所在的章节号；R_PROG 对照表与公式在大电流端的差别 | 南京拓微官网或立创商城 C16581 附带的数据手册 |
| M3 | `src/metrics/circuits.js` `NE555_R_RANGE`（1 kΩ～1 MΩ），`calc 555` 的超限提示 | 定时电阻的上下限依据（经验范围） | LM555 / NE555 数据手册的推荐工作条件和应用说明（RA 最小值受放电管电流限制，最大值受阈值输入电流限制） |
| M4 | `src/cli/commands/calc.js` `TJ_MAX_DEFAULT` = 125 °C（WishBoard 默认值） | 实际所选 LDO 的结温上限 | 所选 LDO 数据手册的 Absolute Maximum Ratings / Recommended Operating Conditions |
| M5 | `src/metrics/circuits.js` `BATTERY_USABLE_DEFAULT` = 0.8（WishBoard 默认值） | 电池可用容量比例 | 所选电芯数据手册的放电曲线（在实际放电电流、截止电压下） |
| M6 | `src/cli/commands/calc.js`：`calc 555` 反向不给 `--duty` 时按 0.55（WishBoard 默认值） | 只是让反向计算有个起点，不是手册值 | 无需核实来源；如果用例常用别的占空比，改默认值 |
| M7 | `src/spec/consistency.js` `CELL_VOLTAGE`（WishBoard 典型值）：li-ion / lipo 3.0～4.2 V、lifepo4 2.5～3.65 V、nimh 1.0～1.45 V、alkaline 0.9～1.6 V、coin-lithium 2.0～3.2 V | 每种化学体系每节的放电截止电压和满充电压 | 各类电芯数据手册（例如 18650、CR2032 的手册），以及 IEC 61960（锂）、IEC 60086（原电池） |
| M8 | `src/spec/metric-keys.js` `DEFAULT_TOLERANCE_PCT` = 10 %（WishBoard 默认值） | 指标只写 target 时的容差 | 无需核实来源；按用例和用户习惯调整 |

### 5.2 布局规则的阈值（任务 02，`skills/wishboard-layout/`）

规则的完整出处表在 `skills/wishboard-layout/references/sources.md`，阈值写在 `rules.json` 的 `howToApply`、`check.method` 和 `source` 里。

| # | 在哪个文件 | 缺什么 | 去哪里核实 |
|---|---|---|---|
| L1 | `src/lint/context.js`、`rules.json` WL-RTE-007、`references/routing.md`、`eprj3-mapping.md` | 同网络过孔边缘到焊盘边缘 ≥ 6 mil（WishBoard 默认值，待核实） | 嘉立创 PCB 工艺能力页的阻焊开窗、阻焊桥最小值 |
| L2 | `rules.json` WL-RTE-012、`src/lint/routing.js`、`references/routing.md` | 缝合地过孔网格 200 mil | 实板或 EMC 测试；参考板厂和芯片厂的布局指南 |
| L3 | `rules.json` WL-RTE-013 | 大电流的 1 A 分界和 `meta.layout.pours` 格式 | IPC-2221 线宽表与实际铺铜载流能力 |
| L4 | `rules.json` WL-PWR-003 | 电源主干绕行比 ≤ 1.3 | 实板校准（多个用例统计） |
| L5 | `rules.json` WL-RTE-004（走线长度 ≤ 1.3 × 两端点曼哈顿距离，标“待校准”） | 绕线比阈值 | 同上 |
| L6 | `rules.json` WL-SIG-001 | 定时电容、反馈电阻走线总长 ≤ 500 mil（标“待校准”） | 芯片数据手册的布局建议（Layout Guidelines 一节） |
| L7 | `rules.json` WL-SIG-002、`references/placement.md` | 晶振到 MCU 引脚走线目标 ≤ 300 mil | 所用 MCU 和晶振的数据手册、应用笔记 |
| L8 | `rules.json` WL-SIG-003 | 差分对长度差 ≤ 10 %、平行段间距变化 ≤ 20 % | 对应接口规范（USB 2.0 等）和芯片厂的布局指南 |
| L9 | `rules.json` WL-SIG-006、`references/placement.md` | 晶振正下方所有层禁铺（项目负责人决定的默认做法） | 晶振厂和 MCU 厂的应用笔记（另一派做法是下一层保留完整地） |
| L10 | `rules.json` WL-RTE-005、`src/lint/routing.js` | 有底层地铺铜声明且提供 `--geometry` 时，底层存在 > 300 mil 非地走线按底层地平面最大一块占比 ≥ 99 %（WishBoard 默认值，待校准）且死铜 = 0 判定；无铺铜声明或缺 `--geometry` 时沿用 ≤ 300 mil 长度判定 | 实板与多用例校准（99 % 依据作者实物板、旧/新引擎与 B1 实测初定） |
| L11 | `src/lint/power.js`、`rules.json` WL-PWR-004 | B− 走线 ≤ 300 mil、保护 IC 到 MOSFET ≤ 250 mil | 保护 IC（例如 DW01A）数据手册的布局建议 |
| L12 | `rules.json` WL-OUT-003、WL-RTE-003、WL-MECH-004，`references/board-outline.md`、`references/routing.md` | 非边缘器件外框、任意走线到板边 ≥ 40 mil；与板边平行、长 ≥ 300 mil 的走线 ≥ 80 mil（标“待校准”） | 嘉立创工艺能力页（板边禁布、V-cut 和铣边要求） |
| L13 | `rules.json` WL-MECH-002、WL-MECH-003，`references/board-outline.md` | 禁布半径余量 0.3 mm；短边 ≥ 30 mm 默认 M3，否则 M2.5 | ISO 7089 垫圈尺寸已有依据；余量和选型规则按实际外壳核实 |
| L14 | `rules.json` WL-MECH-005 | 插头护套宽度缺省“座子宽 + 2 mm” | 常用插头（USB-C、JST）的外形图 |
| L15 | `rules.json` WL-RTE-010 | 拐角 ≥ 45°（官方 `pcb.rules.minAngle` 默认 45°） | 无需核实来源；属于版面习惯 |
| L16 | `rules.json` 中注明“easyeda-agent 经验值”的阈值：WL-PART-004（模拟与数字器件间隔 100 mil、开关节点和晶振距模拟器件 250 mil）、WL-THM-002（发热器件距怕热器件 200 mil）、WL-MECH-005（插口前 5 mm 走廊） | 原文就是经验值 | 实板校准；或找芯片厂布局指南里的对应建议 |
| L17 | `rules.json` WL-RTE-014、`src/lint/context.js`、`src/route/params.js`、`references/routing.md` | 45° 斜线段长度上限 `diagMax` 默认 50 mil、焊盘引出豁免 30 mil（WishBoard 默认值，待校准） | 实板与多用例校准，按作者布线经验（E9）调整 |
| L18 | `rules.json` WL-PART-005～007、`src/lint/context.js`、`src/lint/partition.js`、`references/placement.md` | 无源件成排对齐与紧凑度阈值：`pairMaxDist_mil` 150、`alignTol_mil` 0.5、`nearAlignMax_mil` 15、`pitchTol_mil` 2、`minBodyGap_mil` 20、`minFillRatio` 0.25、`stragglerDist_mil` 150（WishBoard 默认值，待校准） | 实板与多用例校准，按作者布线经验（E10）调整 |
| L19 | `rules.json` WL-RTE-015、`src/lint/context.js`、`src/lint/routing.js`、`references/routing.md` | 短跳线换层长度上限 `jumpMax` 默认 300 mil（WishBoard 默认值，待校准；支持 `meta.layout.jumpMax` / `jumpMax_mil` 覆盖） | 实板与多用例校准，按作者布线经验（E11）调整 |
