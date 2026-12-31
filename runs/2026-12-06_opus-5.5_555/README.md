# 用例 1：锂电池供电的 555 呼吸灯板（Type-C 充电）

> **状态（2026-12-07）**：原理图和两层 PCB 已在嘉立创EDA专业版中生成，并完成布线与双面 GND 铺铜。客户端原理图 DRC 与 PCB DRC 均通过，Gerber、BOM、坐标文件已导出。
> **没有做的**：未打样、未焊接、未上电实测，所有电气指标都来自计算或自写的行为仿真。成本没有与预算比较：工具链拿不到价格，任务也没给预算。详见 §7。

| 交付物 | 位置 |
| --- | --- |
| 嘉立创EDA 工程（可直接打开编辑） | [project/LiPo-555-Breathing-LED.eprj3](project/LiPo-555-Breathing-LED.eprj3) |
| 生产文件 | [outputs/](outputs/)：`Gerber_LiPo-555-Breathing-LED.zip`、`BOM_LiPo-555-Breathing-LED.xlsx`、`PickAndPlace_LiPo-555-Breathing-LED.xlsx` |
| 原理图截图 / PCB 截图 | [review/build-v5/P1.png](review/build-v5/P1.png) / [review/build-v6-silk/pcb.png](review/build-v6-silk/pcb.png) |
| 设计源（全部几何由 AI 显式给出） | [design/layout.py](design/layout.py) → [design/design.json](design/design.json) |
| 命令记录（每条命令的完整输出与退出码） | [logs/index.md](logs/index.md)（#001–#094） |
| skill 自动生成的工程报告 | [reports/project-report.md](reports/project-report.md)（门禁表是构建时的数值，见 §6 说明） |

---

## 1. 运行环境与模型（模型兼容记录）

| 项 | 记录 |
| --- | --- |
| 执行模型 | **claude-opus-5-5**（Claude Opus 5.5） |
| 预定模型与目录名 | 任务原本预定由 Fable 5.2 执行，目录最初命名为 `2026-12-06_fable-5.2_555`，2026-12-07 改为 `2026-12-06_opus-5.5_555`。`logs/`、`reports/`、`review/` 里的路径是运行当时的原始记录，仍是旧名，未作改动；2026-12-30 只把其中本机的用户目录和仓库位置换成 `<home>`、`<repo>`，别的没动。会话记录显示，Fable 5.2 在第一次回复前就停止了：2026-12-07 02:24:04 UTC 提示 “Fable 5.2 now requires usage credits”，没有执行任何命令。用户随后执行 `/model opus`，此后全部设计和命令（logs #001–#094）都由 claude-opus-5-5 完成。会话记录中 778 条助手消息全部来自 claude-opus-5-5。 |
| 中断 | 04:38 UTC 触发 5 小时用量上限，之后接着做；上下文也被压缩续接过几次。产物和日志都在磁盘上，不受影响。 |
| EDA 客户端 | 嘉立创EDA专业版 `lceda-pro` 4.1.126.e878aa07（build v41.2.1-jlc-sa-win-x64.6），`D:/立创EDA/lceda-pro/lceda-pro.exe`。`doctor`：connected、versionMatch=true；`mode query`：ONLINE（logs #001–#005） |
| Skill | `easyeda-cli`（~/.claude/skills/easyeda-cli，SKILL.md 未标版本号）；`easyeda-eprj3` **v2.2.11**（package.json）。未修改 skill 代码。 |
| 本地工具 | Node v24.18.0；Python 3.10.11（openpyxl 3.1.5，只用于读取导出的 xlsx） |
| 会话管理 | CLI 自建会话都已关闭（`session list` 中状态为 closed，log #092）。用户自己打开的客户端窗口（origin=user）没有关闭或中止。 |
| 时间 | `logs/` 用的是本机 `date` 本地时间（UTC−8）；上面的会话时间是 UTC。 |

---

## 2. 需求结构化

### 2.1 显式需求 → 指标

