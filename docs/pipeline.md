# 流水线与断点续跑

WishBoard 把“许一个愿望 → 得到一块经过检查的板子”拆成 10 步。模型每一步只做一件小事：读步骤卡、写一个文件、
运行检查。数值由工具算，每一步由工具验收，进度存在工作目录的 `state.json` 里，所以中途断开、换模型都能接着做。

## 1. 命令

所有命令都在仓库根目录运行，写作 `node bin/wish.js <子命令>`（下文简写为 `wish`）。每个子命令都支持 `--help` 和 `-h`：
打印用法、参数和一个可以直接复制运行的例子（≤ 30 行，退出码 0）；`wish calc <种类> --help` 还列出这一种计算的全部参数和单位写法。

### 1.1 流水线命令

| 命令 | 作用 | 退出码 |
|---|---|---|
| `wish init --work <dir> --wish "原话" [--level L1\|L2\|L3]` | 新建工作目录，写入 `wish.txt` 和 `state.json`；也可以用 `--wish-file <文件>` | 0 成功；2 目录已存在或参数错误 |
| `wish next --work <dir>` | 打印当前步骤的步骤卡（≤ 60 行）：要写什么文件、格式、示例、检查命令 | 0；2 不是工作目录 |
| `wish check --work <dir> [--step <id>] [--assume-defaults]` | 检查当前步骤（或指定的已完成步骤），通过则推进 | 0 通过；1 不通过；2 输入错误或该步骤尚未实现 |
| `wish status --work <dir> [--json]` | 列出 10 步的状态、尝试次数和实现情况。**只读**：不写 `state.json`；产出文件被改过时只显示变化（`--json` 里 `pendingChanges: true`），并提示用 `wish check` 记录 | 0；2 |
| `wish level --work <dir> L1\|L2\|L3 [--reason "原因"]` | 切换能力档位（见第 3 节）。在 `state.json` 的 `history` 里记一条：旧档位、新档位、时间、原因（不写记为“未说明”） | 0；2 档位写错 |

### 1.2 辅助命令

| 命令 | 作用 | 退出码 |
|---|---|---|
| `wish schema <spec\|blocks\|block\|floorplan\|routes\|teardrops\|route-plan> [--json]` | 打印文件格式的字段表；`--json` 打印完整 JSON Schema | 0；2 格式名写错 |
| `wish blocks list` / `wish blocks show <块 id> [--json]` | 列出功能块库；查看一个块的参数、端口和实例模板（第 3 步用）。查找目录见环境变量 `WISH_BLOCKS_PATH` | 0；2 块 id 不存在 |
| `wish calc <种类> …` | 指标计算，种类：`555`、`rprog`、`led`、`rc`、`ldo`、`battery`、`series`（E 系列取值）、`trace-width`。详见 `docs/metrics.md` | 0；1 结果超出器件极限；2 参数错误 |
| `wish verify …` | 校验汇总（第 9 步），见 `docs/verify.md` | 0 通过；1 不通过；2 |
| `wish case list` / `wish case run <id> --replay` | 列出用例；用 golden 文件回放并与 `expected.json` 比较，见 `docs/verify.md` 第 4 节 | 0 一致；1 不一致；2 |
| `wish lint-pcb …`、`wish trace-width …` | 布局质量检查、IPC-2221 线宽（任务 02） | 见 `--help` |
| `wish block check <块 id>`、`wish boards list\|show` | 功能块自检；L1 整板模板，见 `docs/blocks-format.md` 第 10 节、`docs/layout.md` 第 5 节 | 0；1；2 |
| `wish compose …`、`wish expand …`、`wish drc-lite …` | 第 4、6 步的单独版和离线铜间距预检，见 `docs/layout.md` | 0；1；2 |
| `wish route --design <d> --geometry <g> [--plan <p>] [--only <目标>] [--out <o>] …` | 离线布线器（第 7 步 L1～L3 用的就是它），支持意图规划 `route-plan.json`（[route-plan.md](route-plan.md)）、`plan-check`、局部重布 `--only` 与预览，见 [route.md](route.md) | 0 全部布通；1 有网络布不通或规划冲突；2 输入错误 |

