# wish lint-pcb 布局检查报告

- **工具**：wish lint-pcb 0.2.0（离线、确定性；不调用 EDA，不修改输入文件）
- **design**：`runs/2026-12-06_opus-5.5_555/design/design.json`
- **geometry**：`runs/2026-12-06_opus-5.5_555/design/geometry-v2.json`
- **rules**：`skills/wishboard-layout/rules.json`（updated 2026-12-07，共 54 条）
- **命令**：`node bin/wish.js lint-pcb --design runs/2026-12-06_opus-5.5_555/design/design.json --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json --format md`
- **结论口径**：通过 / 不通过 / 无法判断 / 不适用 / 人工检查。“人工检查”是 check.auto = false 的规则，lint 只列出来提醒。所有阈值都没有经过实板校准。
- **数据说明**：
  - geometry 中 12 个焊盘的网络名与 design.json 的 parts[].pins 不一致，lint 以 design.json 为准（geometry 可能是在 design.json 修改连接之前导出的；焊盘位置只取决于封装，不受影响）：R4.2：geometry LED_CHRG_A → design D1_A；D1.1：geometry LED_CHRG_A → design D1_A；R5.2：geometry LED_STDBY_A → design D2_A；D2.2：geometry LED_STDBY_A → design D2_A；Q1.2：geometry BAT_N → design GND；Q1.3：geometry BAT_N → design GND；Q1.4：geometry DW_OD → design DW_OC；Q1.7：geometry GND → design BAT_N；Q1.6：geometry GND → design BAT_N；Q1.5：geometry DW_OC → design DW_OD；SW1.1：geometry VBAT → design NC；SW1.3：geometry NC → design VBAT

## 1. 机械（mechanical）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-MECH-001 边缘连接器贴板边，开口朝外（P0，must） | 无法判断 | J1（对外，未声明，按对外处理）：外框 X 0.3–299.9、Y 610.2–989.8，插口朝 -X（推断：封装外框在封装坐标 -Y 方向伸出焊盘包络 73.9 mil，旋转 270° 后朝 -X），距左板边 0.3 mil ≤ 20 mil<br>J2（对外，未声明，按对外处理）：外框 X 1268.6–1591.4、Y 715.2–1087.2，距上板边 12.8 mil，已贴边；插口朝向无法确定（外框只包住焊盘），meta.layout.connectors 中没有 facing | 对照规格书确定插口方向，写进 meta.layout.connectors（role、edge、facing）；对外连接器贴最近的板边、插口朝外，焊盘留在板框内 |
| WL-MECH-002 板上设置安装孔（P0，must） | 不通过 | 板子 48.26 × 27.94 mm，最长边 ≥ 30 mm，有插拔或操作器件 J1、J2、SW1<br>parts 中没有位号以 H、MH 开头的器件，也没有只有一个钻孔焊盘的器件 | 按 M2.5（默认（板子短边 27.94 mm < 30 mm））在四角各放一个 Φ2.7 mm 的安装孔，作为 parts[] 中的器件 H1…H4；空间不够时至少对角放两个，并在 meta.layout.mounting.count 中写明 |
| WL-MECH-003 安装孔的位置与禁布圆（P0，must） | 不通过 | M2.5（默认（板子短边 27.94 mm < 30 mm）），带平垫圈，禁布半径 129.9 mil，孔心到板边至少 129.9 mil；接地孔（默认）<br>板上还没有安装孔，在四角放假想的禁布圆检查是否已被占用：<br>左下 (129.9, 129.9)：被占用——器件 Q2、R12、D3，走线 #58（LED_K）、#59（LED_A）；另有 GND 走线 #75 经过（接地孔允许 GND 铜，但孔会把走线截断，需要改走）<br>右下 (1770.1, 129.9)：空<br>左上 (129.9, 970.1)：被占用——器件 J1；另有 GND 走线 #61、#62 经过（接地孔允许 GND 铜，但孔会把走线截断，需要改走）<br>右上 (1770.1, 970.1)：空 | 先腾出四角再补安装孔：移开角上的器件和非 GND 走线 |
| WL-MECH-004 连接器固定脚附近和本体下方不穿线（P0，should） | 不通过 | J2 不接网络的焊盘（固定脚或未用触点）3、4（geometry 没有钻孔信息，按所有层检查）：#22（VBAT，层 1，20.0 mil） 铜边距 J2.3 18.9 mil < 40 mil<br>J2 不接网络的焊盘（固定脚或未用触点）3、4（geometry 没有钻孔信息，按所有层检查）：焊盘包络 X 1268.6–1591.4、Y 715.2–1087.2 内有穿过的走线（不含本器件信号焊盘的引出段）：#22（VBAT，层 1，20.0 mil） 200.8 mil；#25（BAT_N，层 1，16.0 mil） 31.4 mil；#26（BAT_N，层 1，16.0 mil） 74.8 mil<br>SW1 不接网络的焊盘（固定脚或未用触点）1、4、5（geometry 没有钻孔信息，按所有层检查）：#75（GND，层 2，20.0 mil） 铜边距 SW1.5 39.7 mil < 40 mil；#77（GND，层 2，20.0 mil） 铜边距 SW1.5 39.7 mil < 40 mil | 让走线从远离固定脚的一侧接入信号焊盘，不从两排焊盘之间或本体下方穿过；必要时挪动或旋转连接器，或换层并保持同样的距离 |
| WL-MECH-005 插拔和操作走廊留空（P0，should） | 无法判断 | J1：朝 -X（推断：封装外框在封装坐标 -Y 方向伸出焊盘包络 73.9 mil，旋转 270° 后朝 -X），走廊宽 458.3 mil、深 196.9 mil，板内部分深 0.3 mil，基本落在板外<br>J2：插口或拨杆朝向未知（外框只包住焊盘），无法确定走廊位置<br>SW1：朝 -Y（推断：封装外框在封装坐标 -Y 方向伸出焊盘包络 152.7 mil，旋转 0° 后朝 -Y），走廊宽 460.6 mil、深 196.9 mil，板内部分深 1.0 mil，基本落在板外 | 确认朝向（写进 meta.layout.connectors[].facing）；插口前方 5 mm 内不放器件 |
| WL-MECH-006 开关和按键朝外，可以操作（P0，should） | 通过 | SW1：朝 -Y（推断：封装外框在封装坐标 -Y 方向伸出焊盘包络 152.7 mil，旋转 0° 后朝 -Y），外框距下板边 1.0 mil ≤ 20 mil | 无 |
| WL-MECH-007 接地安装孔的过孔环（P3，should） | 不适用 | 板上没有安装孔（是否需要安装孔见 WL-MECH-002） | 无 |

