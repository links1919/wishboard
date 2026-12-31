# 客户端闭环：第 8 步 build、第 10 步 export（任务 04）

流水线的第 8、10 步需要嘉立创EDA专业版客户端（`lceda-pro` ≥ 4.1.126）和官方 easyeda-eprj3 Skill。
其余步骤（第 1～7、9 步）全部离线。

**用哪份官方 Skill**（两份不混用）：

| 做什么 | 用哪份 |
|---|---|
| 看板、画板五步、取器件、导出 `.epro2` | 总是用仓库自带的 `vendor/easyeda-eprj3/`（2.2.11 版里的几个脚本，没有改动，清单见 [NOTICE](../NOTICE)）。用户装没装官方 Skill 都一样，结果不会因人而异 |
| 十步流水线的第 8、10 步，`wish verify` 的官方检查 | 用户装的完整 Skill，依次找 `~/.claude/skills/`、`~/.codex/skills/`、`~/.agents/skills/` |
| 设了 `WISH_EPRJ3_DIR` | 两类都用指定的那份；目录里脚本不全时退回上面的规则 |

**怎样找客户端**：环境变量 `LCEDA_PRO_CLI` → `PATH` → 默认安装目录 → Windows 的卸载信息里登记的安装目录。全在线模式连不上，会提示改成半离线。用 `wish doctor` 看找到了没有。本文说明这两步做什么、写哪些文件、怎么判定，以及客户端相关的实测结论。

## 1. 原则

- **一个入口**：所有客户端操作都经 `src/client/index.js` 的 `connect()` 得到的对象调用，别的模块不直接运行官方脚本。
- **只用这些官方命令**：`build.js`（`--plan`、`--geometry`、`--force`、`--report`、`--allow-drc`），
  `eda.js` 的 `doctor`、`sch-drc`、`screenshot`、`route`、`run`。不调用 `open.js`、`init.js`，不打开有界面的客户端窗口。
  `eda.js` 每条命令自己开、关一个无界面会话。
- **客户端里运行的脚本是 WishBoard 自己写的**，在 `src/client/scripts/`，经 `eda.js run --file` 执行；
  思路参考基线 `runs/2026-12-06_opus-5.5_555/tools/`（复制改写）。官方 Skill 的文件单独放在 `vendor/`，没有混进来；没有复制 easyeda-agent 的代码。
- **每条命令都记日志**：`<work>/logs/NNN-<标签>.txt`，目录 `logs/index.md`（见第 3 节）。`wish check` 的提示里写日志编号。
- **找不到客户端时停下，不报错**：没有官方 Skill、`eda.js doctor` 连不上、版本低于 4.1.126，或设了 `WISH_NO_CLIENT=1`，
  第 8、10 步都打印
  “需要嘉立创EDA专业版 ≥ 4.1.126。离线部分（第 1～7、9 步）已经完成，可以停在这里。”
  `wish check` 返回 2，`state.json` 不变（不算失败）。

## 2. 模块

| 文件 | 作用 |
|---|---|
| `src/client/index.js` | 唯一入口：找官方 Skill 和客户端、`doctor` 查版本和运行模式、`plan` / `geometry` / `build` / `run` / `schDrc` / `screenshot` / `autoroute` |
| `src/client/runlog.js` | 命令日志（基线 `tools/rl.sh` 的 Node 版） |
| `src/client/stage.js` | 第 8 步 `runBuild`、第 10 步 `runExport` 的流程；`client` 可换成假客户端（测试用） |
| `src/client/scripts/pour.js` | 客户端脚本：按 `meta.layout.pours` 铺铜、删除孤岛、统计铜块和飞线 |
| `src/client/scripts/teardrops.js` | 客户端脚本：画泪滴铜皮（见第 6 节） |
| `src/client/scripts/pcb-drc.js` | 客户端脚本：PCB DRC（`pcb_Drc.check`、`checkDetailed`），并把违规对象的 id 映射到网络、位号 |
| `src/client/scripts/readback.js` | 客户端脚本：读回器件、焊盘（含钻孔）、走线、圆弧、过孔、铜皮、飞线 |
| `src/client/scripts/export.js` | 客户端脚本：导出 Gerber（含钻孔）、BOM、坐标文件（xlsx 和 csv） |
| `src/client/parse.js` | PCB DRC、原理图 DRC、铺铜结果 → 统一 JSON（第 8 节） |
| `src/client/geomcmp.js` | 构建几何与第 4 步几何缓存逐焊盘比较 |
| `src/client/teardrops.js` | 泪滴形状的计算和离线间距复核 |
| `src/client/readback.js` | 回读 → `pcb.tracks` / `pcb.vias`；通孔焊盘钻孔与几何缓存对照 |
| `src/client/exportcheck.js` | 导出文件的四项核对（第 10 节） |
| `src/client/zip.js` | 零依赖的 zip 读写（Gerber 包、xlsx） |
| `src/blocks/holes.js` | `wish block holes`：把回读的钻孔写回功能块缓存 |
| `src/cli/commands/readback.js` | `wish readback`：客户端工程的铜 → `design.json`（客户端自动布线、任务 05 的增量修订用） |