### 1.3 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `WISH_BLOCKS_PATH` | 额外的功能块目录，多个用系统路径分隔符（Windows `;`，其他 `:`）隔开；排在仓库 `blocks/` 前面，同名的块取先找到的。测试用它指向 `test/fixtures/blocks/` | 只用仓库的 `blocks/` |
| `WISH_CASES_DIR` | 用例目录，换掉仓库的 `cases/`（`wish case list`、`wish case run` 都用它）。测试用它放一份改过 `expected.json` 的用例，验证“不一致时退出码 1” | 仓库的 `cases/` |
| `WISH_EPRJ3_DIR` | 官方 easyeda-eprj3 Skill 的目录，`wish verify` 的官方检查和第 8、10 步的客户端操作优先用它 | 依次找 `~/.claude/skills/`、`~/.codex/skills/`、`~/.agents/skills/` 下的 `easyeda-eprj3` |
| `WISH_NO_CLIENT` | 设为 `1` 时当作没有客户端：第 8、10 步停下并提示“需要嘉立创EDA专业版 ≥ 4.1.126……”，需要客户端的测试跳过 | 不设（有官方 Skill 就用客户端） |

## 2. 十个步骤

| # | id | 谁来做 | 写的文件 | 实现情况 |
|---|---|---|---|---|
| 1 | spec | 模型 | `spec.json` | 已实现（任务 03） |
| 2 | confirm | 模型问用户 | `spec.json` 的 `answers` | 已实现（任务 03） |
| 3 | architecture | 模型 | `blocks.json` | 已实现；功能块库 7 个块（任务 03b）；L1 写整板模板 `board` |
| 4 | compose | 工具 | `design.json`、`geometry.json`、`bom.json` | 已实现（任务 03b） |
| 5 | floorplan | 模型 | `floorplan.json` | 已实现（任务 03b）；L1 跳过，用板模板 |
| 6 | expand | 工具 | `design.json` 的坐标 | 已实现（任务 03b） |
| 7 | route | L1 工具（保留板模板少量人工走线 + `wish route`）／L2 工具（`wish route`）／L3 模型写 `routes.json` + 工具补齐 | `routes.json`、`design.json`、`geometry.json` | 已实现：L1～L3 均由离线布线器 `wish route` 自动布线或补齐（任务 03c～03g） |
| 8 | build | 工具（需要嘉立创EDA客户端） | `project/*.eprj3`、`reports/`（构建、几何比较、泪滴、铺铜、两种 DRC、回读、截图） | 已实现（任务 04），见 [client.md](client.md) |
| 9 | verify | 工具 | `reports/verify.json`、`verify.md` | 已实现（任务 03） |
| 10 | export | 工具（需要客户端） | `outputs/`（Gerber 和钻孔、BOM、坐标文件）、`reports/export.json` | 已实现（任务 04），见 [client.md](client.md) |

“工具”步骤由 `wish check` 直接执行；未实现的步骤，`wish next` 会说明“尚未实现，现在停下”，`wish check` 返回 2。
第 4～7 步的细节见 [layout.md](layout.md)。

已实现的步骤也可能前提不满足。步骤实现（`src/pipeline/impl/<id>.js`）可以导出 `blocked(ctx)`：返回一句原因表示现在做不了，
返回 `null` 表示可以做。例如：

- 第 3 步 architecture 在功能块库为空时返回“功能块库是空的”。这时 `wish next` 在步骤卡头部写
“现在停下：<原因>。向用户报告……”，让模型停下并向用户报告，而不是反复尝试。

（第 7 步 route 在 L2 档位以前也是这样停下、等客户端自动布线；任务 03c 起由离线布线器完成，不再停下。）

**第 5 步看图（L2、L3）**：`wish check` 检查 `floorplan.json` 时，无论通过与否，都在工作目录生成 `reports/placement.svg` 和 `reports/placement.png`。先看功能块虚线框、块内器件和块间飞线，再结合终端清单与原有检查明细修改。红框表示错误，未摆位号列在图下。飞线取各网络最小生成树中跨块的边；地网只统计不画，最长的 5 根非地飞线按清单编号。`reports/placement.json` 保存本次统计和已摆位号，仅在两次已摆位号集合相同时对比。没有可用浏览器或 PNG 生成失败时只出 SVG 并说明；出图不改变原检查结论。