## 2. 板框（outline）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-OUT-001 板框四角倒圆角（P6，should） | 人工检查 | 需要人工检查：design.json 没有圆角字段。只能在客户端或导出的板框层（Gerber）中核对四角是否为圆弧、半径是否符合要求。 | 无 |
| WL-OUT-002 板子尺寸取整（P7，advisory） | 不通过 | 宽 1900.0 mil = 48.260 mm，最近的 0.5 mm 整数倍是 48.5 mm，相差 0.240 mm > 0.01 mm<br>高 1100.0 mil = 27.940 mm，最近的 0.5 mm 整数倍是 28 mm，相差 0.060 mm > 0.01 mm | 把 board.width、board.height 先按毫米取整（步长 0.5 mm）再换算成 mil，例如 48 mm = 1889.76 mil，28 mm = 1102.36 mil |
| WL-OUT-003 器件离板边至少 1 mm（P6，should） | 不通过 | 检查 28 个器件；豁免 J1、J2、SW1（位号 J、SW 等边缘器件、安装孔）<br>D2 外框距上板边 32.7 mil < 40 mil；R5 外框距上板边 36.0 mil < 40 mil | 把这些器件向板内移动，外框到板边 ≥ 40 mil |

## 3. 功能分区（partition）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-PART-001 功能块各占一片区域，互不重叠（P5，should） | 不通过 | 各块成员外框的外接矩形：USB-C INPUT X 0.3–598.6、Y 559.7–989.8；LI-ION CHARGER TP4056 X 337.5–938.6、Y 552.5–1067.3；BATTERY + PROTECTION X 954.5–1591.4、Y 360.3–1087.2；POWER SWITCH X 1111.4–1581.6、Y 1.0–340.3；555 ASTABLE (CMOS) X 454.3–838.6、Y 135.3–537.5；BREATHING LED DRIVER X 84.5–452.5、Y 57.0–364.5<br>重叠或间隔 < 50 mil 的块 6 对：USB-C INPUT 与 LI-ION CHARGER TP4056 重叠 261.1 × 430.1 mil；555 ASTABLE (CMOS) 与 BREATHING LED DRIVER 间隔 1.8 mil；LI-ION CHARGER TP4056 与 555 ASTABLE (CMOS) 间隔 14.9 mil；LI-ION CHARGER TP4056 与 BATTERY + PROTECTION 间隔 15.9 mil；BATTERY + PROTECTION 与 POWER SWITCH 间隔 20.0 mil；USB-C INPUT 与 555 ASTABLE (CMOS) 间隔 22.2 mil<br>闯入者：R4（属于 LI-ION CHARGER TP4056）落在 USB-C INPUT 的矩形内；D1（属于 LI-ION CHARGER TP4056）落在 USB-C INPUT 的矩形内；R1（属于 USB-C INPUT）落在 LI-ION CHARGER TP4056 的矩形内；R2（属于 USB-C INPUT）落在 LI-ION CHARGER TP4056 的矩形内；C1（属于 USB-C INPUT）落在 LI-ION CHARGER TP4056 的矩形内 | 去耦电容归入它所服务的芯片所在的块；把闯入别的块的器件移回本块区域；块与块之间留 ≥ 50 mil |
| WL-PART-002 按功率流和信号流排布，不折返（P5，should） | 通过 | 按blocks[] 的顺序连接各块中心：USB-C INPUT (299.4, 774.7) → LI-ION CHARGER TP4056 (638.0, 809.9) → BATTERY + PROTECTION (1272.9, 723.8) → POWER SWITCH (1346.5, 170.6) → 555 ASTABLE (CMOS) (646.4, 336.4) → BREATHING LED DRIVER (268.5, 210.8)<br>折线不自交；流向上相邻的两块之间没有夹着第三块（以中心连线是否穿过第三块的矩形近似判断） | 无 |
| WL-PART-003 支撑器件紧靠所服务的芯片或接口（P5，should） | 不通过 | LI-ION CHARGER TP4056：最远的 R5 距 U1 176.3 mil ≤ 250 mil<br>BATTERY + PROTECTION：最远的 R6 距 U2 90.9 mil ≤ 250 mil<br>555 ASTABLE (CMOS)：最远的 R8 距 U3 33.2 mil ≤ 250 mil<br>BREATHING LED DRIVER：最远的 R10 距 Q2 126.8 mil ≤ 250 mil<br>CC 下拉 R1.1 到 J1.A5（CC1）中心距 58.2 mil ≤ 150 mil<br>CC 下拉 R2.1 到 J1.B5（CC2）中心距 178.2 mil > 150 mil | 把支撑器件移到所服务的 IC 外框外扩 250 mil 内；CC 下拉电阻距连接器 CC 脚 ≤ 150 mil |
| WL-PART-004 噪声源与敏感电路分开（P5，advisory） | 不适用 | 按网络名和位号推断（SW、LX 开关节点和晶振为噪声源；ADC、AIN、VREF、SENSE 等为敏感电路）：没有噪声源，没有敏感器件 | 无 |

