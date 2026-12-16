---
name: wishboard
description: 检查、修改嘉立创 EDA 工程，在本机看板上和用户协作摆放与布线，导出新的 .epro2；也可从原理图开始摆放，或用一句话演示硬件设计流水线。
---

# WishBoard 许愿板

模型负责提出方案，WishBoard 负责检查、记录用户决定、读写嘉立创工程。下文 `wish` 是在仓库根目录执行的 `node bin/wish.js`。

## 已有 .epro2，要检查或改好

```sh
wish import 原板.epro2 --out imported
wish lint-pcb --design imported/design.json --geometry imported/geometry.json
wish route review start --design imported/design.json --geometry imported/geometry.json --dir review --keep
wish ui start --dir review
wish ui wait --dir review
```

多板工程导入加 `--board 板名`。`--keep` 保留原布线；已有复查目录就直接打开，不重复初始化。
用户圈选后，读请求、整板图和选区，按题号改，不顺手改别处。下面的请求号、题号和版本号以实际输出为准：

```sh
wish route review show --dir review --version v0
wish route review try --dir review --request r1 --issue 1 --edits edits.json
wish route review show --dir review --version v1
wish ui reply --dir review --request r1 --file reply.json
wish ui wait --dir review
```

挪器件用 `--moves moves.json` 代替 `--edits`。逐题验图后再回复，等用户采用或退回。消息格式见 [看板文档](docs/ui.md)。
只导出用户采用且布完的版本。例：`review.json` 的 `current` 为 `v1`，若有 `review/v1/geometry.json` 则用它替换下面的公共几何文件。

```sh
wish export-epro2 --base 原板.epro2 --design review/v1/design.json --geometry review/geometry.json --out 改后.epro2
```

不要覆盖原工程。请用户在嘉立创 EDA 打开新文件，重建全部铺铜，再做正式 DRC。

## 有原理图，还没有 PCB

给用户的正式入口在计划中。目前用空 PCB 的原理图副本，经方式 C 创建摆放目录，输出到整个项目文件夹之外：

```sh
wish exam pack 原理图副本.epro2 --mode C --out D:/board-place
wish ui start --place D:/board-place
wish ui wait --place D:/board-place
wish place propose --place D:/board-place --request r1 --issue 1 --file 新摆放.json
wish ui reply --place D:/board-place --request r1 --file reply.json
```

在请求给出的出发摆放副本上改，回复写 `placement` 编号。等用户确认摆放，再在摆放目录运行 `.\wish.cmd route review start` 进入布线。

## 一句话许愿

这是辅助档的十步演示路径，例如 555 呼吸灯。全程使用同一个 `--work` 目录。
### 铁律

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

## 只想检查

- 有文件：`wish lint-pcb --design design.json --geometry geometry.json`；有已确认的分组可加 `--groups 分组.json`。
- 有摆放目录：在目录里运行 `.\wish.cmd place check`，区分合法性与质量建议。
- 汇总校验：`wish verify --work work/demo`，或 `wish verify --design design.json --geometry geometry.json --out reports`。

## 通用规矩

- 不要直接改 `placement.json`。提交候选，采用与否由用户决定。
- 检查结论以工具为准；无法判断不算通过，离线检查不能代替客户端 DRC。
- 用户的话不能越过 DRC、must 级规则和锁定约束。冲突时说明原因，请用户决定下一步。

## 辅助模式（弱模型用）
默认关。模型需要分步引导时，用户可在看板打开，或用 `wish assist on --dir review`（`off` 关闭、`status` 查询；摆放和工作目录分别用 `--place`、`--work`）。
仅在开启时推荐阅读 [布局做法](skills/wishboard-layout/references/)，并按提示选择代摆小件、自动整理、布线规划与自解释。开关不限制手动调用，也不改变检查和十步流程的步骤卡。
在副本上用 `place arrange --targets` 指定目标脚，或用 `place move-group` 刚性移动确定组，见[局部摆件](docs/arrange.md)。
