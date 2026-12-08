# 用例 01：锂电池供电的 555 呼吸灯，Type-C 充电

**用途**：官方练习题的主线用例。验证 WishBoard 能把一句话需求整理成规格、问清缺失的信息，并（流水线完成后）产出指标达标、通过检查的板子。

| 文件 | 内容 |
|---|---|
| `wish.txt` | 用户原话：做一块锂电池供电的 555 呼吸灯板，要能 Type-C 充电 |
| `golden/spec.json` | 第 1 步的规格（按 `schemas/spec.schema.json` 编写）。指标与基线一致：呼吸周期 3～6 s（基线 4.90 s），充电电流 0.25～0.4 A（基线 0.308 A） |
| `expected.json` | 验收标准：回放应停在哪一步、哪些步骤通过、应出现的问题和假设；流水线完成后 verify 必须通过的关卡和指标范围 |

## 1. 回放

不需要模型，也不需要嘉立创EDA客户端。在仓库根目录运行：

```bash
node bin/wish.js case run 01 --replay
```

预期（退出码 0）：

```
  ✓ 第 1 步 spec：通过（提醒 SPEC-C05）　[放入 golden/spec.json]
  ✓ 第 2 步 confirm：通过　[--assume-defaults]
  ■ 停在第 3 步 architecture：待实现（任务 03b：真正的功能块库与 golden/blocks.json）
……
结论：与预期一致
```

- 第 1 步的提醒 SPEC-C05 是“没有成本目标”，工具自动加入问题 Q-COST。
- 第 2 步没有人可以回答，按 `--assume-defaults` 用默认值，并在 `assumptions` 里记下 A-Q1…A-Q4、A-Q-COST。
- **停在第 3 步是本阶段的正常结果**：真正的功能块库由任务 03b 编写，届时补上 `golden/blocks.json`。

加 `--keep` 保留临时工作目录，可以用 `wish status --work <目录>` 查看状态；加 `--level L1` 用 L1 档回放。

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
  ✗ 不通过　  布局质量：质量分（通过率）10/31（32.3 %）；must 级不通过 4 条、无法判断 1 条（都算不通过）；should 级不通过 12 条、无法判断 2 条（不卡关，只计入通过率）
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