## 4. 电源（power）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-PWR-001 去耦电容紧贴 IC 电源引脚（P2，must） | 不通过 | U1（TP4056-42-ESOP8）VBUS（powers，U1.4、U1.8）：最近的 C1 的 VBUS 焊盘 (560.0, 679.4) 到 U1.4 265.5 mil > 150 mil<br>U1（TP4056-42-ESOP8）VBAT（powers，U1.5）：最近的 C2 的 VBAT 焊盘 (900.0, 924.5) 到 U1.5 75.0 mil ≤ 150 mil<br>U2（DW01A_C351410）DW_VCC（按网络名推断，U2.5）：最近的 C3 的 DW_VCC 焊盘 (1225.0, 392.4) 到 U2.5 141.4 mil ≤ 150 mil<br>U3（LMC555CMX/NOPB）VSYS（powers，U3.8、U3.4）：最近的 C5 的 VSYS 焊盘 (732.6, 500.0) 到 U3.8 71.7 mil ≤ 150 mil<br>判据：两层板，电容电源焊盘到同网络 IC 焊盘中心距 ≤ 150 mil；电源脚多的 IC 只要求每个电源网络有一颗电容在范围内<br>提示（不计入结论）：U1.4（VBUS）150 mil 内没有电容（最近 265.5 mil）；U1.8（VBUS）150 mil 内没有电容（最近 270.8 mil）；U3.4（VSYS）150 mil 内没有电容（最近 318.5 mil）<br>未检查：电源入口储能电容到入口的距离（≤ 500 mil）、电容与 IC 之间是否经过过孔 | 把去耦电容移到电源脚旁 150 mil 内（目标 50–100 mil），同层直连，地焊盘就近打地过孔 |
| WL-PWR-002 电源网络在 design.json 中声明线宽下限（P2，must） | 不通过 | design.json 没有 nets 和 netClasses<br>未声明或声明无效：VBUS（powers）没有在 nets 中声明 width 或 class；VBAT（powers）没有在 nets 中声明 width 或 class；VSYS（powers）没有在 nets 中声明 width 或 class；GND（powers（地））没有在 nets 中声明 width 或 class；BAT_N（按网络名推断（电池网络））没有在 nets 中声明 width 或 class；FET_D（按电路推断（Q1 公共漏极））没有在 nets 中声明 width 或 class | 用 node bin/wish.js trace-width --design design.json --out <new.json> 生成 netClasses 和 nets，核对后替换 |
| WL-PWR-003 电源主干按电流方向首尾相接（P2，should） | 无法判断 | 没有声明 meta.layout.powerPaths，无法自动确定哪条是主干（起点焊盘、终点焊盘） | 在 meta.layout.powerPaths 中写明每条主干的 net、from、to、current_mA |
| WL-PWR-004 锂电保护回路紧凑布置（P2，should） | 通过 | U2（DW01A_C351410）+ Q1（FS8205A_C16052），电池接口 J2，B− 网络 BAT_N<br>J2.2 → Q1.7 的 BAT_N 走线 167.4 mil ≤ 300 mil<br>U2 与 Q1 外框间距 131.9 mil ≤ 250 mil<br>滤波电容 C3（DW_VCC）到 U2.5 中心距 141.4 mil ≤ 150 mil<br>B− 走线长度 300 mil、IC 到 MOSFET 250 mil 为 WishBoard 默认值 | 无 |
| WL-PWR-005 接口保护器件紧贴连接器（P1，should） | 不适用 | 按位号（F、FU、PTC）和型号（TVS、ESD、SMAJ、PESD、USBLC 等）推断：没有 TVS、ESD、保险丝或防反接器件 | 无 |
| WL-PWR-006 高压与隔离间距（超出范围，仅提醒）（P1，advisory） | 人工检查 | 需要人工检查：人工评审。可以先按网络名（如 AC_L、AC_N、HV）提示“需要人工评审”。 | 无 |
| WL-PWR-007 开关电源热回路（P2，must） | 人工检查 | 需要人工检查：对照芯片手册的布局建议，在截图或客户端中确认热回路面积、是否同层、SW 节点铜面积和反馈线的走向。lint 不自动判断：design.json 中无法可靠识别热回路由哪几个元件组成（哪颗是输入电容、哪个是续流器件），也无法从走线和铺铜算出回路面积。以后可以在 meta.layout 中声明热回路元件后再实现。 | 无 |