| 原始需求 | 结构化指标 / 约束 | 落实 |
| --- | --- | --- |
| 锂电池供电 | 单节 Li-ion/LiPo，3.0–4.2 V（标称 3.7 V），电池线可插拔 | J2：JST PH2.0 2P 卧式贴片座；VBAT 轨 |
| 555 呼吸灯 | 555 产生慢速方波，RC 积分后得到缓升缓降的电压去驱动 LED。呼吸周期约 5 s，整个电池电压范围内都要能工作 | U3 LMC555 无稳态，T ≈ 4.9 s；R10/C8 积分；Q2 NPN 低边驱动 D3 |
| Type-C 充电 | USB-C 5 V 输入，只充电（sink），CC 下拉；4.2 V CC/CV；有充电状态指示 | J1 6 脚仅充电 Type-C，R1/R2 5.1 kΩ；U1 TP4056，约 300 mA；D1 红灯 = 充电中，D2 绿灯 = 充满 |

### 2.2 工程上补充的隐含需求

- **裸电芯要有保护**（过充、过放、过流、短路）：U2 DW01A + Q1 FS8205A。
- **能断开负载**：SW1 拨动开关，VBAT → VSYS。
- **去耦与稳定**：
  - C1：VBUS 10 µF。
  - C2：VBAT 10 µF。
  - C4：VSYS 10 µF。
  - C5：U3 电源 100 nF。
  - C7：555 CV 脚 10 nF。
  - R6 100 Ω + C3 100 nF：DW01A 供电 RC 滤波。
- **可制造**：两层板，元件全部在顶层，器件全部来自立创库并带立创编号，按嘉立创两层板工艺规则检查。
- **为用例 3 预留板面**（加低电量提示，板框不变）：见 §5.4。

### 2.3 冲突与风险的识别和处理

| # | 冲突 / 风险 | 处理 |
| --- | --- | --- |
| 1 | 经典双极型 NE555 要求 VCC ≥ 4.5 V，电池只有 3.0–4.2 V | 改用 CMOS 555：**LMC555**（1.5–15 V 工作）。功能与 555 相同，静态电流更低。也检索过 TLC555/ICM7555（logs #011、#013）。 |
| 2 | 300 mA 充电电流要求电池容量 ≥ ~300 mAh（≤ 1C） | 按 ≥ 300 mAh 电芯设计。小电芯要加大 R3（I ≈ 1200 V / R3，例如 10 kΩ → 120 mA）。 |
| 3 | 只有 5.1 kΩ Rd 的 Type-C 只能取默认 USB 电流（USB 2.0 为 500 mA） | 300 mA 在额度内。不需要 PD 或快充，也不需要 D+/D−，所以选 6 脚仅充电座。 |
| 4 | 开关打开时边充边用。TP4056 在充电电流降到 C/10（≈ 31 mA）时判满 | 负载平均 ≤ ~6 mA（仿真值），仍能判满，只是终止时电池电流略低。判满后负载耗电会触发 TP4056 的再充电循环。 |
| 5 | LED 亮度随 Q2 的 hFE（J3Y 档 200–350）和电池电压变化 | 行为仿真扫了 hFE 100/200/350 × 3.3/3.7/4.2 V。峰值电流由 R12 限制在 ≤ ~14 mA（§3.3）。 |
| 6 | 任务没给板框尺寸 | 自定 48.26 × 27.94 mm（1900 × 1100 mil），右侧留空白区给用例 3。 |
| 7 | TP4056 的 TEMP 脚要接 NTC，而两线电池没有 NTC | TEMP 接地，关闭温度检测（常见做法）。已列入限制（§8）。 |

---

## 3. 电路设计与计算

### 3.1 功能块

