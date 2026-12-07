# 运行记录：用例 1 —— 锂电池供电的 555 呼吸灯板（Type-C 充电）

本文件只记录实际发生的事。每条命令的完整输出和退出码都在 [logs/](logs/) 中，索引是 [logs/index.md](logs/index.md)（#001–#094）。设计细节的展开说明见 [README.md](README.md)。

---

## 1. 模型、客户端、日期

| 项 | 实际情况 |
| --- | --- |
| 预定模型 | Anthropic Claude Fable 5.2（`claude-fable-5-2`）。账户需要额外用量额度，因此没有执行 |
| 目录名 | 本目录原名 `2026-12-06_fable-5.2_555`，2026-12-07 改为 `2026-12-06_opus-5.5_555`，以反映实际执行的模型。`logs/`、`reports/`、`review/` 里的绝对路径是运行当时的原始输出，仍是旧目录名，未作改动 |
| **实际执行模型** | **Anthropic Claude Opus 5.5（`claude-opus-5-5`）** |
| 说明 | 会话记录显示，任务于 2026-12-07 02:20 UTC 下发给 Fable 5.2。Fable 5.2 没有产生任何回复或命令，02:24:04 UTC 停止，提示 “Fable 5.2 now requires usage credits”。用户随后执行 `/model opus`（02:24:09 UTC），之后的全部工作（logs #001–#094）都由 claude-opus-5-5 完成。会话记录里 778 条助手消息全部标记为 `claude-opus-5-5`。**因此本次运行不能作为 Fable 5.2 的兼容性结果。** |
| 中断 | 04:38 UTC 触发 5 小时用量上限，之后续接。上下文被压缩续接过几次。 |
| EDA 客户端 | 嘉立创EDA专业版 `lceda-pro` 4.1.126.e878aa07（build v41.2.1-jlc-sa-win-x64.6），安装在 `D:/立创EDA/lceda-pro/lceda-pro.exe`，运行模式 ONLINE，CLI 与 bridge 版本一致（logs #001–#004） |
| Skill | `easyeda-cli`（SKILL.md 未标版本号）；`easyeda-eprj3` v2.2.11。两者都没有修改。 |
| 本地环境 | Windows 11，Git Bash；Node v24.18.0；Python 3.10.11（openpyxl 3.1.5） |
| 日期 | 本地时间 2026-12-06 18:32 至 2026-12-07 03:12（UTC−8），即 2026-12-07 02:32–11:12 UTC（log #001 的 detectedAt 为 02:32:45Z） |

---

## 2. 设计决策

### 2.1 电路方案

```
USB-C(J1, CC 5.1k×2) ─VBUS─> TP4056(U1, 4.2V CC/CV, PROG 3.9k) ─VBAT─┬─> J2 电池(PH2.0)
                                  CHRG→D1 红 / STDBY→D2 绿            │   DW01A(U2)+FS8205A(Q1) 在电池负极侧保护
                                                                       └─> SW1 拨动开关 ─VSYS─> LMC555(U3) 无稳态
                                                                                              OUT → 47k/22µF 积分 → 47k → S8050(Q2) → D3 红 LED + 150Ω
```

| 决策 | 理由 |
| --- | --- |
| 用 CMOS 的 LMC555，不用 NE555 | NE555 要求 VCC ≥ 4.5 V，电池只有 3.0–4.2 V；LMC555 可在 1.5–15 V 工作 |
| 呼吸效果 = 555 方波 + RC 积分 + NPN 低边驱动 | 只用 555 和无源件就能得到缓升缓降，不需要 MCU 或 PWM |
| Type-C 只做 sink（CC1/CC2 各接 5.1 kΩ 下拉），选 6 脚仅充电座 | 只充电，不需要 D+/D− 或 PD；默认 USB 电流（500 mA）够 300 mA 充电用 |
| 充电电流设为约 300 mA | 不超过默认 USB 电流，对 ≥ 300 mAh 的电芯不超过 1C |
| 增加 DW01A + FS8205A 电池保护 | 用的是裸电芯，需要过充、过放、过流和短路保护 |
| TP4056 的 TEMP 脚接地 | 两线电池没有 NTC，因此关闭了温度检测 |
| 板框自定为 1900 × 1100 mil（48.26 × 27.94 mm），两层，元件全在顶层 | 任务没给尺寸；右侧留出空白给用例 3 |

### 2.2 主要器件