## 5. 热（thermal）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-THM-001 发热器件的散热焊盘接大铜并打导热过孔（P4，should） | 通过 | U1（TP4056-42-ESOP8）9 号外露焊盘 129.9 × 94.5 mil 接 GND，焊盘内有 4 个同网络过孔：(720.0, 790.0)、(780.0, 790.0)、(720.0, 830.0)、(780.0, 830.0)（要求 ≥ 2，手册推荐值未声明，按 ≥ 2）<br>铜面积要在客户端铺铜后确认 | 无 |
| WL-THM-002 热源远离怕热器件（P4，should） | 不适用 | 热源按型号（线性充电、LDO 等）和外露焊盘推断；怕热器件按型号和位号推断（电解或钽电容、晶振、板载电池座、温度传感器）：热源 U1，没有怕热器件 | 无 |

## 6. 信号（signal）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-SIG-001 高阻抗、定时和反馈节点要短（P3，should） | 通过 | 按网络名推断（FB、TMR、ADC、VREF 等，不含以 _OUT 结尾的输出网络）<br>TMR_CAP：走线总长 423.3 mil ≤ 500 mil；与噪声网络平行且中心距 < 3 倍线宽的长度 0.0 mil ≤ 200 mil<br>TMR_CV：走线总长 62.4 mil ≤ 500 mil；与噪声网络平行且中心距 < 3 倍线宽的长度 0.0 mil ≤ 200 mil<br>TMR_DIS：走线总长 158.3 mil ≤ 500 mil；与噪声网络平行且中心距 < 3 倍线宽的长度 0.0 mil ≤ 200 mil<br>没有识别出噪声网络（开关节点 SW、LX，或 powerPaths 中的大电流网络），平行长度按 0 计 | 无 |
| WL-SIG-002 晶振紧靠芯片，周围只放负载电容，打过孔包地（P2，should） | 不适用 | 没有晶振或振荡器（位号 X、Y，或型号含 crystal、晶振、XTAL） | 无 |
| WL-SIG-003 差分对成对走线（P3，should） | 不适用 | expect 中没有 pairs（差分对配对） | 无 |
| WL-SIG-004 四层板与高速设计提醒（P3，advisory） | 人工检查 | 需要人工检查：人工或客户端评审，本 Skill 不做自动检查。 | 无 |
| WL-SIG-005 模组天线净空（P0，must） | 不适用 | 没有带 PCB 天线或陶瓷天线的模组（按型号推断：ESP32-xx-MINI、WROOM、WROVER 等），也没有声明 antenna 禁布区 | 无 |
| WL-SIG-006 晶振、电感下方的铜（P2，should） | 不适用 | 没有晶振或电感（位号 X、Y、L） | 无 |