## 3. 命令日志

```
$ node C:/Users/…/easyeda-eprj3/scripts/build.js --design … --dir … --report … --allow-drc
# cwd: C:/Users/…/easyeda-eprj3
# start: 2026-12-11 20:25:43
<标准输出>
# stderr:            ← 只有 stderr 非空时才有
<标准错误>
# exit: 0  end: 2026-12-11 20:27:40  elapsed: 117.2 s
```

`logs/index.md` 每条命令一行：编号、标签、退出码、开始时间、耗时、文件。外层命令（例如运行记录里的 `wish check`）
和它内部的客户端命令写在同一个目录：外层先占编号，内层依次往后编，所以 `index.md` 里外层那一行排在内层之后。

## 4. 第 8 步 build 的流程

| # | 做什么 | 写出 | 不通过时的代码 |
|---|---|---|---|
| 1 | `build.js --plan` 离线预检，不通过就不启动构建 | — | `BLD-P01` |
| 2 | `build.js --geometry` 导出构建后的几何，与第 4 步的 `geometry.json` 逐焊盘比较（> 0.1 mil 列出，指明功能块） | `reports/geometry-built.json`、`geometry-compare.json` | `BLD-G01`～`G03` |
| 3 | `build.js` 构建；工程已存在时加 `--force`；声明了铺铜时加 `--allow-drc`（见下） | `project/*.eprj3`、`reports/build.json` | `BLD-B01`、`B02` |
| 4 | 泪滴（第 6 节），再铺铜、删除孤岛（第 7 节） | `reports/teardrops.json`、`pour.json` | `BLD-T01`、`T02`（提醒）；`BLD-R01`～`R03` |
| 5 | 客户端 PCB DRC、原理图 DRC | `reports/pcb-drc.json`、`sch-drc.json` | `BLD-D01`、`D02`；`BLD-S01`、`S02` |
| 6 | 截图（整板、原理图，再加局部放大：泪滴、连接器和开关、一个安装孔）；回读工程，列出通孔焊盘的钻孔 | `reports/img/pcb.png`、`sch-*.png`、`zoom-*.png`；`reports/readback.json`、`holes.json` | `BLD-I01`、`I02`、`BLD-H01`（提醒） |

汇总写 `reports/client.json`（第 9 步 verify 的“客户端检查”关卡读它和上面的报告）。

**通过条件**：构建成功；几何比较没有 > 0.1 mil 的差异；客户端 PCB DRC 0 违规；铺铜网络（GND）全部连通。
原理图 DRC 只把 fatal、error 当错误（警告照列）。截图、回读失败只是提醒。

**`--allow-drc` 的理由**：GND 靠铺铜连通，铺铜在构建之后才做，所以构建时官方本地 DRC 必然报 D004（GND 未布通），
不加 `--allow-drc` 构建就停下。加了以后，`stage.js` 逐条复核 `reports/build.json` 里的 DRC 结论：
铺铜网络的 D004 记为说明（铺铜后由客户端飞线确认），其余错误照常报 `BLD-B02`。

**失败输出**：每个问题都是“位置 / 问题 / 修改”。例如几何差异：

```
✗ E1 [BLD-G01] 位置：U3.1（功能块 astable-555-cmos，块内位号 U1）
     问题：几何缓存与构建结果不一致：at 缓存 …、构建 …，差 0.2 mil
     修改：功能块 astable-555-cmos 的几何缓存（blocks/astable-555-cmos/block.json 的 geometry）过期：…
```

## 5. 重建规则

见 [pipeline.md](pipeline.md) 第 2.3 节：`design.json` 改过以后第 8 步及以后作废；重建用 `--force`，泪滴、铺铜、截图一律重做。

## 6. 泪滴

客户端 4.1.126 **没有泪滴 API**：在客户端里遍历全部 119 个 `eda` 类的方法名，没有带 “tear” 的
（工程文件格式里也只有一个 `TEARDROP` 显示开关）。所以泪滴用备用方案：**同网络的小块铜皮（FILL）**。

