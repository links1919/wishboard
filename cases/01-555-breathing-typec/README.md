# 用例 01：锂电池供电的 555 呼吸灯，Type-C 充电

**用途**：官方练习题的主线用例。验证 WishBoard 能把一句话需求整理成规格、问清缺失的信息，并（流水线完成后）产出指标达标、通过检查的板子。

| 文件 | 内容 |
|---|---|
| `wish.txt` | 用户原话：做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电 |
| `golden/spec.json` | 第 1 步的规格（按 `schemas/spec.schema.json` 编写）。指标与基线一致：呼吸周期 3～6 s（基线 4.90 s），充电电流 0.25～0.4 A（基线 0.308 A）。尺寸默认上限 55 × 40 mm（见第 3 节） |
| `golden/blocks.json` | 第 3 步：6 个功能块实例和端口连接，`"board": "555-breathing-typec"`（L1 用；L2、L3 忽略 board） |
| `golden/floorplan.json` | 第 5 步的 L2 示例：55 × 40 mm，与 L1 板模板的布局明显不同（见下文） |
| `expected.json` | 验收标准，按档位分开（`replay_by_level`）：停在哪一步、哪些步骤通过、verify 各关卡结论、lint 通过率下限、指标范围、待布线的网络 |
| `reports/l1-vs-baseline.md` | 基线与 L1 整板模板逐条规则对比 |

## 1. 回放

不需要模型，也不需要嘉立创EDA客户端。在仓库根目录运行：

```bash
node bin/wish.js case run 01 --replay --level L1     # 不写 --level 时用 expected.json 的 level（L1）
node bin/wish.js case run 01 --replay --level L2
```

**L1**（预期退出码 0）：

- 第 1～7 步通过（L1 跳过第 5 步 floorplan），停在第 8 步 build：回放是离线的，不调用客户端。
- 接着运行 verify 的离线部分，总结论是**不通过**。唯一原因是“第 8 步 build 需要客户端”，`state.verified` 为 false。
- 其余三关：
  - 规格达标**通过**：周期 4.8995 s、充电电流 0.3077 A、LED 电流 0.0107 A；
  - 布局质量**通过**：33/35（94.3 %，不含 WL-RTE-014 为 32/34），must 级没有不通过、没有无法判断；
  - 官方检查记为跳过（没有工程）。

**L2**（预期退出码 0）：

- 第 5 步放入 `golden/floorplan.json`，通过 floorplan 检查；第 6 步展开。
- 第 7 步 route：离线布线器 `wish route` 布通 4 个块间网络（TMR_OUT、VBAT、VBUS、VSYS），GND 缝合过孔在布线之后补；
  工具走线写进 `routes.json`（带 `"auto": true`），完整报告在 `reports/route.json`。
- 和 L1 一样停在第 8 步 build（离线回放不调用客户端）。verify 的总结论同样只因为第 8 步而不通过。
- 布局质量**通过**：33/35（94.3 %，不含 WL-RTE-014 为 32/34），must 级没有不通过、没有无法判断；没有“待布线”的网络。
- 第 5 步的 `golden/floorplan.json` 与 L1 板模板的布局**明显不同**：板子 55 × 40 mm（模板 54 × 37 mm）；usb、chg 下移到下半部，
  osc、led 从下排挪到上排并左右对调，prot、sw 仍在右侧贴上、下边。所以 L1 和 L2 两次回放是两块不同的板：L1 用模板的布局和人工走线，
  L2 用这份布局，块间走线由工具布。选法和结果见 `docs/route-bench.md` 第 2 节。
  两者的逐条比较见 [docs/route-bench.md](../../docs/route-bench.md) 的 B1、B2。

说明：