完整 22 行 BOM 见 [outputs/BOM_LiPo-555-Breathing-LED.xlsx](outputs/BOM_LiPo-555-Breathing-LED.xlsx)，也转录在 README §4。

| 位号 | 型号 | 立创编号 | 作用 |
| --- | --- | --- | --- |
| U1 | TP4056-42-ESOP8 | C16581 | 线性锂电充电 |
| U2 | DW01A | C351410 | 电池保护控制 |
| Q1 | FS8205A | C16052 | 保护用双 N-MOS |
| U3 | LMC555CMX/NOPB | C90760 | CMOS 555 |
| Q2 | S8050 J3Y（hFE 200–350） | C2146 | LED 驱动 NPN |
| J1 | TYPE-C 6PIN | C7507406 | Type-C 充电座 |
| J2 | JST S2B-PH-SM4-TB(LF)(SN) | C295747 | 电池座 |
| SW1 | SK12D07VG4 | C393937 | 电源拨动开关 |
| D1 / D2 / D3 | KT-0603R / 19-217/GHC-YR1S2/3T / NCD0805R1 | C2286 / C72043 / C84256 | 充电中（红）/ 充满（绿）/ 呼吸灯（红） |
| R3 | 3.9 kΩ 0603 | C23018 | TP4056 的 PROG 电阻 |
| R8 / R9 | 47 kΩ / 330 kΩ 0603 | C25819 / C23137 | 555 的 RA / RB |
| C6 | 10 µF 0805 | C15850 | 555 定时电容 CT |
| R10 / C8 / R11 | 47 kΩ / 22 µF / 47 kΩ | C25819 / C45783 / C25819 | 积分电阻、积分电容、基极电阻 |
| R12 | 150 Ω 0603 | C22808 | LED 限流 |

### 2.3 关键参数计算

以下是计算值或仿真值，**均未实测**。

| 参数 | 计算 | 结果 |
| --- | --- | --- |
| 555 高电平时间 | 0.693 · (R8 + R9) · C6 = 0.693 × 377 kΩ × 10 µF | 2.61 s |
| 555 低电平时间 | 0.693 · R9 · C6 = 0.693 × 330 kΩ × 10 µF | 2.29 s |
| 555 周期 / 频率 | T = 0.693 · (R8 + 2·R9) · C6 | **4.90 s / 0.204 Hz** |
| 555 占空比 | (R8 + R9) / (R8 + 2·R9) = 377/707 | **53.3 %** |
| 充电电流 | TP4056：I = 1200 V / R_PROG = 1200 / 3900 | **≈ 0.31 A**；终止电流 C/10 ≈ 31 mA |
| 指示灯电流 | (5 V − Vf，假设约 2 V) / 1 kΩ | ≈ 3 mA |
| 呼吸灯 D3 电流上限 | (VSYS − Vf − Vce(sat)) / 150 Ω | 8.8–14.4 mA（VSYS 3.3–4.2 V） |
| 呼吸灯 D3 电流（仿真） | `design/sim_breathing.js` 行为模型，扫 hFE 100/200/350 × VSYS 3.3/3.7/4.2 V | 峰值 2.8–12.9 mA，平均 1.3–6.1 mA；仿真周期 4.9 s；上升约 1.1 s，下降约 0.7 s |
| 积分时间常数 | R10 · C8 = 47 kΩ × 22 µF | ≈ 1.0 s |
| TP4056 最坏功耗 | (5 − 3.0) V × 0.31 A | ≈ 0.6 W |
| 续航 | 平均电流 ≈ D3 1.3–6.1 mA + LMC555 约 0.1 mA。电池容量任务未给，**假设 500 mAh** | 约 80–360 h（估算） |

仿真使用的是自写的行为级模型（比较器阈值、NPN 指数模型加饱和、LED Shockley 拟合），**不是 SPICE**。运行记录见 logs #025–#027。

---

## 3. 实际执行过的命令

### 3.1 记录在 logs/ 中的命令（经 `tools/rl.sh` 执行）

除注明外，命令都在 `~/.claude/skills/easyeda-eprj3` 下执行；`<P>` 表示 `<RUN>/project`。