## 7. 布线（routing）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-RTE-001 按电流计算最小线宽（IPC-2221）（P2，must） | 通过 | 按整板电流推断：没有声明 meta.layout.powerPaths，把 meta.current_mA 当作所有电源网络和地网络的持续电流。这是保守算法，小电流支路也会按干线要求；在 meta.layout.powerPaths 中写明每条主干的起止焊盘和电流后，结论才区分主干和支路<br>BAT_N（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 12.0 mil<br>FET_D（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 12.0 mil<br>GND（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 12.0 mil<br>VBAT（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 10.0 mil<br>VBUS（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 10.0 mil<br>VSYS（300 mA，meta.current_mA，按整板电流推断）：IPC-2221 需要 2.25 mil，整个网络最细 12.0 mil<br>计算条件：外层、1 oz、ΔT = 10 °C | 无 |
| WL-RTE-002 电源干线比信号线宽一级，并且全程同宽（P2，should） | 不通过 | 按整板电流推断：没有声明 meta.layout.powerPaths，把 meta.current_mA 当作所有电源网络和地网络的持续电流。这是保守算法，小电流支路也会按干线要求；在 meta.layout.powerPaths 中写明每条主干的起止焊盘和电流后，结论才区分主干和支路。电源网络取 powers 中的 up 网络、名字含 BAT 的网络和保护 MOSFET 之间的网络；只判断每个网络最宽的一段是否达到干线宽度<br>BAT_N：用了 12 mil 约 25.6 mil 长、16 mil 约 637.2 mil 长；最宽只有 16 mil，没有一段达到干线宽度 20 mil<br>VBAT：用了 10 mil 约 109.7 mil 长、20 mil 约 1371.9 mil 长；主干可能是 20 mil，较窄的段需要声明 powerPaths 后才能区分是否为支路<br>VBUS：用了 10 mil 约 175.2 mil 长、12 mil 约 459.3 mil 长、16 mil 约 785.9 mil 长；最宽只有 16 mil，没有一段达到干线宽度 20 mil<br>VSYS：用了 12 mil 约 56.7 mil 长、16 mil 约 2201.6 mil 长；最宽只有 16 mil，没有一段达到干线宽度 20 mil<br>FET_D：用了 12 mil 约 252.0 mil 长；最宽只有 12 mil，没有一段达到干线宽度 20 mil<br>GND：用了 12、16、20 mil，都 ≥ 12 mil（地主要靠铺铜时的下限） | 电源干线统一为 ≥ max(20 mil, IPC-2221 计算值)，全程同宽，只在进入小焊盘时局部收窄；在 meta.layout.powerPaths 中声明主干，区分主干和支路 |
| WL-RTE-003 长走线不贴板边（P6，should） | 不通过 | 检查 78 条走线（合并共线段后 106 段）；边缘连接器和开关焊盘的引出段（≤ 100 mil）豁免<br>#37（VSYS，层 1，16.0 mil） (860.0, 509.7)→(860.0, 40.0)（469.7 mil）铜边距下板边 32.0 mil < 40 mil；#37（VSYS，层 1，16.0 mil） (860.0, 40.0)→(279.7, 40.0)（580.3 mil，与下板边平行）铜边距下板边 32.0 mil < 80 mil；#39（VSYS，层 1，16.0 mil） (470.0, 285.0)→(470.0, 40.0)（245.0 mil）铜边距下板边 32.0 mil < 40 mil；#40（VSYS，层 1，12.0 mil） (279.7, 96.7)→(279.7, 40.0)（56.7 mil）铜边距下板边 34.0 mil < 40 mil；#75（GND，层 2，20.0 mil） (60.0, 600.0)→(60.0, 135.0)（465.0 mil，与左板边平行）铜边距左板边 50.0 mil < 80 mil | 把这些走线移到板内：任意走线铜边到板边 ≥ 40 mil，与板边平行且长 ≥ 300 mil 的 ≥ 80 mil；需要绕行时从板内走 |
| WL-RTE-004 走线不绕远（P5，should） | 通过 | 检查 28 条走线（两端点曼哈顿距离 ≥ 150 mil），最大比值 1.12（#37（VSYS，层 1，16.0 mil））≤ 1.3 | 无 |
| WL-RTE-005 两层板底层以地为主，回流路径连续（P3，should） | 通过 | 底层 18 条走线，其中非地网络 0 条<br>底层全部是地走线<br>地铜是否连续要在客户端铺铜后确认（WL-RTE-006） | 无 |
| WL-RTE-006 铺铜完整、没有孤岛、多点接地（P3，should） | 人工检查 | 需要人工检查：铺铜只存在于客户端工程中。在客户端截图或保存后的工程里检查孤岛、缝合过孔的间距，以及大电流回路下方是否有地铜。 | 无 |
| WL-RTE-007 地焊盘就近接到地平面，每个地焊盘有自己的地过孔（P3，should） | 不通过 | 100 mil 内没有 GND 过孔或接地通孔焊盘：J1.A12（最近的 GND 过孔 195.5 mil）；J1.B12（最近的 GND 过孔 172.3 mil）；J1.3（最近的 GND 过孔 298.8 mil）；J1.4（最近的 GND 过孔 346.6 mil）；J1.2（最近的 GND 过孔 250.0 mil）；J1.1（最近的 GND 过孔 221.6 mil）<br>没有自己的地过孔（只能与其他焊盘共用）：Q1.2+Q1.3（同一器件上相邻、同层直连，算一组） 与 C2.2 共用 (930.0, 790.0)<br>过孔边缘离同网络焊盘边缘 < 6 mil（sameNetViaToPad_mil，WishBoard 默认值，待按嘉立创工艺核实；风险是焊锡被吸进过孔，不是短路）：GND@(420.0, 819.7) 边缘距 R1.2 边缘 2.5 mil；GND@(540.0, 780.3) 边缘距 R2.2 边缘 2.5 mil；GND@(560.0, 560.0) 边缘距 C1.2 边缘 0.9 mil；GND@(800.0, 135.0) 边缘距 C6.2 边缘 5.9 mil；GND@(720.0, 135.0) 边缘距 C7.2 边缘 4.7 mil；GND@(333.0, 135.0) 边缘距 C8.2 边缘 5.9 mil<br>注意：geometry 没有钻孔信息的连接器、开关 GND 焊盘按贴片处理（官方 --geometry 对库器件不输出钻孔）：J1.A12；J1.B12；J1.3；J1.4；J1.2；J1.1；确实是通孔的，在 meta.layout.throughHole 中声明（例如 "J1.1" 或整颗 "SW1"）<br>同层铺铜是否覆盖地焊盘要在客户端确认 | 给每个 GND 焊盘（同一器件上相邻、同层直连的一组可以共用）就近打自己的 GND 过孔（写进 pcb.vias），过孔不打在焊盘上，过孔边缘到同网络焊盘边缘 ≥ 6 mil |
| WL-RTE-008 大电流换层用多个过孔（P2，should） | 不适用 | 按整板电流推断：没有声明 meta.layout.powerPaths，把 meta.current_mA 当作所有电源网络和地网络的持续电流。这是保守算法，小电流支路也会按干线要求；在 meta.layout.powerPaths 中写明每条主干的起止焊盘和电流后，结论才区分主干和支路<br>没有持续电流 ≥ 0.5 A 的网络 | 无 |
| WL-RTE-009 焊盘出线的宽度和方向（P6，should） | 通过 | 检查 89 处焊盘出线，线宽都不大于焊盘窄边<br>未检查：两端对称、从端面中心引出、细间距引脚间穿线 | 无 |
| WL-RTE-010 走线拐角用 45° 倒角（P7，should） | 不通过 | 走线段 126 段，其中水平或竖直的正交线段 126 段（与坐标轴夹角 < 0.5°；坐标严格相等的只有 120 段，其余 6 段有很小的坐标误差）；拐点 29 个（两条同网络、同层线段相接、夹角 < 179° 的点；三条及以上线段相接的 T 形分叉不算）<br>豁免：拐点落在同网络焊盘的铜内（焊盘内的短引出段，拐角被焊盘铜覆盖）——1 个：VSYS@(740.0, 509.7) 层 1（#38，90.0°）<br>90° 直角拐点 28 个：VBUS@(825.0, 740.2) 层 1（#10，90.0°）；VBUS@(575.0, 924.5) 层 1（#11，90.0°）；CHRG@(725.0, 965.0) 层 1（#15，90.0°）；STDBY@(775.0, 1035.0) 层 1（#16，90.0°）；GND@(900.0, 790.0) 层 1（#21，90.0°）；VBAT@(1469.4, 924.5) 层 1（#22，90.0°）；……共 28 项 | 把直角拐点改成 45° 倒角（两段 135° 相接）；规范的 45° 走线是版面习惯，低速板上 90° 拐角没有实质的电气影响 |
| WL-RTE-011 电流采样电阻 Kelvin 接法（P3，advisory） | 人工检查 | 需要人工检查：在截图或客户端中确认采样线的引出位置。lint 不自动判断：design.json 中无法可靠区分采样电阻和普通电阻，也无法判断走线从焊盘的哪一侧引出、是否和大电流走线共用一段铜。 | 无 |
| WL-RTE-012 空白区地缝合过孔（P3，should） | 不通过 | 按 200 mil 网格划分（WishBoard 默认值，约 5 mm，网格在板内居中，起点 (50.0, 50.0)），完整落在板内的格子 45 个；两层都没有走线、焊盘和器件外框，也不在禁布区、非 GND 铺铜和安装孔禁布圆内的空白格 5 个<br>5 个空白格里没有 GND 过孔：[1650.0–1850.0, 50.0–250.0]；[1650.0–1850.0, 250.0–450.0]；[1650.0–1850.0, 450.0–650.0]；[1650.0–1850.0, 650.0–850.0]；[1650.0–1850.0, 850.0–1050.0]<br>未检查：过孔是否堵死信号线通道（要人工确认） | 在这些格子中心加 GND 过孔，以 net "GND" 写进 pcb.vias（重建后不会丢）；天线净空区和安装孔禁布区内不打 |
| WL-RTE-013 大电流电源用铺铜代替走线（P2，advisory（rules.json 为 should）） | 不适用 | 持续电流最大 300 mA（meta.current_mA，按整板电流推断），本条按 advisory 处理（≥ 1 A 为 should，其他为 advisory）<br>没有 ≥ 1 A 的电源网络，也没有声明 meta.layout.pours；走线即可 | 无 |

