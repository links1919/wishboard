---
name: wishboard
description: 检查、修改嘉立创 EDA 工程，在本机看板上和用户协作摆放与布线，导出新的 .epro2；也可从原理图开始摆放，或用一句话演示硬件设计流水线。
---

# WishBoard 许愿板

模型负责提出方案，WishBoard 负责检查、记录用户决定、读写嘉立创工程。下文 `wish` 是在仓库根目录执行的 `node bin/wish.js`。

## 有原理图，还没有 PCB

用 `wish new 原理图副本.epro2` 建板（多板加 `--board 板名`）。下文 `B` 换成打印出的板目录。运行 `wish ui start --place B`，再 `wish ui wait --place B`。

**过关由用户决定。** 先 `wish stage status --board B`、`wish stage check --board B`，说明还差什么。正式入口是看板按钮；只有用户在对话里明确要求过这一步，AI 才能运行 `wish stage pass --board B`。检查全绿不等于授权。详见[画板五步](docs/stages.md)。

1. **看懂电路**：读 `B/电路要点.md`；`wish nets show --board B` 查看建议，核对引脚后用 `wish nets set --board B --file 角色.json` 写理由。`wish place group --place B --choose 选择.json` 定归属。无待定、无未处理、板框有效，由用户确认。
2. **模块落位**：先摆主件和接口，`wish place check --place B` 核对。主件摆放合法、安装孔合规后由用户确认。
   `wish place modules --place B [--file 主件种子.json] [--out 候选.json]` 生成模块让位候选，保留当前摆放。
   第 2、3 步可用 `wish place try --place B --file 候选.json` 看整板快速试布、未通干线和多孔网所属模块。缺的小件在内存里试摆，不写复查版本。快速试布限制搜索量，最终以第 4 步为准。
3. **小件就位**：`wish place arrange --place B --file 出发摆放.json --out 新摆放.json` 试摆。成员摆放合法、布局 must 失败为零，等用户点“摆放确认，开始布线”。
4. **模块互连**：收到决定后 `wish route review start --place B`，切换到 `wish ui wait --dir B/review`。`wish route review show --dir B/review` 逐题复查。当前版全通、drc-lite 零错误后由用户确认。
   `wish route lock|unlock --place B --net <网络名>` 锁定或解锁网络。
5. **检查交付**：`wish stage check --board B --stage 5` 复核当前版。lint must 失败和 drc-lite 错误都是零，用户确认后再交付。
   `wish stage finish --board B` 生成终审报告和嘉立创 PCB 工程，客户端未跑不能过关。

摆放只改请求里的出发副本，`wish place propose --place B --request r1 --issue 1 --file 新摆放.json`；`wish ui reply --place B --request r1 --file reply.json` 写明 `placement` 编号，等待用户选择。

## 已有 .epro2，要检查或改好

看板直接打开，或用下列命令保留原布线（多板导入加 `--board 板名`；已有复查目录不要重复初始化）：

```sh
wish import 原板.epro2 --out B
wish route review start --design B/design.json --geometry B/geometry.json --dir B/review --keep
wish ui start --dir B/review
wish ui wait --dir B/review
```

- **第 1 步**同上；另查导入报告，差异须经用户明确核对后才可加 `--allow-netlist-diff` 重新导入。等用户确认，跳过第 2～4 步，不重摆、不重布。
- **第 5 步**用 `wish lint-pcb --design B/design.json --geometry B/geometry.json` 看底稿，用 `wish stage check --board B` 查当前版。仍由用户确认，门槛同上。
- 只改用户圈选的问题。按实际编号运行 `wish route review try --dir B/review --request r1 --issue 1 --edits edits.json`，挪器件改用 `--moves moves.json`。`wish route review show --dir B/review --version v1` 逐题验图后，`wish ui reply --dir B/review --request r1 --file reply.json`，再 `ui wait` 等待采用。格式见[看板文档](docs/ui.md)。
- 只导出用户采用且布完的版本。例如 `wish export-epro2 --base 原板.epro2 --design B/review/v1/design.json --geometry B/review/geometry.json --out 改后.epro2`，如有版本自己的几何文件则优先用它。不要覆盖原工程，提醒用户在客户端重建全部铺铜并做正式 DRC。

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
- 五步板运行 `wish place check --place B`；旧考场在目录里运行 `.\wish.cmd place check`，区分合法性与质量建议。
- 汇总校验：`wish verify --work work/demo`，或 `wish verify --design design.json --geometry geometry.json --out reports`。

## 通用规矩

- 不要直接改 `placement.json`。提交候选，采用与否由用户决定。
- 检查结论以工具为准；无法判断不算通过，离线检查不能代替客户端 DRC。
- 用户的话不能越过 DRC、must 级规则和锁定约束。冲突时说明原因，请用户决定下一步。

## 辅助模式（弱模型用）
默认关。模型需要分步引导时，用户可在看板打开，或用 `wish assist on --dir review`（`off` 关闭、`status` 查询；摆放和工作目录分别用 `--place`、`--work`）。
仅在开启时推荐阅读 [布局做法](skills/wishboard-layout/references/)，并按提示选择代摆小件、自动整理、布线规划与自解释。开关不限制手动调用，也不改变检查和十步流程的步骤卡。
在副本上用 `place arrange --targets` 指定目标脚，或用 `place move-group` 刚性移动确定组，见[局部摆件](docs/arrange.md)。