| logs | 命令 | 结果 |
| --- | --- | --- |
| #001 | `bash ~/.claude/skills/easyeda-cli/scripts/detect-easyeda-cli.sh --doctor` | 检测到 lceda-pro 4.1.126 |
| #002–#005 | `lceda-pro --help` / `doctor` / `mode query` / `session list` | connected；ONLINE |
| #006 | `node scripts/eda.js doctor` | 正常 |
| #007–#019、#021–#023、#029–#031 | `node scripts/eda.js search --q <关键词> --limit 10`：客户端库器件检索（TP4056、DW01A、FS8205A、TLC555、LMC555、ICM7555、S8050、Type-C、PH2.0、拨动开关等） | 均成功 |
| #020、#024、#032 | `node scripts/eda.js pins --batch lib/candidates-N.json --out lib/resolved-N.json`：解析候选器件的符号、封装和引脚 | 结果在 `lib/resolved-*.json` |
| #025–#027 | `node sim_breathing.js`、`--sweep2`（cwd=`design/`） | 选定方案 I3 |
| #028、#033 | `node scripts/build.js --design … --dir <P> --geometry` | 得到引脚和焊盘几何 |
| #034、#035 | `build.js … --plan`（原理图、PCB 预检） | 通过 |
| #036、#037、#046 | `doctor` / `session list` | 正常 |
| #038、#043、#047、#053、#063 | `build.js … --report reports/build-vN.json`（v1–v5，v5 用了 `--force`） | 最终采用 v5 |
| #039、#045、#062、#072 | `eda.js screenshot` | 生成原理图截图 |
| #040–#042 | `eda.js run --file tools/probe_hide_label.js` | 确认网络名隐藏不能持久保存。#040 失败（见 §5） |
| #044、#049、#055、#065 | `eda.js run --file tools/sch_polish.gen.js`（原理图文字整理 v1–v4） | #049 的版本拆散了网络（见 §5）；#065 为最终版 |
| #048、#050、#052、#054、#056、#064、#066 | `eda.js netlist --out …` | 导出客户端网表 |
| #051 | `eda.js run --file tools/probe_merge.js` | 验证画布 API 能把导线并入已有导线组 |
| #057、#061、#068、#081、#086 | `netcheck.js --dir <P> [--design …]` | #057 未带 `--design`，失败；其余通过 |
| #058、#069 | `erc.js --dir <P> --design …` | 0 错误 / 0 警告 |
| #059、#070 | `lint-layout.js --dir <P>` | 100/100 |
| #060、#071 | `netlist.js --dir <P> --design … --audit` | 通过 |
| #067 | `python tools/netdiff.py …`（cwd=`<RUN>`） | 差异 0 |
| #073 | `eda.js sch-drc --dir <P>` | passed，1 个警告 |
| #074 | `eda.js pour --net GND --outline 20,-1080,1880,-20 --layers 1,2`（skill 自带铺铜） | 生成了边界，但 `filled: false`。我传入的 Y 坐标取了负号，这是我的输入错误，见 §5.2 |
| #075、#076 | `eda.js run --file tools/pour_fill.js --pcb` | #075 失败（见 §5）；#076 填充仍为空 |
| #077 | `eda.js run --file tools/probe_coords.js --pcb` | 查明 `R` 多边形的锚点问题 |
| #078 | `eda.js run --file tools/pour_gnd.js --pcb --args '{"inset":20}'` | 双面 GND 铺铜成功：顶层 67 块，底层 17 块 |
| #079、#084 | `eda.js run --file tools/pcb_drc.js --pcb` | 客户端 PCB DRC 0 违规 |
| #080、#085 | `drc.js --dir <P> --design …` | 0 错误 / 6 警告 |
| #082、#087 | `eda.js screenshot --doc pcb` | 生成 PCB 截图 |
| #083 | `eda.js run --file tools/silk_fix.gen.js --pcb` | 31/31 个位号已移动并保存 |
| #088 | `eda.js run --file tools/export.js --pcb` | 导出 Gerber、BOM、坐标文件 |
| #089 | `report.js --dir <P> --design … --report reports/build-v5.json --out reports/project-report.md` | 生成工程报告 |
| #090 | `python tools/silk_check.py --from-file` | 0 处问题 |
| #091、#093 | `python tools/save_exports.py logs/088-export-manufacturing.txt outputs` | 文件已落盘并核对 |
| #092 | `lceda-pro session list` | CLI 自建会话全部为 closed |
| #094 | `python tools/spare_area.py` | 用例 3 预留区为空 |

### 3.2 执行了但没有单独记日志的命令