### 2.2 第 8、10 步：需要客户端（任务 04）

- 两步都由 `wish check` 执行，所有客户端操作经 `src/client/index.js` 一个入口，命令日志编号写进 `<work>/logs/`（目录是 `logs/index.md`）。
  流程、报告文件和判定条件见 [client.md](client.md)。
- **找不到客户端或版本低于 4.1.126**（没有官方 Skill、`eda.js doctor` 连不上、或设了 `WISH_NO_CLIENT=1`）：
  `wish next` 在步骤卡头部写“现在停下”，`wish check` 打印
  “需要嘉立创EDA专业版 ≥ 4.1.126。离线部分（第 1～7、9 步）已经完成，可以停在这里。”并返回 2。
  这一次不记检查结果、不算失败（`state.json` 不变）。`wish case run --replay` 离线回放也停在第 8 步（“需要客户端”）。
- 第 8 步不通过时，错误按“位置 / 问题 / 修改”写，修改指明要改的功能块或文件；不要手改 `design.json`、`project/`。

### 2.3 重建规则（任务 04）

`design.json` 改过以后，第 8 步及以后的结果全部作废（`state.json` 里第 8 步回到 pending，`verified` 清掉）。
重新运行第 8 步时：

1. 工程已存在就加 `--force` 重新构建（官方 `build.js` 从 `design.json` 重新生成全部记录，工程里旧的铜都会丢）；
2. 泪滴、铺铜是在客户端里生成的，不在 `design.json` 里，重建后**一律重做**；`reports/img/` 里的旧截图先删掉再重拍；
3. 客户端 PCB DRC、原理图 DRC、回读都重新做，`reports/` 里对应文件被覆盖；
4. 第 9 步 verify 的“客户端检查”关卡只认第 8 步通过之后的结果：第 8 步回到 pending 时，`reports/` 里的旧结果按“已过期”跳过。

不要在客户端里手工修改工程：重建会把手工修改全部丢掉。

### 2.1 第 7 步 route（任务 03c～04e）

| 档位 | `wish check` 做什么 | 模型做什么 |
|---|---|---|
| L1 | 不变：保留板模板 `routes.json` 中显式声明的人工走线（如有），其余块间网络由 `wish route` 单方案自动布线、清理块模板未用死头、写泪滴声明、补 GND 扇出与缝合过孔并复核（不用多方案、不复查） | 什么都不用写 |
| L2 | 用多方案并行布线（`wish route --variants`），清理死头、写泪滴声明、打 GND 扇出与缝合过孔，逐段复核，布通即通过 | 运行 check；不通过时照卡片选项改一个；可选运行 `wish route review start --work <目录>` 看图微调（默认 3 轮） |
| L3 | `routes.json` 改为可选（可不写，也可事先手写关键走线或 `route-plan.json`）；先多方案布线并自动初始化 `<work>/review/`，要求模型看过图（`review show`）并执行 `review done --reason` 后再次 `check` 才通过（改 0 轮也可以，但须写理由） | 看图并按需改线（默认 8 轮，见 [route-review.md](route-review.md)），执行 `review done --reason` 后 `check` |

- **复查采用版本不冲掉（任务 04e 第 5.1 节与审核意见第 3 节）**：
  - `wish route review done --work <w>` 把采用版本写回 `routes.json`，并记录输入哈希（只含布线前的设计、几何和规划；布线器版本与方案数只记录、不参与比较，工具升级或调整 `WISH_ROUTE_VARIANTS` 不会冲掉已确认版本）与 `review/adopted-design.json` 快照的完整 SHA-256 哈希；若采用了规划，同步写回 `<work>/route-plan.json`；
  - 再次运行第 7 步时，若输入哈希与 `routes.json` 内容未变，直接恢复该版本复核 DRC 与连通性，不重布，`design.json` 逐字节不变（若 `design.json` 对不上则先校验快照完整内容哈希，快照也对不上时忽略快照并从 `routes.json` 重新展开）；
  - 若输入变了（例如改了 `floorplan.json` 或 `route-plan.json`），重新布线：模型亲手画的线（来源 `model`）仍然合法的保留，不合法的去掉并逐条说明；其余复查修改作废，提示可重新复查；
  - 功能块内部的模板走线不开放修改（`edits` 点到时拒绝并指明所属功能块）；在流水线目录里直接运行 `wish route edit` 继续拒绝，提示改用 `wish route review`。