## 8. 可制造性（dfm）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-DFM-001 器件间距满足贴片和返修（P6，should） | 不通过 | 检查 31 个器件、465 对外框间隙（外框是 --geometry 的 bbox，可能包含丝印框，比真实本体略大）<br>间隙 < 12 mil 的 26 对：D3–Q2 0.2 mil；R3–U1 1.5 mil；Q2–R11 1.8 mil；R10–U3 1.8 mil；D3–R12 2.1 mil；C6–R9 2.2 mil；J1–R1 2.6 mil；C7–U3 2.9 mil；J2–Q1 3.1 mil；R7–U2 3.5 mil；……共 26 项<br>未检查：0402 以下密集阵列可以降到 8 mil 的例外 | 拉开这些器件，外框间隙 ≥ 12 mil；0603 及以下小件离连接器、开关、大 IC ≥ 20 mil |
| WL-DFM-002 同类无源件朝向统一（P7，should） | 不通过 | 20 颗电阻、电容、电感：0° 4 颗、90° 2 颗、180° 5 颗、270° 9 颗；横放 9 颗、竖放 11 颗<br>各块主方向占比：USB-C INPUT 67%、LI-ION CHARGER TP4056 50%、BATTERY + PROTECTION 67%、POWER SWITCH 100%、555 ASTABLE (CMOS) 80%、BREATHING LED DRIVER 75%<br>块内横竖混放：USB-C INPUT：主方向横 2/3，例外 C1；LI-ION CHARGER TP4056：主方向横 2/4，例外 R3、C2；BATTERY + PROTECTION：主方向竖 2/3，例外 R6；555 ASTABLE (CMOS)：主方向竖 4/5，例外 C5；BREATHING LED DRIVER：主方向横 3/4，例外 C8<br>用了 180° 或 270° 的 14 颗：C1、R3、C2、R6、C4、C5、R8、R9、C6、C7、R10、C8、R11、R12<br>为贴近引脚而转向的去耦电容可以例外（WL-PWR-001 优先），lint 不自动豁免，需要人工确认 | 每个块内同类件统一成一个方向，全板只用 0° 和 90°；改角度后焊盘位置会互换，走线端点要同步修改 |
| WL-DFM-003 极性器件和 IC 的 1 脚方向一致（P6，should） | 不通过 | 二极管和 LED 的阴极有 2 种朝向：D1、D2 朝 +X；D3 朝 +Y<br>IC 和晶体管的 1 脚有 3 种朝向：U1 朝 -Y；U2、Q2 朝 +Y；Q1、U3 朝 -X<br>方向取焊盘相对焊盘包络中心的主方向（+X、−X、+Y、−Y） | 至少在功能块内统一阴极和 1 脚方向，优先调整位置自由度大的器件 |
| WL-DFM-004 坐标落在网格上，或与相连焊盘对齐（P7，advisory） | 通过 | 31 个器件中 10 个坐标不在 5 mil 网格上：R1、R2、C2、J2、R6、SW1、C8、Q2、R12、D3<br>不在网格上的器件都有焊盘与同网络焊盘对齐：R1.1 与 J1.A5 在 Y 方向对齐；R2.1 与 J1.B5 在 Y 方向对齐；C2.1 与 U1.5 在 Y 方向对齐；J2.1 与 SW1.3 在 X 方向对齐；R6.2 与 C3.1 在 Y 方向对齐；……共 10 项 | 无 |
| WL-DFM-005 电源轨留测试点（P6，advisory） | 不通过 | 没有测试点（parts 中没有 TP 或单焊盘器件，meta.layout.testPoints 中也没有登记）：VBUS、VBAT、VSYS、GND | 每个电源轨和 GND 加一个测试焊盘（≥ 40 mil），或把可探测的通孔焊盘登记进 meta.layout.testPoints 并在旁边标丝印 |