- `python design/layout.py`：多次运行，用来重新生成 `design.json`。
- `python tools/sch_polish.py` 和 `python tools/silk_check.py`（规划模式）：生成 `*.gen.js`，它们的产物被记录在案的命令使用。
- `lceda-pro doc api --class-name …`：查 API 签名，例如 `PCB_ManufactureData`。
- 临时的只读核对脚本：解析 `.epcb2`、读 BOM、核对引脚极性、核对 Gerber 外形等。
- 修改前的备份：`cp project/pcb/PCB1.epcb2 review/build-v5/PCB1.epcb2.pre-silk`。原理图的 `*.pre-polish` 备份是前几轮会话做的。

### 3.3 产出文件

| 路径 | 内容 |
| --- | --- |
| `project/LiPo-555-Breathing-LED.eprj3`、`project/sch/Schematic1/P1.esch2`、`project/pcb/PCB1.epcb2` | 嘉立创EDA 工程（原理图 + PCB） |
| `outputs/Gerber_LiPo-555-Breathing-LED.zip` | Gerber，14 个文件 |
| `outputs/BOM_LiPo-555-Breathing-LED.xlsx` | BOM |
| `outputs/PickAndPlace_LiPo-555-Breathing-LED.xlsx` | 坐标文件 |
| `design/layout.py`、`design/design.json` | 显式给出的原理图和 PCB 几何（含 `PCB_SILK` 丝印位置） |
| `design/geometry-v1.json`、`geometry-v2.json`、`geometry-v2-summary.txt` | 器件引脚和焊盘几何 |
| `design/sim_breathing.js`、`sim_breathing_sweep1.json`、`sim_breathing_sweep2.json` | 呼吸效果仿真脚本和结果 |
| `lib/candidates-*.json`、`lib/resolved-*.json` | 器件检索和解析结果 |
| `reports/build-v1.json` … `build-v5.json`、`reports/project-report.md` | 构建门禁结果、skill 生成的报告 |
| `review/build-v1/` … `build-v5/`、`review/build-v6-silk/` | 截图（最终版为 `build-v5/P1.png`、`build-v6-silk/pcb.png`）、网表、审计结果、DRC 输出、改动前备份 |
| `review/sch-polish-plan.json`、`pcb-drc-client-1.json`、`design-before-rename.json` | 整理计划、客户端 DRC 原始结果、改名前的设计备份 |
| `tools/*.py`、`tools/*.js`、`tools/rl.sh` | 本次编写的辅助脚本 |
| `logs/NNN-*.txt`、`logs/index.md` | 命令记录 |
| `README.md`、`RUN.md` | 说明文档、本运行记录 |

---

## 4. 检查结果

以下都是最终状态（完成原理图整理、铺铜和丝印调整之后）的实际结果。

| 检查 | 实际结果 | 证据 |
| --- | --- | --- |
| ERC（eprj3 `erc.js`） | `ERC OK (0 errors, 0 warning(s))` | log #069 |
| 原理图版面（`lint-layout.js`） | `layout score 100/100 (0 error(s), 0 warning(s))` | log #070 |
| 网表比对：原理图整理前后（客户端网表） | `pins: 93 vs 93; nets: 25 vs 25; differences: 0` | logs #064、#066、#067 |
| 网表比对：原理图 ↔ PCB（`netcheck.js --design`） | `netcheck: OK — schematic and PCB netlists match (93 pins ↔ 99 pads)` | log #086（丝印调整后），以及 #068、#081 |
| 网表比对：设计 ↔ 构建（`netlist.js --audit`） | `spec 31 parts / matches built · netcheck OK · mechanical OK` | log #071 |
| 本地 DRC（`drc.js`，AABB 近似） | `drc score 82/100 (0 error(s), 6 warning(s))`。6 条都是 D010：J1.1–J1.4、SW1.4、SW1.5 的环宽为 −3.9 mil | log #085 |
| 客户端原理图 DRC | `passed: true`，fatal 0 / error 0 / warn 1（ATTRMATCHCODE，涉及 C3、C5、C7） | log #073 |
| 客户端 PCB DRC（规则集 “JLCPCB Capability(Two Layers Board)”） | `passed: true`，`state: passed`，`totalCount: 0` | log #079（铺铜后）、log #084（丝印调整后） |
| 丝印 | 31 个位号全部正向；0 处压焊盘、过孔、其他位号或他件外框 | log #090 |
| 生产文件 | Gerber 外形 48.260 × 27.940 mm；钻孔为 19 个 0.3048 mm 过孔，加 9 个插件孔（含 6 个槽孔）；BOM 22 行 31 件；坐标文件 31 行 | log #093 |

关于这些结果的说明：

