# 功能块库

每个块一个目录，里面有两个文件：

- `block.json`：参数、端口、指标、原理图和 PCB 模板、几何缓存、BOM、出处；
- `README.md`：用途、计算公式、布局要点、已知限制。

格式见 [docs/blocks-format.md](../docs/blocks-format.md) 和 [schemas/block.schema.json](../schemas/block.schema.json)。

| 块 | 用途 | 关键参数 | 单块检查 lint 通过率 |
|---|---|---|---|
| [usbc-sink-5v](usbc-sink-5v/README.md) | USB-C 受电，5 V，只充电 | `current_mA` | 19/21 |
| [tp4056-charger](tp4056-charger/README.md) | TP4056 单节锂电充电 | `charge_mA` → R_PROG | 21/21 |
| [li-ion-protect-dw01a](li-ion-protect-dw01a/README.md) | 电池座 + DW01A/FS8205A 保护 | `max_mA` | 25/25 |
| [slide-switch-power](slide-switch-power/README.md) | 拨动电源开关 + 10 µF | `load_mA` | 20/20 |
| [astable-555-cmos](astable-555-cmos/README.md) | LMC555 无稳态振荡 | `period_s`、`duty` → RA、RB、CT | 20/20 |
| [led-breathing-driver](led-breathing-driver/README.md) | RC 积分 + NPN 驱动的呼吸 LED | `led_mA`、`vf` → R12 | 16/17 |
| [mounting-holes](mounting-holes/README.md) | 安装孔，由 expand 按 floorplan 自动放置 | `screw`、`type` | 9/10 |

这 7 个块的原理图和 PCB 都取自基线 `runs/2026-12-06_opus-5.5_555/`（已通过官方构建和检查），按块拆开后加上了参数和锚点。

以下信息还没有核实：

- 立创编号（参数化无源件除外）和单价都写 null，**待任务 06**；
- SW1 拨到哪一侧是接通，没有手册，**未验证**。

任务 04 在客户端里核实了（证据见各块 README）：

- J1、J2 作者已在客户端 3D 视图确认（2026-12-12）；SW1 按封装轮廓修正伸出量，待作者复核，`confirmed: false`，见各块 `pcb.edge.evidence`；
- 内联安装孔能被官方 build.js 正确构建：圆形铜、圆孔、金属化、接地（见 `mounting-holes/README.md`）；
- 连接器和开关的通孔焊盘的钻孔，已从构建出的工程回读写回几何缓存（`wish block holes`，见 `docs/client.md` 第 10 节）。

## 常用命令

```bash
node bin/wish.js blocks list
node bin/wish.js blocks show <块 id>
node bin/wish.js block check <块 id> [--params k=v,...]    # 原理图自检、lint、drc-lite、连通性、官方 intent.js
```

单块检查时，板子尺寸、安装孔等只对整板有意义的规则记为“不适用”，理由写在 `src/blocks/check.js` 中。“无法判断”和“不通过”都不是 must 级：

- `WL-PWR-003`（should）：单块没有 powerPaths，无法判断；
- `WL-DFM-005`（advisory）：USB 块内没有测试点。

`WISH_BLOCKS_PATH` 环境变量可以再指定其他块目录，排在本目录之前。多个目录用系统路径分隔符隔开：Windows 是 `;`，其他系统是 `:`。

测试用的最小块放在 `test/fixtures/blocks/`（`test_only: true`），不能用于真实设计。