- 位置：`meta.layout.teardrops`（第 7 步布线时按实际 T 形接头写入）。每处找到“主干”（穿过接头的那段走线，或一对共线的线段）
  和“分支”，在分支一侧画一个梯形：底边沿主干，宽 `kb × 分支线宽`；高 `L = min(kl × 分支线宽, 分支线段长 / 2)`，收到分支线宽。
  依次试 `(kl, kb) = (2, 1)、(1.5, 1)、(1.5, 0.75)、(1, 0.75)、(1, 0.5)`，取第一个通过离线间距复核的。
- 离线间距复核：梯形每条边用 drc-lite 的障碍物（`querySegment`）检查到其他网络铜的距离 ≥ 设计规则的间距（默认 10 mil）。
  都不行就不画，报 `BLD-T01` 提醒（不影响通过）。
- 客户端：`pcb_PrimitiveFill.create(层, 多边形, 网络)`。**多边形必须闭合**（最后一点等于第一点），否则返回 `undefined`。
  画之前删掉旧的带网络的 FILL（重建后本来也没有）。
- 泪滴在铺铜之前画，铺铜按同网络连接它们。

## 7. 铺铜和孤岛

- 按 `meta.layout.pours`（例如 `{ net: "GND", layers: [1, 2] }`）每层建一个铺铜边框：板框内缩 20 mil 的矩形。
- 先保留孤岛铺一次（`preserveSilos = true`，`rebuildAllCopperRegions`），读出每层铜块；
  再改成删除孤岛重铺一次，读出铜块。**孤岛数 = 前后铜块数之差**（以客户端自己的判定为准）。
- 连通：铺铜后读飞线（`pcb_Document.getRatlines`），某网络没有剩余飞线才算它的焊盘全部连通。
- 单位：铜块的路径（`getState_PourFills()[i].path`）是 10 mil 一个单位，`pour.js` 自动换算成 mil。

## 8. 统一的 DRC 格式

`reports/pcb-drc.json`、`sch-drc.json`：

```json
{ "source": "client-pcb", "ok": false, "complete": true, "ruleSet": "JLCPCB Capability(Two Layers Board)",
  "count": 1, "byRule": { "Safe Spacing": 1 },
  "violations": [ { "rule": "Safe Spacing", "net": "PROT_BAT_N/PROT_FET_D", "refs": ["Q1.8"], "at": [1434.6, 889.9],
                    "layers": [1], "objects": [ { "id": "…", "type": "fill", "net": "PROT_BAT_N" }, … ] } ],
  "summary": "…" }
```

客户端的 `checkDetailed` 不给网络名，`pcb-drc.js` 把违规对象的 id 对照焊盘、过孔、走线、铜皮查出网络和位号。

## 9. 几何比较

构建后的几何（`build.js --geometry`）与第 4 步缓存的 `geometry.json` 逐个器件、逐个焊盘比较位置、尺寸（容差 0.1 mil）；
只有构建几何给出了钻孔信息时才比较层和钻孔（官方 `--geometry` 对库器件不输出钻孔）。差异按 `meta.wishboard.refMap`
找到所属功能块，修改建议指向 `blocks/<块>/block.json` 的几何缓存。

## 10. 通孔焊盘的钻孔

官方 `--geometry` 对库器件（连接器、开关）不输出钻孔，所以功能块的几何缓存把它们的通孔焊盘记成了贴片焊盘。
构建出的工程里有真实钻孔：第 8 步回读后写进 `reports/holes.json`，缓存里缺的列在 `missing`，并报 `BLD-H01` 提醒。

写回的地方是功能块，而不是 `design.json`（`design.json` 每次由工具重新生成）：

```
node bin/wish.js block holes --work <工作目录>          # 列出要写回的焊盘
node bin/wish.js block holes --work <工作目录> --write  # 写进 blocks/<块>/block.json
```

写回两处：几何缓存对应焊盘那一行加 `"layer": 12, "hole": { "type", "width", "length" }`；`pcb.throughHole` 补上声明
（expand 把它并进 `meta.layout.throughHole`）。只改这几行文字，不重排文件。这是开发者维护功能块库用的命令，模型不需要运行。

## 11. 第 10 步 export

导出到 `outputs/`：`Gerber_<板名>.zip`（各层 Gerber、`Drill_PTH_Through.DRL` 等钻孔文件）、`BOM_<板名>.xlsx/.csv`、
`PickAndPlace_<板名>.xlsx/.csv`（mm）。客户端导出的 csv 是 UTF-16LE、制表符分隔。然后自动核对：