- **D010 的 6 个警告**：我判断是本地检查对槽孔的误报，它拿槽长去比焊盘宽。客户端 DRC 对同一批焊盘没有报错。**这个判断没有经过其他工具验证。**
- **构建时刻的数值**：`reports/project-report.md` 门禁表里的 lint 88、DRC 78 取自 `build-v5.json`，是原理图整理和铺铜之前的数值，不是最终结果。

---

## 5. 未完成、失败、需要人工介入的地方，以及工具链的缺口

### 5.1 未完成或没有验证

- 没有打样、焊接、上电。§2.3 的所有数值都没有实测。
- 没有做 SPICE 仿真、容差或温度分析，也没有做热仿真、SI/PI、EMC。
- 没有做成本与预算的比较：工具链返回的数据里没有价格，任务也没给预算。
- 没有做 3D 和装配检查。J1、J2 的插口朝向，以及 SW1 拨柄伸出板边，都只是根据封装焊盘位置推断的。
- 没有用独立的 Gerber 查看器目检，只解析了文件结构、外形和钻孔数。
- 没有运行嘉立创下单系统的 DFM 分析。DFM 只依据客户端 DRC 的工艺规则集。
- 用例 3（低电量提示）没有实现，只预留了板面。

### 5.2 失败过的步骤（都已处理）

| 步骤 | 现象 | 处理 |
| --- | --- | --- |
| Fable 5.2 | 因 usage credits 停止，没有执行任何操作 | 用户切换到 claude-opus-5-5 |
| log #040 | 我写的探针脚本报 TypeError（`reading 'wid'`） | 在 #041 修正 |
| logs #049–#050，原理图整理第 2 版 | 去掉导线名字后，29 个引脚被拆到客户端自动命名的网络上。由整理前后的网表对比发现 | 改用第 3 版方案（画布 API 并入导线组），重新构建，最终网表差异为 0（#067） |
| log #057 | netcheck 没带 `--design`，报 7 个不一致 | 带上 `--design` 后通过（#061） |
| logs #074、#076 | 铺铜边界落在板外，填充为空。原因有两个：一是我给 `--outline` 传了取负的 Y 坐标（PCB 坐标是 Y 向上，板子在 y 0–1100）；二是 `eda.js pour` 以 minY 作为 `R` 多边形的锚点，而客户端以 maxY 为锚点（#077 查明） | 改用自写的 `tools/pour_gnd.js`，显式给出 `R` 边界（#078） |
| log #075 | 我的脚本重复声明了 `pcbs`，报 SyntaxError | 在 #076 修正 |
| 运行过程中 | 触发 5 小时用量上限 | 之后续接 |

### 5.3 需要人工介入

- **ATTRMATCHCODE 警告**：需要在客户端 GUI 里对 C3、C5、C7 执行「器件标准化」。没有做。
- **SW1 的 ON 方向**：哪个拨位是 ON 未确认，丝印也没有标。
- **电池极性**：J2 的 1 脚 = VBAT(+)，2 脚 = BAT−，丝印没有标 +/−。市售 PH2.0 电池线的极性不统一，接电池前必须人工核对。板上没有防反接保护。
- **电池容量**：要求 ≥ 300 mAh。电芯更小时需要加大 R3。
- 下单、报价、打样和实测，都需要人来做。

### 5.4 我认为现有工具链还缺的

1. **价格和库存数据**：检索和解析结果里没有，所以做不了成本比较。
2. **`eda.js pour` 的锚点疑似错误**：它按 `['R', minX, minY, w, h]` 生成边界，而客户端 4.1.126 的 `R` 多边形以 min-x/max-y 为锚点（#077 用板框实测：板框为 `['R',0,1100,1900,1100]`）。不过本次调用时我自己的输入 Y 也取了负号，所以**没有单独验证过 `eda.js pour` 在输入正确时的表现**。另外，它也没有提示铺铜为空。
3. **原理图网络名无法隐藏**：客户端重新加载后会强制显示导线网络名，hideLabel 不能持久保存。去掉名字又会拆散网络。skill 的构建应该直接生成“一个网络一个标签”的连通结构。
4. **`--geometry` 的符号框上下颠倒**：对不对称符号，它给出的符号框是 Y 镜像的，导致位号被放进器件体内。
5. **PCB 丝印位号不受控**：构建不处理位号，位号会跟着器件旋转甚至倒置。`design.json` 需要支持丝印位置字段。
6. **构建后步骤会被重建清掉**：原理图整理、铺铜和丝印都不在 `design.json` 里，`--force` 重建后会全部丢失，需要手工重做。
7. **本地 D010 对槽孔误报**：需要按槽孔的长轴计算环宽。
8. **netcheck 不带 `--design` 会误报**：应该默认读取设计文件，或者给出明确提示。
9. **缺少电路级仿真**：没有 SPICE 接口。本次只能用自写的行为模型。
10. **缺少 3D/装配检查和 Gerber 渲染核对的命令。**
11. **只支持顶层贴装**；走线只能是正交或折线，没有泪滴。