- **可选布线规划 `route-plan.json`（任务 04d2）**：
  - 工作目录里存在 `<work>/route-plan.json` 时，第 7 步会自动先做 `plan-check`（有格式/引用错误或物理冲突时报错 `RTE-P01` 并停止），校验通过后将其传给 `wish route --plan` 执行布线；
  - `state.json` 跟踪 `route-plan.json`、`routes.json`、`design.json` 的哈希，任何变动按现有规则使对应步骤与 `verified`（已校验）失效并可在重新验证后恢复。
- **失败试选项**：布不通时 `RTE-R01` 与试选项逻辑不变，试选项始终只跑单方案（不用多方案）。
- 布通：`routes.json` = 模型写的条目 + 工具条目（带 `"auto": true`）；按它重新展开，再见缝补 GND 缝合过孔（L2、L3 的缝合过孔从第 6 步挪到这里，
  免得先占掉块间通道），写 `design.json`、`geometry.json`；然后 drc-lite 没有错误、整板完全连通才算通过。
  `meta.wishboard.routing` 记布线器版本、网格、输入哈希、每个网络的结果、收窄位置和工具走线的下标范围；耗时只写在 `reports/route.json`
  （写进 design.json 会让同样的输入得到不同的文件）。
- 重新运行时只替换 `auto` 条目，模型写的走线不动。
- 布不通：每个布不通的网络一条 `RTE-R01`，写明要连的两个岛、卡在哪里（坐标、层、挡路的实例或器件、通道需要多宽实际多宽），
  以及 2～4 个选项。改 `floorplan.json` 的选项都在一份副本上真的试过（平面布局检查 → 展开 → 布线），只留能布通的，标“已试过”；
  最后一个选项总是“把错误原文发给用户”。这时 `design.json`、`routes.json` 不动，完整报告写在 `reports/route.json`。
  被禁布区完全隔开时只报告：禁布区是机械约束或用户约束，不能改，也不作为选项；最后一项写明被哪块禁布区隔开、它来自哪里。
- 绕远：不设硬上限。走线长度超过曼哈顿距离 3 倍的连接，`check` 输出里单独列一条提醒 `RTE-W01`（警告，不算失败）；
  1.3～3 倍的写进 `reports/route.json`，由 lint 的 WL-RTE-004 判定。
- 模型照选项改了 `floorplan.json` 再 check：状态机发现第 5 步负责的文件变了，回到第 5 步重新检查（作废第 5～7 步），
  再依次走到第 7 步。这条路径有测试（`test/route-pipeline.test.js`）。
- `wish next` 的步骤卡用 `{{route_options}}` 把上一次的失败报告和选项原样列成选择题。

## 3. 能力档位

| 档位 | 适用 | 区别 |
|---|---|---|
| L1 | 弱模型、上下文短的平台 | 不做 floorplan，用固定板模板；模型只做选择题和填空 |
| L2（默认） | 一般模型 | 模型写布局 `floorplan.json`；块间走线由离线布线器 `wish route` 自动完成（客户端自动布线的实测结论见 [route.md](route.md) 第 7 节和 [route-bench.md](route-bench.md) 的 B4） |
| L3 | 强模型 | 模型自己写 `routes.json` 里要亲自定的走线，其余由 `wish route` 补齐 |

切换档位时，新档位不适用的步骤记为跳过，第 5 步及以后已通过的步骤重新检查。

## 4. state.json

```json
{ "schema": "wishboard-state/1", "level": "L2", "current": "export", "done": false,
  "verified": { "at": "…", "hashes": { "spec.json": "…", "design.json": "…", "geometry.json": "…", "project/": "…" } },
  "steps": { "spec": { "status": "passed", "attempts": 2, "failures": 0,
                       "last": { "at": "…", "ok": true, "errors": 0, "warnings": 1, "codes": ["SPEC-C05"] } } },
  "files": { "spec.json": { "hash": "…", "by": "spec", "at": "…" } },
  "history": [ { "at": "…", "event": "check", "step": "spec", "ok": true, "detail": "0 个错误，1 个提醒" },
               { "at": "…", "event": "level", "from": "L2", "to": "L1", "reason": "第 1 步连续 3 次不通过", "detail": "…" } ] }
```