| 核对 | 怎么算 |
|---|---|
| 外框 | Gerber 板框层（`.GKO`）的外接矩形尺寸 = `design.json` 的 `board.width × height`（容差 1 mil） |
| 钻孔 | 钻孔文件里的孔（按位置和孔径去重：`Drill_PTH_Through_Via.DRL` 与 `Drill_PTH_Through.DRL` 里的过孔是重复的）= 过孔数 + 通孔焊盘数（来自 `reports/holes.json`） |
| BOM | 每行的位号集合、数量与 `design.json` 的器件一致（安装孔 H1～H4 也在 BOM 里） |
| 坐标文件 | 包含所有贴片器件（来自回读：没有钻孔焊盘的器件） |

结果写 `reports/export.json`。全部通过、并且 `spec.json`、`design.json`、`geometry.json`、`project/` 的哈希与第 9 步记下的一致，
`state.json` 才写 `done = true`。

## 12. 坐标和单位（实测）

- PCB 数据单位 mil，Y 轴向上；板框在第 11 层。
- 矩形 `['R', x, y, w, h, …]` 以左上角（x 最小、y 最大）为锚点，向 −y 方向延伸。
- 内联封装的焊盘写了第 6 个值（钻孔）就是通孔：圆形（`ELLIPSE`）铜、圆孔、多层（12）。
- 局部截图：`pcb_Document.navigateToRegion` 只平移不缩放，`dmt_EditorControl.zoomToRegion` 每次都显示整块板；
  `dmt_EditorControl.zoomTo(x, y, 倍率, 标签页)` 有效（x、y 是 mil），返回可见区域（10 mil 一个单位）。
  `scripts/zoom.js` 先用倍率 1 取可见宽高，再按要看的区域换算倍率，`getCurrentRenderedAreaImage` 取图。

## 13. 把客户端里的铜读回 design.json：`wish readback`

客户端里改过的铜（客户端自动布线、以后任务 05 的增量修订）不在 `design.json` 里，`--force` 重建就会丢。`wish readback` 把它读回来：

```
node bin/wish.js readback --design <design.json> --project <工程目录> --out <新 design.json> --geometry <geometry.json>   # 需要客户端
node bin/wish.js readback --design <design.json> --from <reports/readback.json> --out <新 design.json> --geometry <geometry.json>
```

- 同网络、同层、同线宽、首尾相接的线段串成一条 `pcb.tracks` 折线，T 形接头处断开；过孔原样写进 `pcb.vias`；
  圆弧按弦近似。泪滴铜皮和铺铜不读成走线，只报告数量。
- `meta.wishboard.unrouted` 里已经布通的网络删掉；`meta.wishboard.readback` 记下来源和数量；
- **走线来源更新与作者手画保护**：`readback` 按线段（网络、层、线宽、位置）和过孔逐条与原 `design.json` 核对，一致的沿用原来源（`tool` / `model` / `author`），其余一律记为 `author` 并写入 `meta.wishboard.routing.provenance`。作者手画关键网络的标准用法：
  1. 在嘉立创 EDA 客户端里画好关键走线和过孔；
  2. 运行 `wish readback --design <design.json> --project <工程目录> --out <after-rb.json> --geometry <geometry.json>` 读回（离线可用 `--from <readback.json>`）；
  3. 运行 `wish route --design <after-rb.json> --geometry <geometry.json> --out <final.json>` 补齐其余未布通网络——作者画的走线和过孔会被当作固定障碍逐字节保留，不会被删除或挪动（只有加 `--release <网络>` 或 `--strip-tracks` 才会放开）。
- 给了 `--geometry` 就接着跑 lint-pcb 和 drc-lite（退出码 1 表示 drc-lite 有错误或 lint must 级不通过）。
- B4 的记录保留在 `runs/2026-12-12_gpt-6.3-astra_case01-L2/b4-autoroute/`，脚本已删除，因为客户端自动布线不再使用。详见 [历史对照](route-bench.md) 第 9 节。

## 已知限制

- 原理图 `ATTRMATCHCODE` 需要在客户端界面手工做“器件标准化”，目前没有对应的 API。它只是警告，不影响 PCB DRC 和导出。
- 客户端自动放置的实际位号可能压焊盘、器件轮廓或其他位号（如 U3、C6、C7、D1、C8、R1、R2 附近），J1、J2 还存在阅读方向问题。`meta.layout.silk` 不是实测位置。此次只核对客户端工程与导出丝印，不移动文字；DRC 为 0 不代表丝印可读。
- `edge.confirmed` 仅表示人工核对，依据和待办见 `edge.evidence`。SW1 的伸出量按文档层和外形层计算，接通方向、修正后 3D 操作性仍未验证。

导出核对通过后自动执行 `tools/sanitize-run.js`，将日志、报告中的仓库和用户目录替换成 `<repo>` 和 `<home>`，跳过状态机记录的哈希输入和 `project/`。外层驱动写完最后一条日志后可再运行 `node tools/sanitize-run.js <work>`，重复执行不会重复替换。