---

## 6. 复现步骤

前提：

- Windows，装有 Git Bash、Node ≥ 24、Python 3.10，以及 openpyxl（仅 `save_exports.py` 列出 xlsx 内容时需要）。
- 嘉立创EDA专业版 4.1.126 已打开。
- 已安装 `easyeda-cli` 和 `easyeda-eprj3`（v2.2.11）两个 skill。
- 下文中 `RUN` 指本目录的绝对路径，路径一律用正斜杠。

```bash
RUN="<本目录绝对路径>"
cd ~/.claude/skills/easyeda-eprj3

# 0. 环境检查
bash ~/.claude/skills/easyeda-cli/scripts/detect-easyeda-cli.sh --doctor
lceda-pro mode query

# 1. 由显式几何生成 design.json，然后构建工程（会覆盖 project/）
python "$RUN/design/layout.py"
node scripts/build.js --design "$RUN/design/design.json" --dir "$RUN/project" --force --report "$RUN/reports/build-v5.json"

# 2. 构建后步骤，顺序不能变
python "$RUN/tools/sch_polish.py"                     # 必须在刚构建好的原理图上运行；发现文字碰撞时退出码为 1
node scripts/eda.js netlist --dir "$RUN/project" --out "$RUN/review/netlist-pre.json"     # 整理前先导出网表
node scripts/eda.js run --dir "$RUN/project" --file "$RUN/tools/sch_polish.gen.js" --timeout 300000
node scripts/eda.js netlist --dir "$RUN/project" --out "$RUN/review/netlist-post.json"
python "$RUN/tools/netdiff.py" "$RUN/review/netlist-pre.json" "$RUN/review/netlist-post.json"   # 必须是 differences: 0
node scripts/eda.js run --dir "$RUN/project" --file "$RUN/tools/pour_gnd.js" --pcb --args '{"inset":20}'
python "$RUN/tools/silk_check.py"                     # 生成 tools/silk_fix.gen.js
node scripts/eda.js run --dir "$RUN/project" --file "$RUN/tools/silk_fix.gen.js" --pcb

# 3. 检查
node scripts/erc.js --dir "$RUN/project" --design "$RUN/design/design.json"
node scripts/lint-layout.js --dir "$RUN/project"
node scripts/netcheck.js --dir "$RUN/project" --design "$RUN/design/design.json"
node scripts/netlist.js --dir "$RUN/project" --design "$RUN/design/design.json" --audit
node scripts/drc.js --dir "$RUN/project" --design "$RUN/design/design.json"
node scripts/eda.js sch-drc --dir "$RUN/project"
node scripts/eda.js run --dir "$RUN/project" --file "$RUN/tools/pcb_drc.js" --pcb
python "$RUN/tools/silk_check.py" --from-file
python "$RUN/tools/spare_area.py"

# 4. 生产文件与报告
node scripts/eda.js run --dir "$RUN/project" --file "$RUN/tools/export.js" --pcb > "$RUN/export.log"
python "$RUN/tools/save_exports.py" "$RUN/export.log" "$RUN/outputs"
node scripts/report.js --dir "$RUN/project" --design "$RUN/design/design.json" --report "$RUN/reports/build-v5.json" --out "$RUN/reports/project-report.md"
```

复现时要注意：

- **步骤 2 的网表导出路径不同**：本次实际把网表导出到了 `review/build-v5/`。上面用的是示例路径。
- **原样执行要日志**：给每条命令加上 `bash "$RUN/tools/rl.sh" <标签>` 前缀，即可得到和本次相同格式的日志。
- **会话管理**：`eda.js` 会自行打开 CLI 会话，并以 `--destroy` 关闭。不要关闭或中止用户自己打开的客户端窗口。
- **重建的代价**：`build.js --force` 会丢掉步骤 2 的全部结果，重建后必须把步骤 2 整个重做一遍。