- `current` 永远是“当前档位下第一个还没通过的步骤”，由工具计算，不要手改。
- 步骤通过时记下它负责的文件的哈希。之后如果这些文件被改了，下次 `next` / `check` 会从负责该文件的最早步骤重新开始，
  并说明原因（例外：当前步骤本身负责的文件，比如 confirm 会改 `spec.json`）。
- 某一步不通过时，它之后已通过的步骤作废。
- `failures` 是连续失败次数。达到 3 次时，`wish next` 不再让模型继续猜，而是给出二选一：降一档重来
  （步骤卡里给出带 `--reason` 的 `wish level` 命令），或者把检查结果原文发给用户。L1 已是最低档，只给第二个选项。
- `history` 只追加：`check`（每次检查）、`reset`（作废了哪些步骤、为什么）、`level`（换档：`from`、`to`、`reason`、`at`）。

### 4.1 已校验和完成（两级）

| 字段 | 什么时候写 | 什么时候清掉 |
|---|---|---|
| `verified = { at, hashes }` | 第 9 步 verify 总结论通过。`hashes` 是工作目录里 `spec.json`、`design.json`、`geometry.json`（及存在时的 `route-plan.json`）的哈希；有 `project/` 时再加整个工程目录的哈希（只记存在的文件） | verify 之后这些文件被改过、增删过（含新增、修改或删除 `route-plan.json`）；verify 重新检查不通过；更早的步骤作废 |
| `done = true` | 第 10 步 export 通过，**并且**上面这些文件的哈希仍与 `verified` 一致 | 同上 |

- verify 之后文件又被改过：下次 `status`、`next` 或 `check` 时工具发现哈希变了，清掉 `verified`，记下 `verify_stale = { at, files }`，
  第 9、10 步回到待做。`status` 和 `next` 都提示“已校验，但之后文件有改动，需要重新 verify（改动：…）”，直到 verify 再次通过。
- `wish status` 分两行显示：“已校验：是／否”和“完成：是／否”。
- 第 10 步 export（任务 04）导出后自动核对四项（外框、钻孔数、BOM、坐标文件，见 [client.md](client.md)），全部通过、
  并且文件哈希与 `verified` 一致，才写 `done = true`。没有客户端时停在第 10 步，“完成”一行是“否”。

## 5. 检查结果的格式

每个问题都有编号、代码、位置、说明和修改方法：

```
✗ E1 [SPEC-C01] 位置：power.rails[1]（V12_OUT）
     问题：电源轨 V12_OUT 需要 11.4 V～12.6 V，比所有输入电压（最高 5.25 V）都高，只能靠升压得到；但约束 C1（“不允许用升压芯片”）不允许升压。这是需求本身的矛盾
     修改：不要自己改需求：把问题 Q-C01-V12_OUT 问用户（选项已写进 spec.json 的 questions），回答写进 answers，再按回答修改 spec（删掉约束、改输入电压或改负载电压），然后重新 check
```

（取自用例 04 的实际输出。）

`E` 是错误（不通过），`W` 是提醒，`I` 是说明。代码前缀：`SPEC-` 规格，`CONF-` 确认，`ARCH-` 架构，`FP-` 平面布局，`EXP-` 展开（第 10 步导出也用 `EXP-X`、`EXP-C-`），`RTE-` 布线，`BLD-` 构建，`VER-` 校验。

## 6. 步骤卡

步骤卡在 `skills/wishboard/steps/<id>.md`，每张 ≤ 60 行（测试会断言）。卡里可以用这些占位符：
`{{wish}}`（命令前缀）、`{{work}}`、`{{level}}`、`{{wish_text}}`（用户原话）、`{{questions}}`（待问的问题，由工具列出）、
`{{route_options}}`（第 7 步上一次布不通时的失败报告和选项；没有失败时这一行连同后面的空行一起删掉）。
