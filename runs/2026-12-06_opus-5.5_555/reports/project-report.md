# LiPo-555-Breathing-LED 工程报告

> 由 `scripts/report.js` 从 design.json 与已构建工程自动生成；"建议"一节可人工补充。

## 工程概述

| 项 | 值 |
| --- | --- |
| 工程名 | LiPo-555-Breathing-LED |
| 生成时间 | 2026-12-07T10:58:45.669Z |
| 源 | `design.json` |
| 板框 | 1900 × 1100 mil（AI 显式给定） |
| PCB 布局 | AI 显式布局 |
| 电源轨 | VBUS / VBAT / VSYS · 地 GND |
| 对外接口 | USB Type-C 充电口、JST PH2.0 电池座、拨动电源开关、充电/充满指示灯、呼吸灯 |
| 原理图页 | 1 |
| 器件 / 网络 / 引脚 | 31 / 25 / 99 |

## 功能描述

**功能定位**：单节锂电池供电的 555 呼吸灯：Type-C 5V 输入经 TP4056 线性充电（约 300mA），DW01A+FS8205A 电池保护，拨动开关控制，LMC555(CMOS) 无稳态振荡 + RC 积分 + NPN 驱动红色 LED 呼吸（周期约 4.9s）。

**电源**：输入电源为 **VBUS**（约 300 mA）；经 U1 · TP4056-42-ESOP8 把 VBUS 变为 VBAT、SW1 · SK12D07VG4 把 VBAT 变为 VSYS；可用电源轨：VBUS / VBAT / VSYS；GND 为公共地。本 skill 只做布局，铜皮在客户端完成。

**功能模块**：

- **USB-C INPUT**：5V sink-only Type-C receptacle, CC1/CC2 5.1k pull-down — J1（TYPE-C 6PIN）、R1（0603WAF5101T5E 5.1k）、R2（0603WAF5101T5E 5.1k）、C1（CL21A106KAYNNNE_C15850 10uF）
- **LI-ION CHARGER TP4056**：Linear CC/CV 4.2V, R3=3.9k -> ~300mA; CHRG red, STDBY green — U1（TP4056-42-ESOP8）、R3（0603WAF3901T5E 3.9k）、R4（0603WAF1001T5E 1k）、D1（KT-0603R RED）、R5（0603WAF1001T5E 1k）、D2（19-217/GHC-YR1S2/3T GREEN）、C2（CL21A106KAYNNNE_C15850 10uF）
- **BATTERY + PROTECTION**：1S cell via JST-PH 2P; DW01A + FS8205A (OV/UV/OC cut-off) — J2（S2B-PH-SM4-TB(LF)(SN)）、U2（DW01A_C351410）、Q1（FS8205A_C16052）、R6（0603WAF1000T5E 100R）、C3（CC0603KRX7R9BB104 100nF）、R7（0603WAF1001T5E 1k）
- **POWER SWITCH**：SPDT slide switch VBAT -> VSYS — SW1（SK12D07VG4）、C4（CL21A106KAYNNNE_C15850 10uF）
- **555 ASTABLE (CMOS)**：LMC555, Ra 47k Rb 330k Ct 10uF -> T ~4.9s — U3（LMC555CMX/NOPB）、C5（CC0603KRX7R9BB104 100nF）、R8（0603WAF4702T5E 47k）、R9（0603WAF3303T5E 330k）、C6（CL21A106KAYNNNE_C15850 10uF）、C7（0603B103K500NT 10nF）
- **BREATHING LED DRIVER**：RC integrator 47k/22uF + NPN sink, red LED 150R — R10（0603WAF4702T5E 47k）、C8（CL21A226MAQNNNE 22uF）、R11（0603WAF4702T5E 47k）、Q2（S8050 J3Y(RANGE:200-350)）、R12（0603WAF1500T5E 150R）、D3（NCD0805R1 RED）

**信号流**：555 ASTABLE (CMOS) → BREATHING LED DRIVER（TMR_OUT）。

