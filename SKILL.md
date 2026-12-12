---
name: wishboard
description: 许愿式硬件开发：把用户的一句话需求（“做一块锂电池供电的 555 呼吸灯板”）一步步变成经过检查的嘉立创EDA工程。模型只做选择和填空，数值由 wish calc 算，每一步由 wish check 验收，进度存在工作目录里，可以断点续跑。
---

# WishBoard 许愿板

## 1. 什么时候用

用户用自然语言描述一块想要的电路板（功能、供电、接口、尺寸、预算），希望得到原理图、PCB 和生产文件时用。
适合两层、器件不多的小板。用户只是问电路知识、或者已经有完整原理图只想画 PCB 时，不需要走这套流程。

## 2. 铁律

1. **每一步先运行 `wish next`**，照着打印出来的步骤卡做。步骤卡说写什么文件、什么格式、怎么验收；不要凭记忆做。
2. **写完运行 `wish check`**。不通过就按每条问题的“修改”逐条改，再 check。连续 3 次不通过时，按 `wish next` 给的二选一处理，不要继续猜。
3. **不手改工具生成的文件**：`state.json`、`reports/`，以及工具步骤生成的 `design.json`。工具写回 `spec.json` 的问题和矛盾也不要删。
4. **需要数值时用 `wish calc`**（555、充电电阻、LED 限流、RC、LDO 功耗、续航、E 系列、线宽），不要心算。
5. **不能自己宣布完成**：以 `wish verify` 的总结论为准。verify 通过只算“已校验”；第 10 步 export 也通过、且文件没有再改，才算“完成”（done）。
6. **有问题时一次性问用户**：把 `spec.json` 里的全部问题一起问完；工具标为“矛盾”的问题必须由用户决定，不能替用户选。

命令都在本仓库根目录运行，写作 `node bin/wish.js <子命令>`（下文简写为 `wish`）。不清楚参数时加 `--help`（或 `-h`），例如 `wish check --help`、`wish calc 555 --help`。

```bash
wish init --work <目录> --wish "用户原话" [--level L1|L2|L3]
wish next --work <目录>      # 当前步骤卡
wish check --work <目录>     # 验收当前步骤；确认步骤无人可问时加 --assume-defaults
wish status --work <目录>    # 十个步骤的状态
```

## 3. 十个步骤

| # | 步骤 | 谁做 | 产出 |
|---|---|---|---|
| 1 | spec | 模型 | `spec.json`：规格、量化指标、约束、问题 |
| 2 | confirm | 模型问用户 | `spec.json` 的 `answers` |
| 3 | architecture | 模型 | `blocks.json`：选功能块、填参数、接网络 |
| 4 | compose | 工具 | `design.json`（无布局） |
| 5 | floorplan | 模型（L1 跳过） | `floorplan.json` |
| 6 | expand | 工具 | 展开布局 |
| 7 | route | L1、L2 工具（`wish route`）；L3 模型 + 工具补齐 | 走线（`routes.json`） |
| 8 | build | 工具（需要客户端） | `.eprj3` 工程 |
| 9 | verify | 工具 | `reports/verify.md` |
| 10 | export | 工具（需要客户端） | Gerber、BOM |

当前实现情况：

- 第 1～7、9 步离线可用。功能块库有 7 个块（`wish blocks list`），L1 有一块整板模板（`wish boards list`）。
- 第 7 步 L2 由离线布线器 `wish route` 自动布线，不再依赖客户端。布不通时检查结果给出 2～4 个选项，照选一个改，再 check。
- 第 8 步 build、第 10 步 export 需要嘉立创EDA专业版 ≥ 4.1.126，由 `wish check` 直接调用客户端完成（构建、泪滴、铺铜、两种 DRC、截图；导出并核对）。
  没有客户端时 `wish next`、`wish check` 会说“离线部分（第 1～7、9 步）已经完成，可以停在这里”，这不算失败。

`wish next` 遇到需要客户端而本机没有的步骤，会明确说“现在停下”。照做即可，不要自己补，也不要自己打开客户端。

## 4. 能力档位

| 档位 | 什么时候用 |
|---|---|
| L2（默认） | 一般情况。模型写布局；块间走线由离线布线器 `wish route` 自动完成 |
| L1 | 当前模型或平台能力较弱、上下文较短、容易写错 JSON 时。不做布局，用固定板模板（`blocks.json` 写 `"board"`，只改参数） |
| L3 | 能力强的模型，想自己定某些走线时：只写这些，其余由 `wish route` 补齐 |

切换：`wish level --work <目录> L1`。连续 3 次不通过时，`wish next` 也会建议降一档。

## 5. 与其他 Skill 的关系

- **官方 easyeda-eprj3 Skill**（`~/.claude/skills/easyeda-eprj3`）：负责 `design.json` 的字段、`.eprj3` 工程的生成和官方检查。
  `wish verify` 调用它的离线检查脚本（只在临时副本上）；第 8 步（任务 04）将调用它生成工程。
  需要查 design.json 某个字段怎么写时，读它的 `docs/format-reference.md`。平时不需要直接读它。
- **布局子 Skill**（`skills/wishboard-layout/`）：怎样布局才合理。到第 5 步（floorplan）或用户要求检查布局时读它的 `SKILL.md`；
  布局好不好由 `wish lint-pcb` 判断。
- **文件格式**：`wish schema spec|blocks|block|floorplan|routes` 打印字段表；详细说明在 `docs/`。

## 6. 安装和运行前提

- Node.js ≥ 20。没有第三方依赖，不需要 `npm install`。
- 官方 easyeda-eprj3 Skill：放在 `~/.claude/skills/easyeda-eprj3`（或用环境变量 `WISH_EPRJ3_DIR` 指定）。没有它时第 1～3 步照常工作，
  `wish verify` 的官方检查记为“跳过”。
- 嘉立创EDA 专业版客户端：第 8 步（生成工程）、第 10 步（导出生产文件）需要；其余步骤不需要（第 7 步的布线由离线的 `wish route` 完成；
  客户端自动布线只作备用：任务 04 实测它不按声明的线宽、连 GND 也走线，lint 明显差于 `wish route`，不接进流水线，见 `docs/route.md` 第 7 节）。

## 7. 出错时

- `wish check` 的每条问题都有代码（例如 `SPEC-C01`）、位置、问题和修改方法，照“修改”做。
- 退出码：0 通过，1 不通过，2 输入错误（命令写错、文件不存在、步骤尚未实现）。
- 代码含义：
  - `docs/spec.md`：SPEC-、CONF-；
  - `docs/blocks-format.md`：ARCH-、L1-；
  - `docs/layout.md`：COMP-、FP-、EXP-、RTE-、DL-；
  - `docs/verify.md`：VER-；
  - `docs/pipeline.md`：流水线。
