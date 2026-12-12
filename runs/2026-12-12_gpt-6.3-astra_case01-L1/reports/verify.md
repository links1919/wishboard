# WishBoard 校验报告

- 总结论：**通过**
- 时间：2026-12-12 00:48:21（UTC-08:00）
- 工具：WishBoard 0.3.0（wish verify）
- 官方 Skill：easyeda-eprj3 2.2.11（~/.claude/skills/easyeda-eprj3）
- 输入：
  - 工作目录：`runs/2026-12-12_gpt-6.3-astra_case01-L1`
  - 规格 spec.json：`runs/2026-12-12_gpt-6.3-astra_case01-L1/spec.json`
  - 设计 design.json：`runs/2026-12-12_gpt-6.3-astra_case01-L1/design.json`
  - 几何 geometry：`runs/2026-12-12_gpt-6.3-astra_case01-L1/geometry.json`
  - 工程（在临时副本上检查）：`runs/2026-12-12_gpt-6.3-astra_case01-L1/project`

## 关卡

| 关卡 | 结论 | 摘要 |
|---|---|---|
| 流水线 | ✓ 通过 | 第 1～8 步都已通过或跳过（档位 L1） |
| 规格达标 | ✓ 通过 | 2 项达标，0 项不达标，0 项无法核对 |
| 布局质量 | ✓ 通过 | 质量分（通过率）41/43（95.3 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 2 条、无法判断 0 条（不卡关，只计入通过率） |
| 官方检查 | ✓ 通过 | validate 通过，erc 通过，netcheck 通过，drc 通过，intent 通过 |
| 客户端检查 | ✓ 通过 | PCB DRC 0 条违规；原理图 DRC 0 致命 / 0 错误 / 1 警告；铺铜GND全部连通（删除孤岛 10 个） |

## 1. 流水线

结论：✓ 通过。第 1～8 步都已通过或跳过（档位 L1）

## 2. 规格达标（从 design.json 的实际器件值反算）

结论：✓ 通过。2 项达标，0 项不达标，0 项无法核对
- ✓ 充电电流（charge_current）：实际 0.3077 A，要求 0.25 A～0.4 A，达标。meta.wishboard.metrics.charge_current：R3 3.9k → tp4056.charge
- ✓ 呼吸周期（period）：实际 4.9 s，要求 3 s～6 s，达标。meta.wishboard.metrics.period：R8 47k、R9 330k、C6 10uF → ne555.astable

## 3. 布局质量（wish lint-pcb）

结论：✓ 通过。质量分（通过率）41/43（95.3 %）；must 级不通过 0 条、无法判断 0 条（都算不通过）；should 级不通过 2 条、无法判断 0 条（不卡关，只计入通过率）
- 规则结论：通过 41，不通过 2，无法判断 0，不适用 7，人工检查 13
- ! WL-PART-002 按功率流和信号流排布，不折返（should，不通过）：按meta.layout.flow连接各块中心：USB-C 受电输入（5 V，只充电） (226.4, 890.0) → TP4056 单节锂电充电 (989.7, 972.7) → 电池座与锂电保护（DW01A + FS8205A） (1558.3, 1010.8) → 拨动电源开关 (1510.0, 151.3) → CMOS 555 无稳态振荡 (516.1, 316.7) → LED 呼吸驱动（RC 积分 + NPN） (1053.8, 255.2)；夹着第三块：拨动电源开关 → CMOS 555 无稳态振荡 的连线穿过 LED 呼吸驱动（RC 积分 + NPN）
  - 修改：按“输入 → 保护 → 充电或稳压 → 电池和开关 → 负载”的顺序重新排列功能块，或在 meta.layout.flow 中写明实际流向
- ! WL-PWR-003 电源主干按电流方向首尾相接（should，不通过）：VBUS J1.A9 → U1.4：走线 1155.5 mil，曼哈顿距离 717.4 mil，比值 1.61 > 1.3；VBAT U1.5 → J2.1：走线 2127.4 mil，曼哈顿距离 664.7 mil，比值 3.20 > 1.3
  - 修改：让主干器件顺着电流方向依次相邻摆放，缩短主干走线

## 4. 官方检查

结论：✓ 通过。validate 通过，erc 通过，netcheck 通过，drc 通过，intent 通过

工程和 design.json 先复制到临时目录，下面的命令都在副本上运行，原工程没有被改动。

| 检查 | 命令 | 退出码 | 结论 | 摘要 |
|---|---|---|---|---|
| 工程文件格式 | `node scripts/validate.js --dir <副本>/project --json` | 0 | 通过 | 0 个错误，0 个警告 |
| 电气规则 ERC | `node scripts/erc.js --dir <副本>/project --design <副本>/design.json --json` | 0 | 通过 | 0 个错误，0 个警告，1 页原理图 |
| 原理图与 PCB 网表一致 | `node scripts/netcheck.js --dir <副本>/project --design <副本>/design.json --json` | 0 | 通过 | 网表一致（97 个引脚 ↔ 103 个焊盘） |
| 本地 DRC | `node scripts/drc.js --dir <副本>/project --design <副本>/design.json --json` | 0 | 通过 | 0 个错误，6 个警告，得分 82（146 段走线，67 个过孔，2 块铺铜） |
| 设计意图 | `node scripts/intent.js --design <副本>/design.json --json` | 0 | 通过 | 0 个错误，0 个警告，执行了 8 项检查 |

- ! drc D010：pad J1.3 has a -3.9 mil annular ring (copper 39.37, drill 47.244) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil
- ! drc D010：pad J1.4 has a -3.9 mil annular ring (copper 39.37, drill 47.244) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil
- ! drc D010：pad J1.2 has a -3.9 mil annular ring (copper 39.37, drill 47.244) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil
- ! drc D010：pad J1.1 has a -3.9 mil annular ring (copper 39.37, drill 47.244) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil
- ! drc D010：pad SW1.4 has a -3.9 mil annular ring (copper 55.118, drill 62.992) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil
- ! drc D010：pad SW1.5 has a -3.9 mil annular ring (copper 55.118, drill 62.992) — min 4
  - 修改：grow the pad in the footprint (generate-footprint.js pads num:x:y:w:h[:drill]) so the ring reaches 4 mil

## 客户端检查（第 8 步的结果）

结论：✓ 通过。PCB DRC 0 条违规；原理图 DRC 0 致命 / 0 错误 / 1 警告；铺铜GND全部连通（删除孤岛 10 个）
- PCB DRC（reports/pcb-drc.json）：✓ 通过，日志 #031
- 原理图 DRC（reports/sch-drc.json）：✓ 通过，日志 #032
- 铺铜（reports/pour.json）：✓ 通过，日志 #030
- ! 客户端原理图 DRC（警告）：ATTRMATCHCODE，C3、C5、C7
- · GND 第 1 层：6 块铜，删除了 10 个孤岛