## 功能特性

- **主要功能**：单节锂电池供电的 555 呼吸灯：Type-C 5V 输入经 TP4056 线性充电（约 300mA），DW01A+FS8205A 电池保护，拨动开关控制，LMC555(CMOS) 无稳态振荡 + RC 积分 + NPN 驱动红色 LED 呼吸（周期约 4.9s）
- **供电**：输入 VBUS（约 300 mA）；内部电源轨 VBAT / VSYS；地 GND。
- **对外接口**：USB Type-C 充电口、JST PH2.0 电池座、拨动电源开关、充电/充满指示灯、呼吸灯
- **板级**：2 层；封装 按器件库；板框 1900 × 1100 mil（AI 显式给定）；31 个器件 / 25 个网络。
- **验证**：五道门禁全部通过。

## 物料清单（BOM）

| # | 位号 | 器件 / 型号 | 值 | 封装 | 数量 | 立创编号 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | J1 | TYPE-C 6PIN | — | USB-SMD_TYPE-C-6PIN | 1 | C7507406 |
| 2 | R1, R2 | 0603WAF5101T5E | 5.1k | R0603 | 2 | C23186 |
| 3 | C1, C2, C4, C6 | CL21A106KAYNNNE_C15850 | 10uF | C0805 | 4 | C15850 |
| 4 | U1 | TP4056-42-ESOP8 | — | ESOP-8_L4.9-W3.9-P1.27-LS6.0-BL-EP | 1 | C16581 |
| 5 | R3 | 0603WAF3901T5E | 3.9k | R0603 | 1 | C23018 |
| 6 | R4, R5, R7 | 0603WAF1001T5E | 1k | R0603 | 3 | C21190 |
| 7 | D1 | KT-0603R | RED | LED-SMD_L1.6-W0.8-R-RD | 1 | C2286 |
| 8 | D2 | 19-217/GHC-YR1S2/3T | GREEN | LED0603-RD | 1 | C72043 |
| 9 | J2 | S2B-PH-SM4-TB(LF)(SN) | — | CONN-SMD_P2.00_S2B-PH-SM4-TB-LF-SN | 1 | C295747 |
| 10 | U2 | DW01A_C351410 | — | SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL | 1 | C351410 |
| 11 | Q1 | FS8205A_C16052 | — | TSSOP-8_L4.4-W3.0-P0.65-LS6.4-BL-2 | 1 | C16052 |
| 12 | R6 | 0603WAF1000T5E | 100R | R0603 | 1 | C22775 |
| 13 | C3, C5 | CC0603KRX7R9BB104 | 100nF | C0603 | 2 | C14663 |
| 14 | SW1 | SK12D07VG4 | — | SW-TH_SK12D07VG4 | 1 | C393937 |
| 15 | U3 | LMC555CMX/NOPB | — | SOIC-8_L4.9-W3.9-P1.27-LS6.0-BL | 1 | C90760 |
| 16 | R8, R10, R11 | 0603WAF4702T5E | 47k | R0603 | 3 | C25819 |
| 17 | R9 | 0603WAF3303T5E | 330k | R0603 | 1 | C23137 |
| 18 | C7 | 0603B103K500NT | 10nF | C0603 | 1 | C57112 |
| 19 | C8 | CL21A226MAQNNNE | 22uF | C0805 | 1 | C45783 |
| 20 | Q2 | S8050 J3Y(RANGE:200-350) | — | SOT-23-3_L3.0-W1.7-P0.95-LS2.9-BR | 1 | C2146 |
| 21 | R12 | 0603WAF1500T5E | 150R | R0603 | 1 | C22808 |
| 22 | D3 | NCD0805R1 | RED | LED0805-RD | 1 | C84256 |

共 22 类、31 个器件。

## 信号框架图

（方框 = 功能模块；箭头 = 跨模块信号，超过 3 个网络时只标注前 3 个与总数）