- 第 1 步的提醒 SPEC-C05 是“没有成本目标”，工具自动加入问题 Q-COST。
- 第 2 步没有人可以回答，按 `--assume-defaults` 用默认值，并在 `assumptions` 里记下 A-Q1…A-Q4、A-Q-COST。
- `expected.json` 按关卡逐项比较，**不比较总结论**：离线回放的总结论总是因为第 8 步而不通过，流水线关卡没有为此放宽。
- 用真实客户端从 `wish init` 跑到“完成”（第 8 步构建、第 10 步导出）的两份运行记录：
  [`runs/2026-12-12_gpt-6.3-astra_case01-L1/`](../../runs/2026-12-12_gpt-6.3-astra_case01-L1/RUN.md)、[`runs/2026-12-12_gpt-6.3-astra_case01-L2/`](../../runs/2026-12-12_gpt-6.3-astra_case01-L2/RUN.md)。

加 `--keep` 可以保留临时工作目录，再用 `wish status --work <目录>` 查看状态。

## 2. 对基线设计运行 verify

`runs/2026-12-06_opus-5.5_555/` 是人工辅助完成的基线板。用本用例的规格检查它（官方检查在临时副本上运行，不改动基线）：

```bash
node bin/wish.js verify \
  --spec cases/01-555-breathing-typec/golden/spec.json \
  --design runs/2026-12-06_opus-5.5_555/design/design.json \
  --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json \
  --project runs/2026-12-06_opus-5.5_555/project \
  --out tmp/verify-baseline
```

预期（退出码 1）：

```
WishBoard 校验：不通过
  — 跳过　　  流水线：没有 --work，不检查流水线
  ✓ 通过　　  规格达标：2 项达标，0 项不达标，0 项无法核对
  ✗ 不通过　  布局质量：质量分（通过率）11/32（34.4 %）；must 级不通过 4 条、无法判断 1 条（都算不通过）；should 级不通过 12 条、无法判断 2 条（不卡关，只计入通过率）
  ✓ 通过　　  官方检查：validate 通过（已识别的误报 2 条），erc 通过，netcheck 通过，drc 通过，intent 通过
已识别的误报 2 条（降为警告，不算不通过）：
  - validate：官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 2231 行，POUR e75c8cb2bbb8bba5（project/pcb/PCB1.epcb2）
  - validate：官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 2233 行，POUR 16d3f5894b693e12（project/pcb/PCB1.epcb2）
```

- 规格达标：从 R8 47k、R9 330k、C6 10uF 算出周期 4.9 s；从 R3 3.9k 算出充电电流 0.3077 A。
- 官方检查与基线 `RUN.md` 第 4 节一致：ERC 0 错误 0 警告；netcheck 93 个引脚 ↔ 99 个焊盘；DRC 0 错误、6 个 D010 警告、得分 82。
  `RUN.md` 当时没有运行 `validate.js`；它对基线报的 2 个错误是重新铺铜时留下的空记录体删除记录，官方格式说明允许这种写法，
  识别为已知误报（证据和行号见 `runs/2026-12-06_opus-5.5_555/review/verify-vs-run.md`）。
- 布局质量：must 级 WL-MECH-001 无法判断（J2 插口朝向未知），修改建议是在 `meta.layout.connectors` 里补 J2 的 facing 声明。
- 没有找到官方 Skill 时，官方检查记为“跳过”，结论只看其余关卡；加 `--require-official` 则算不通过。

## 3. 规格的尺寸默认值（任务 03b 修改）

默认尺寸上限取 55 × 40 mm，因为 L1 模板需要 54 × 37 mm，理由见 `boards/555-breathing-typec/README.md` 第 1 节。

`golden/spec.json` 的问题 Q2、Q3 是板子长、宽的上限。用户没有说尺寸，默认值本来就是假设。默认值从 50、30 mm 改为 55、40 mm，原因如下：

- 4 个 M2.5 接地孔的四角方形区加上 6 个块的外框，约 1384 mm²；
- 50 × 30 mm 的板子是 1500 mm²，只剩 8 % 给块间距和走线，排不下。

用户给出更小的上限时，L1 在第 3 步就报 L1-B04（板模板超过尺寸上限），提示回第 2 步问用户能否放宽；第 6 步的 FP-D02 作为兜底。