| 块 | 器件 | 要点 |
| --- | --- | --- |
| USB-C 输入 | J1、R1、R2、C1 | CC1/CC2 各接 5.1 kΩ 到 GND（sink），A9/B9 接 VBUS，A12/B12 和外壳接 GND |
| 充电 | U1 TP4056、R3、R4/D1、R5/D2、C2 | PROG 接 R3 3.9 kΩ；CE 接 VBUS；TEMP 接 GND；EP 接 GND（4 个导热过孔） |
| 电池保护 | J2、U2 DW01A、Q1 FS8205A、R6、C3、R7 | Q1 的 S1 接 P−（GND），S2 接 B−（BAT_N）；OC 驱动 G1，OD 驱动 G2；VM 经 R7 1 kΩ 接 P− |
| 电源开关 | SW1、C4 | 公共端接 VSYS，一侧接 VBAT（ON），另一侧悬空（OFF） |
| 555 无稳态 | U3 LMC555、R8、R9、C6、C7、C5 | RA = R8 47 kΩ，RB = R9 330 kΩ，CT = C6 10 µF；TRIG/THR 接 C6；RESET 接 VSYS |
| 呼吸驱动 | R10、C8、R11、Q2、R12、D3 | OUT → R10 47 kΩ → C8 22 µF 积分 → R11 47 kΩ → Q2 基极；D3 + R12 150 Ω 串在 VSYS 与集电极之间 |

### 3.2 关键计算

| 量 | 公式 | 结果 |
| --- | --- | --- |
| 充电电流 | I = 1200 V / R_PROG（TP4056 数据手册） | 1200 / 3900 ≈ **0.31 A** |
| 充电终止 | CV 4.2 V；终止电流 C/10 | ≈ 31 mA |
| 充电指示灯电流 | (5 V − Vf ≈ 2 V) / 1 kΩ | ≈ 3 mA |
| 555 周期 | T = 0.693 · (R8 + 2·R9) · C6 | 0.693 × 707 kΩ × 10 µF ≈ **4.9 s** |
| 555 占空比 | (R8 + R9) / (R8 + 2·R9) | ≈ 53 % |
| 积分时间常数 | τ = R10 · C8 | 47 kΩ × 22 µF ≈ 1.0 s |
| LED 电流上限 | (VSYS − Vf − Vce(sat)) / R12 | ≈ 8.8–14.4 mA（VSYS 3.3–4.2 V，仿真模型值） |
| TP4056 最坏功耗 | (5 V − 3.0 V) × 0.31 A | ≈ 0.6 W。散热靠 ESOP-8 散热焊盘、4 个导热过孔和双面 GND 铜；TP4056 自带热调节 |
| 保护阈值（数据手册典型值） | DW01A：过充 ≈ 4.3 V，过放 ≈ 2.4 V，过流检测 VM ≈ 0.15 V | FS8205A 两管串联导通电阻为数十 mΩ，过流点估算在 **约 3 A 量级**（未实测） |
| 续航（估算，未实测） | 平均电流 ≈ LED 1.3–6.1 mA + LMC555 ≈ 0.1 mA | 500 mAh 电芯约 80–360 h |

### 3.3 呼吸效果仿真

工具是 [design/sim_breathing.js](design/sim_breathing.js)，自写的**行为级瞬态模型，不是 SPICE**。它对以下部分建模：

- 555 比较器阈值 VDD/3、2VDD/3，加输出电阻。
- NPN 用指数模型并考虑饱和。
- 红色 LED 用 Shockley 拟合（10 mA 时约 2.0 V）。

运行的命令是 logs #025（初扫）、#026 和 #027（第二轮扫描）。最终选定的方案是 `I3`：RA 47 kΩ、RB 330 kΩ、积分 47 kΩ/22 µF、基极电阻 47 kΩ。