```mermaid
flowchart LR
  B4["555 ASTABLE (CMOS)"]
  B5["BREATHING LED DRIVER"]
  B4 -->|"TMR_OUT"| B5
```

## 电路框架图（电源）

（圆角 = 电源轨，方框 = 变换器件，向下箭头 = 该轨供电的模块；GND 为公共地，不逐块连线）

```mermaid
flowchart TD
  R0(["VBAT"])
  R1(["VBUS · 输入"])
  R2(["VSYS"])
  C0["U1 · TP4056-42-ESOP8"]
  R1 --> C0
  C0 --> R0
  C1["SW1 · SK12D07VG4"]
  R0 --> C1
  C1 --> R2
  R0 --> B1["LI-ION CHARGER TP4056"]
  R0 --> B2["BATTERY + PROTECTION"]
  R0 --> B3["POWER SWITCH"]
  R1 --> B0["USB-C INPUT"]
  R1 --> B1["LI-ION CHARGER TP4056"]
  R2 --> B3["POWER SWITCH"]
  R2 --> B4["555 ASTABLE (CMOS)"]
  R2 --> B5["BREATHING LED DRIVER"]
```

## 网络概览

| 网络 | 类型 | 引脚数 | 电源旗标 | 页 |
| --- | --- | --- | --- | --- |
| `BAT_N` | 信号 | 5 | 0 | Schematic1/P1 |
| `BREATH` | 信号 | 3 | 0 | Schematic1/P1 |
| `CC1` | 信号 | 2 | 0 | Schematic1/P1 |
| `CC2` | 信号 | 2 | 0 | Schematic1/P1 |
| `CHRG` | 信号 | 2 | 0 | Schematic1/P1 |
| `D1_A` | 信号 | 2 | 0 | Schematic1/P1 |
| `D2_A` | 信号 | 2 | 0 | Schematic1/P1 |
| `DW_OC` | 信号 | 2 | 0 | Schematic1/P1 |
| `DW_OD` | 信号 | 2 | 0 | Schematic1/P1 |
| `DW_VCC` | 信号 | 3 | 0 | Schematic1/P1 |
| `DW_VM` | 信号 | 2 | 0 | Schematic1/P1 |
| `FET_D` | 信号 | 2 | 0 | Schematic1/P1 |
| `GND` | 地 | 24 | 13 | Schematic1/P1 |
| `LED_A` | 信号 | 2 | 0 | Schematic1/P1 |
| `LED_K` | 信号 | 2 | 0 | Schematic1/P1 |
| `PROG` | 信号 | 2 | 0 | Schematic1/P1 |
| `Q2_B` | 信号 | 2 | 0 | Schematic1/P1 |
| `STDBY` | 信号 | 2 | 0 | Schematic1/P1 |
| `TMR_CAP` | 信号 | 4 | 0 | Schematic1/P1 |
| `TMR_CV` | 信号 | 2 | 0 | Schematic1/P1 |
| `TMR_DIS` | 信号 | 3 | 0 | Schematic1/P1 |
| `TMR_OUT` | 信号 | 2 | 0 | Schematic1/P1 |
| `VBAT` | 供电 | 5 | 4 | Schematic1/P1 |
| `VBUS` | 供电 | 7 | 2 | Schematic1/P1 |
| `VSYS` | 供电 | 7 | 3 | Schematic1/P1 |

## 验证结果

| 门禁 | 结果 |
| --- | --- |
| format | 通过 |
| ERC | 通过（0 警告） |
| intent | 通过 |
| lint | 88/100 |
| DRC | 78/100（含铜） |
| netcheck | 通过 |
| 原理图 DRC（客户端） | 0 fatal / 0 error / 1 warn |

## 遗留问题

- 铺铜填充、叠层参数、信号完整性和制造文件仍需在客户端复核。
- PCB 写入 126 段 AI 走线和 19 个过孔；DRC 报告 0 个未连通网络。

## 建议

- （无自动建议；可结合具体应用场景在此补充，例如器件选型、防护、接口电平等。）