## 9. 丝印（silkscreen）

| 规则 | 结论 | 证据 | 修改建议 |
|---|---|---|---|
| WL-SILK-001 极性和引脚标识（P6，must） | 人工检查 | 需要人工检查：丝印在构建后由客户端添加，design.json 中没有。人工对照客户端截图核对。以后如果把丝印计划写进 meta.layout.silk，可以检查条目是否齐全（尚未实现）。 | 无 |
| WL-SILK-002 操作标识（P6，must） | 人工检查 | 需要人工检查：同 WL-SILK-001：人工对照截图；以后可以检查 meta.layout.silk。 | 无 |
| WL-SILK-003 接口名称和电压（P6，should） | 人工检查 | 需要人工检查：同 WL-SILK-001。 | 无 |
| WL-SILK-004 板名、版本和日期（P6，must） | 人工检查 | 需要人工检查：同 WL-SILK-001。以后可以检查 meta.layout.silk 中是否有带版本号的条目，并与 design.json 的 name 对应。 | 无 |
| WL-SILK-005 位号清楚、归属明确、朝向统一（P7，should） | 人工检查 | 需要人工检查：位号位置由客户端决定（基线是在构建后用脚本调整的），design.json 中没有。人工对照截图，或解析客户端保存的工程。 | 无 |
| WL-SILK-006 丝印字高和线宽满足工艺要求（P6，should） | 人工检查 | 需要人工检查：在客户端检查文字属性，或解析客户端保存后的工程。 | 无 |
| WL-SILK-007 标识文字放在丝印层，不放在铜层（P6，must） | 人工检查 | 需要人工检查：检查添加文字时使用的命令参数，或在客户端核对文字所在的层。 | 无 |