| hFE | VSYS (V) | 周期 (s) | LED 峰值 (mA) | LED 平均 (mA) | 上升 10→90 % (s) | 下降 90→10 % (s) | 每周期全暗 (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 3.3 | 4.9 | 2.77 | 1.28 | 1.13 | 0.67 | 1.51 |
| 100 | 4.2 | 4.9 | 3.71 | 1.77 | 1.12 | 0.73 | 1.35 |
| 200 | 3.3 | 4.9 | 5.50 | 2.53 | 1.13 | 0.66 | 1.47 |
| 200 | 3.7 | 4.9 | 6.34 | 2.97 | 1.12 | 0.69 | 1.39 |
| 200 | 4.2 | 4.9 | 7.38 | 3.51 | 1.12 | 0.72 | 1.31 |
| 350 | 3.3 | 4.9 | 8.84（饱和） | 4.28 | 0.88 | 0.63 | 1.45 |
| 350 | 4.2 | 4.9 | 12.87 | 6.10 | 1.12 | 0.72 | 1.29 |

---

## 4. 选型与 BOM

BOM 是客户端导出的（`outputs/BOM_LiPo-555-Breathing-LED.xlsx`），共 22 行、31 个器件，每一行都带立创编号，可追溯。下表由该 xlsx 直接生成：

| # | 位号 | 数量 | 值 | 型号 | 厂商 | 封装 | 立创编号 |
|---|---|---|---|---|---|---|---|
| 1 | C1,C2,C4,C6 | 4 | 10uF | CL21A106KAYNNNE | SAMSUNG(三星) | C0805 | C15850 |
| 2 | C3,C5 | 2 | 100nF | CC0603KRX7R9BB104 | YAGEO(国巨) | C0603 | C14663 |
| 3 | C7 | 1 | 10nF | 0603B103K500NT | FH(风华) | C0603 | C57112 |
| 4 | C8 | 1 | 22uF | CL21A226MAQNNNE | SAMSUNG(三星) | C0805 | C45783 |
| 5 | D1（红，CHRG） | 1 | — | KT-0603R | KENTO | LED-SMD_L1.6-W0.8-R-RD | C2286 |
| 6 | D2（绿，STDBY） | 1 | — | 19-217/GHC-YR1S2/3T | EVERLIGHT(亿光) | LED0603-RD | C72043 |
| 7 | D3（红，呼吸灯） | 1 | — | NCD0805R1 | 国星光电 | LED0805-RD | C84256 |
| 8 | J1 | 1 | — | TYPE-C 6PIN | SHOU HAN(首韩) | USB-SMD_TYPE-C-6PIN | C7507406 |
| 9 | J2 | 1 | — | S2B-PH-SM4-TB(LF)(SN) | JST | CONN-SMD_P2.00_S2B-PH-SM4-TB-LF-SN | C295747 |
| 10 | Q1 | 1 | — | FS8205A | FORTUNE(富晶) | TSSOP-8_L4.4-W3.0-P0.65-LS6.4-BL-2 | C16052 |
| 11 | Q2 | 1 | — | S8050 J3Y(RANGE:200-350) | CJ(江苏长电/长晶) | SOT-23-3_L3.0-W1.7-P0.95-LS2.9-BR | C2146 |
| 12 | R1,R2 | 2 | 5.1kΩ | 0603WAF5101T5E | UNI-ROYAL(厚声) | R0603 | C23186 |
| 13 | R3 | 1 | 3.9kΩ | 0603WAF3901T5E | UNI-ROYAL(厚声) | R0603 | C23018 |
| 14 | R4,R5,R7 | 3 | 1kΩ | 0603WAF1001T5E | UNI-ROYAL(厚声) | R0603 | C21190 |
| 15 | R6 | 1 | 100Ω | 0603WAF1000T5E | UNI-ROYAL(厚声) | R0603 | C22775 |
| 16 | R8,R10,R11 | 3 | 47kΩ | 0603WAF4702T5E | UNI-ROYAL(厚声) | R0603 | C25819 |
| 17 | R9 | 1 | 330kΩ | 0603WAF3303T5E | UNI-ROYAL(厚声) | R0603 | C23137 |
| 18 | R12 | 1 | 150Ω | 0603WAF1500T5E | UNI-ROYAL(厚声) | R0603 | C22808 |
| 19 | SW1 | 1 | — | SK12D07VG4 | SHOU HAN(首韩) | SW-TH_SK12D07VG4 | C393937 |
| 20 | U1 | 1 | — | TP4056-42-ESOP8 | TOPPOWER(南京拓微) | ESOP-8_L4.9-W3.9-P1.27-LS6.0-BL-EP | C16581 |
| 21 | U2 | 1 | — | DW01A | PUOLOP(迪浦) | SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL | C351410 |
| 22 | U3 | 1 | — | LMC555CMX/NOPB | TI(德州仪器) | SOIC-8_L4.9-W3.9-P1.27-LS6.0-BL | C90760 |

关键选型说明：

- **U1 TP4056-42-ESOP8**：带散热焊盘，电流可编程，用料普遍。
- **U2/Q1 DW01A + FS8205A**：单节锂电保护的标准组合。
- **U3 LMC555**：理由见 §2.3 第 1 条。
- **J1**：6 脚仅充电型（VBUS、GND、CC1、CC2，加外壳脚）。也检索过 TYPE-C-31-M-12、TYPE-C-31-M-17 等多脚座（logs #017、#029），本设计没有 USB 数据需求，不需要。
- **J2**：PH2.0 是 LiPo 电池线最常见的接口。
- **SW1**：直插单刀双掷拨动开关。备选检索见 logs #021–#023。

库检索和解析记录：logs #007–#024、#029–#032，以及 [lib/](lib/) 下的 candidates/resolved JSON。

**成本：未完成。** 客户端库检索（skill 的 search/resolve）返回的数据里没有价格和库存，任务也没给预算，所以没有做成本与预算的比较。BOM 已带立创编号，可以直接在嘉立创或立创商城报价。

---

## 5. PCB

![PCB](review/build-v6-silk/pcb.png)

### 5.1 板子

- **层数与尺寸**：两层板，48.26 × 27.94 mm（1900 × 1100 mil）。Gerber 外形层实测为 48.260 × 27.940 mm（log #093）。板厚和铜厚没有指定，下单时按默认值。
- **元件面**：全部在顶层。
- **接口位置**：
  - J1 Type-C 在左边，插口正面对齐板边。
  - J2 电池座在右上，靠近上板边。
  - SW1 拨动开关在下板边，拨柄伸到板边。
- **功能分区**：
  - 充电块在左上。U1 散热焊盘下有 4 个导热过孔。
  - 保护块在右中。
  - 555 和驱动块在左下。

### 5.2 布线与铺铜

- **走线**：全部由 AI 在 [design/layout.py](design/layout.py) 的 `PCB_TRACKS` 中逐段写出，没有用自动布线。共 78 条折线（顶层 60 条、底层 18 条），写入后为 126 段。
- **线宽**：信号线 10 mil，电源线 12–20 mil，GND 12–20 mil。
- **过孔**：19 个，Ø 24/12 mil，全部是 GND（拼接过孔，加 U1 的导热过孔）。
- **铺铜**：顶层、底层都铺 GND，边界离板边 20 mil。铺铜由客户端 `rebuildAllCopperRegions` 填充：顶层 67 块、底层 17 块（log #078）。

### 5.3 丝印

31 个位号全部正向、紧邻所属器件，位置写在 `layout.py` 的 `PCB_SILK` 中。`tools/silk_check.py --from-file` 检查结果：没有位号压在焊盘或过孔上，没有与其他位号或其他器件外框重叠（log #090）。

### 5.4 为用例 3 预留的空白区

以下两块区域内没有器件、走线、过孔或丝印位号，只有 GND 铺铜。

确认方法：`tools/spare_area.py` 把每段走线（按线宽外扩）、过孔、焊盘、器件外框和位号文字框，共 306 个对象，逐一与这两块区域比对，结果都是 EMPTY（log #094）。

- x 1600–1880 mil × y 20–1080 mil：右侧整条，约 7.1 × 26.9 mm。
- x 1500–1880 mil × y 300–715 mil：约 9.7 × 10.5 mm。

用例 3 在这里加器件后，需要重新铺铜（`tools/pour_gnd.js`）。

---

## 6. 校验结果（最终状态：完成所有构建后步骤之后）

| 检查 | 工具 | 结果 | 证据 |
| --- | --- | --- | --- |
| 原理图 ERC | eprj3 `erc.js` | 0 错误 / 0 警告 | log #069 |
| 原理图版面 | eprj3 `lint-layout.js` | 100/100，0 错误 / 0 警告 | log #070 |
| 原理图整理前后网表 | 客户端网表 ×2 + `tools/netdiff.py` | 93 引脚 / 25 网络，差异 0 | logs #064、#066、#067 |
| 设计 ↔ 原理图 ↔ PCB | eprj3 `netcheck.js --design` | 一致（93 引脚 ↔ 99 焊盘） | log #086 |
| 设计审计 | eprj3 `netlist.js --audit` | 31 个器件与构建一致；netcheck OK；mechanical OK | log #071 |
| 客户端原理图 DRC | `eda.js sch-drc` | passed：0 fatal / 0 error / 1 warn（ATTRMATCHCODE，涉及 C3、C5、C7） | log #073 |
| 客户端 PCB DRC（以此为准） | `tools/pcb_drc.js`（`pcb_Drc.checkDetailed`），规则集 “JLCPCB Capability(Two Layers Board)” | **passed，0 违规** | log #079（铺铜后）、log #084（丝印调整后） |
| 本地 PCB DRC（AABB 近似） | eprj3 `drc.js` | 0 错误 / 6 警告，82/100。6 条都是 D010 槽孔环宽误报，见 §8 | log #085 |
| 丝印 | `tools/silk_check.py --from-file` | 31 个位号正向；0 处压焊盘、过孔、位号或他件外框 | log #090 |
| 生产文件 | `tools/export.js` + `tools/save_exports.py` | 见下 | logs #088、#093 |

生产文件明细：

- **Gerber**：14 个文件，含 GTL/GBL/GTO/GBO/GTS/GBS/GTP/GKO/GDL/GDD、PTH 与过孔钻孔、飞针文件。外形 48.26 × 27.94 mm。钻孔为 19 个 0.3048 mm 过孔，加 9 个插件孔：J1 的 4 个槽孔（0.50 mm）、SW1 的 2 个槽孔（0.80 mm）和 3 个 0.914 mm 圆孔。
- **BOM**：22 行，31 件。
- **坐标文件**：31 行。J1 和 SW1 有直插脚，标为非 SMD。

**DFM** 以客户端 DRC 使用的嘉立创两层板工艺规则集为准。嘉立创下单系统里的 DFM 分析没有运行。

[reports/project-report.md](reports/project-report.md) 的门禁表取自 `reports/build-v5.json`（lint 88、DRC 78）。那是**构建时刻**的数值，在原理图整理、铺铜和丝印调整之前，最终数值以上表为准。

---

## 7. 未验证 / 未完成

- **实物**：未打样、未焊接、未上电。充电电流、呼吸周期、亮度和保护阈值都是计算值或仿真值。
- **仿真**：只做了自写的行为模型，不是 SPICE，也没有温度或容差蒙特卡洛。周期会受 C6 的 X5R MLCC 直流偏压、温漂和 ±10 % 容差影响，偏差估计可达 ±30 %。对呼吸灯来说可以接受，但没有验证。
- **成本**：见 §4。
- **机械与装配**：没有做 3D 检查。J1 插口朝向板边、J2 开口朝向上板边，都只是由封装焊盘布局推断，没有核对 3D 模型或装配空间。
- **标识**：
  - SW1 哪个拨位是 ON 没有验证，丝印也没有标 ON。
  - J2 极性：1 脚 = VBAT(+)，2 脚 = BAT−。丝印上没有额外加 +/− 标记。
  - 市售 PH2.0 电池线的极性不统一，接电池前必须核对。
- **Gerber**：只解析了文件结构、外形和钻孔数，没有用独立的 Gerber 查看器目检。
- **电气分析**：没有做 SI/PI、热仿真或 EMC。
- **器件标准化**：客户端的「器件标准化」没有运行，所以 ATTRMATCHCODE 警告还在。

---

## 8. 已知限制，以及本次发现的 Skill/客户端问题

1. **构建后步骤不在 `design.json` 里。** 原理图整理、GND 铺铜和丝印位置都是构建后在客户端执行的。`build.js --force` 重建会把它们全部丢掉，之后必须按 §9 的顺序重做。
2. **`eda.js pour` 的边界锚点疑似有误。** 它按 `['R', minX, minY, w, h]` 生成边界，但在 lceda-pro 4.1.126 中，`R` 多边形以 min-x/**max-y** 为锚点、向 −y 方向延伸（log #077 用板框实测）。
   - 本次调用时，我传给 `--outline` 的 Y 坐标也取了负号（`20,-1080,1880,-20`），这是我的输入错误。两者叠加，边界落到板外，填充为空（logs #074–#076）。
   - 输入正确时 `eda.js pour` 的表现，没有单独验证过。
   - 改用 `tools/pour_gnd.js` 显式给出边界后正常（log #078）。
3. **客户端会强制显示导线上的网络名。** 重新加载后网络名文字一律显示，hideLabel 不能持久保存（logs #040–#042）。
   - 互不相连的导线组之间只靠同名网络连通，所以去掉名字会拆散网络。
   - 第 2 版整理就因此把 29 个引脚拆到了自动命名的网络上，是网表对比发现的（logs #048–#050）。
   - 现在的做法是 `tools/sch_polish.py` 第 3 版：用画布 API 把导线并进已有的导线组。整理前后网表差异为 0（log #067）。
4. **`build.js --geometry` 的符号框上下颠倒。** 对不对称的符号（U1、SW1、D1–D3），它给出的符号框是 Y 镜像的，导致位号被放进了器件体内。已在 `layout.py` 的 `SCH_ATTR` 中改正。
5. **PCB 位号跟着封装一起旋转。** 构建后旋转 180° 的器件，位号会倒置。由 `tools/silk_check.py` + `tools/silk_fix.gen.js` 统一改成正向（logs #083、#090）。
6. **本地 DRC D010 对槽孔误报。** 它拿槽长去比焊盘宽。按长轴对齐计算，J1 的实际环宽约 0.25 mm，SW1 约 0.30 mm。客户端 DRC 结果为 0 违规。
7. **netcheck 必须带 `--design`。** 不带时它不知道哪些脚是 NC，会报 7 个假不一致（log #057）；带上后通过（log #061）。
8. **eprj3 布局只支持顶层贴装。** 走线只能是正交或折线，没有泪滴。
9. **设计取舍：** TP4056 的 TEMP 接地（没有电池温度保护）；没有电池反接保护。

非零退出的命令：

- **#040**：我写的探针脚本出现 TypeError，在 #041 修正。
- **#057**：netcheck 没带 `--design`，见第 7 条。
- **#075**：我的脚本重复声明了 `pcbs`，出现 SyntaxError，在 #076 修正。

其余命令的退出码都是 0。

---

## 9. 复现步骤

以下命令都在 `~/.claude/skills/easyeda-eprj3` 下执行，`<RUN>` 指本目录。日志里的每一行都是实际执行过的完整命令。

```bash
python <RUN>/design/layout.py                                   # 由显式几何生成 design.json
node scripts/build.js --design <RUN>/design/design.json --dir <RUN>/project --force --report <RUN>/reports/build-v5.json   # log #063
# 构建后步骤（顺序不能变）
python <RUN>/tools/sch_polish.py                                # 生成 tools/sch_polish.gen.js（发现文字碰撞时退出码为 1）
node scripts/eda.js run --dir <RUN>/project --file <RUN>/tools/sch_polish.gen.js --timeout 300000          # log #065
node scripts/eda.js run --dir <RUN>/project --file <RUN>/tools/pour_gnd.js --pcb --args '{"inset":20}'      # log #078
python <RUN>/tools/silk_check.py                                # 生成 tools/silk_fix.gen.js
node scripts/eda.js run --dir <RUN>/project --file <RUN>/tools/silk_fix.gen.js --pcb                        # log #083
# 检查
node scripts/erc.js --dir <RUN>/project --design <RUN>/design/design.json
node scripts/lint-layout.js --dir <RUN>/project
node scripts/netcheck.js --dir <RUN>/project --design <RUN>/design/design.json
node scripts/drc.js --dir <RUN>/project --design <RUN>/design/design.json
node scripts/eda.js sch-drc --dir <RUN>/project
node scripts/eda.js run --dir <RUN>/project --file <RUN>/tools/pcb_drc.js --pcb
python <RUN>/tools/silk_check.py --from-file
# 生产文件
node scripts/eda.js run --dir <RUN>/project --file <RUN>/tools/export.js --pcb > export.log
python <RUN>/tools/save_exports.py export.log <RUN>/outputs
node scripts/report.js --dir <RUN>/project --design <RUN>/design/design.json --report <RUN>/reports/build-v5.json --out <RUN>/reports/project-report.md
```

`tools/rl.sh <标签> <命令…>` 会把命令、工作目录、完整输出和退出码写进 `logs/NNN-<标签>.txt`，并在 [logs/index.md](logs/index.md) 追加一行。

经它记录的有：环境探测、器件检索、仿真、构建，所有客户端操作（整理、铺铜、丝印、DRC、截图、导出），以及各项检查。没有逐条记日志的是：

- 本地生成脚本：`layout.py`、`sch_polish.py`、`silk_check.py` 的规划模式。它们的输出就是被记录命令的输入文件。
- API 文档查询：`lceda-pro doc api`。
- 临时的只读核对脚本，以及改动前的文件备份（`cp`）。

---

## 10. 目录结构

| 目录 | 内容 |
| --- | --- |
| `project/` | 嘉立创EDA `.eprj3` 文件夹工程（原理图 `sch/Schematic1/P1.esch2`，PCB `pcb/PCB1.epcb2`） |
| `design/` | `layout.py`（全部原理图/PCB 几何与丝印位置）、`design.json`、`geometry-v*.json`（器件引脚/焊盘几何）、`sim_breathing.js` 及扫描结果 |
| `lib/` | 器件检索候选与解析结果 |
| `outputs/` | Gerber zip、BOM xlsx、坐标 xlsx |
| `reports/` | 各版本 `build-v*.json` 门禁结果、`project-report.md` |
| `review/` | 各版本截图、网表、审计结果，以及改动前的备份（`*.pre-polish`、`PCB1.epcb2.pre-silk`） |
| `tools/` | 本次编写的辅助脚本（原理图整理、铺铜、丝印、DRC、导出、网表对比、命令记录） |
| `logs/` | 每条命令的完整输出与 `index.md` |

---

## 11. 对照仓库 `ACCEPTANCE.md`

本节只报告本次运行（用例 1），没有修改 `ACCEPTANCE.md`。

| 验收项 | 本次结果 | 证据 |
| --- | --- | --- |
| 需求结构化 | 已完成：提取了指标与约束，识别并处理了 7 项冲突或风险 | §2 |
| 选型与成本 | 选型完成，BOM 可追溯（31/31 带立创编号）。**成本与预算比较未完成**（没有价格数据和预算） | §4 |
| 工程生成 | 已完成：可在客户端编辑的原理图与两层 PCB，布线和铺铜都完成 | `project/`、§5 |
| 工程校验 | ERC、客户端原理图/PCB DRC、DFM（嘉立创两层板工艺规则集）、网表一致性和关键指标均已报告；未做实物与 3D 校验 | §3、§6、§7 |
| 用例 1 | 设计和生产文件已完成；**未打样、未实测** | 全文 |
| 用例 3 | 本次未实现，只预留了板面（已验证为空，log #094） | §5.4 |
| 模型兼容 | 已记录：实际模型 claude-opus-5-5（Fable 5.2 因用量额度未执行），客户端与 skill 版本、全部命令和结果 | §1、`logs/` |