## 10. 汇总

| 结论 | 数量 | 规则 |
|---|---|---|
| 通过 | 10 | MECH-006、PART-002、PWR-004、THM-001、SIG-001、RTE-001、RTE-004、RTE-005、RTE-009、DFM-004 |
| 不通过 | 18 | MECH-002、MECH-003、MECH-004、OUT-002、OUT-003、PART-001、PART-003、PWR-001、PWR-002、RTE-002、RTE-003、RTE-007、RTE-010、RTE-012、DFM-001、DFM-002、DFM-003、DFM-005 |
| 无法判断 | 3 | MECH-001、MECH-005、PWR-003 |
| 不适用 | 10 | MECH-007、PART-004、PWR-005、THM-002、SIG-002、SIG-003、SIG-005、SIG-006、RTE-008、RTE-013 |
| 人工检查 | 13 | OUT-001、PWR-006、PWR-007、SIG-004、RTE-006、RTE-011、SILK-001、SILK-002、SILK-003、SILK-004、SILK-005、SILK-006、SILK-007 |

（表中省略了前缀 WL-。）

- **通过率（不计“不适用”和“人工检查”）：10 / 31 = 32.3%**
- 通过率（“不适用”“人工检查”“无法判断”都不计）：10 / 28 = 35.7%

按 severity：

| severity | 通过 | 不通过 | 无法判断 | 不适用 | 人工检查 |
|---|---|---|---|---|---|
| must | 1 | 4 | 1 | 1 | 5 |
| should | 8 | 12 | 2 | 7 | 5 |
| advisory | 1 | 2 | 0 | 2 | 3 |

按优先级：

| 优先级 | 通过 | 不通过 | 无法判断 | 不适用 | 人工检查 |
|---|---|---|---|---|---|
| P0 | 1 | 3 | 2 | 1 | 0 |
| P1 | 0 | 0 | 0 | 1 | 1 |
| P2 | 2 | 3 | 1 | 4 | 1 |
| P3 | 2 | 2 | 0 | 2 | 3 |
| P4 | 1 | 0 | 0 | 1 | 0 |
| P5 | 2 | 2 | 0 | 1 | 0 |
| P6 | 1 | 5 | 0 | 0 | 7 |
| P7 | 1 | 3 | 0 | 0 | 1 |
