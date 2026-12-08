# wish verify 与 RUN.md 第 4 节的对照

本文件是任务 03 审核后新增的说明，不修改 `RUN.md` 和本目录里的任何已有文件。

- 复核命令（在 wishboard 仓库根目录运行；官方脚本只在临时副本上运行）：

  ```bash
  node bin/wish.js verify \
    --spec cases/01-555-breathing-typec/golden/spec.json \
    --design runs/2026-12-06_opus-5.5_555/design/design.json \
    --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json \
    --project runs/2026-12-06_opus-5.5_555/project \
    --out tmp/verify-baseline
  ```

- 官方 easyeda-eprj3 Skill 版本：2.2.11（`~/.claude/skills/easyeda-eprj3`）。复核时间：2026-12-08（本机时间）。

## 1. RUN.md 第 4 节当时没有运行 validate

`RUN.md` 第 4 节的检查表列出了 ERC（`erc.js`）、原理图版面（`lint-layout.js`）、网表比对（客户端网表、`netcheck.js`、`netlist.js --audit`）、
本地 DRC（`drc.js`）、客户端原理图和 PCB DRC、丝印和生产文件，**没有 `validate.js`**。`logs/` 里也没有运行 `validate.js` 的记录。
所以 validate 的结果在基线里没有可对照的数字。

## 2. ERC、netcheck、DRC 与 RUN.md 一致

| 检查 | RUN.md 第 4 节 | wish verify（临时副本上运行官方脚本） |
|---|---|---|
| ERC（`erc.js --design`） | `ERC OK (0 errors, 0 warning(s))`（log #069） | 0 个错误，0 个警告，1 页原理图 |
| netcheck（`netcheck.js --design`） | `schematic and PCB netlists match (93 pins ↔ 99 pads)`（log #086） | 网表一致（93 个引脚 ↔ 99 个焊盘） |
| 本地 DRC（`drc.js --design`） | `drc score 82/100 (0 error(s), 6 warning(s))`，6 条都是 D010（log #085） | 0 个错误，6 个警告（都是 D010），得分 82；126 段走线、19 个过孔、4 块铺铜 |
| intent（`intent.js --design`） | 未记录 | 0 个错误，0 个警告，执行了 6 项检查 |

## 3. validate 的 2 个错误是官方 validate 的误报

### 3.1 官方 validate 的原文

```
<副本>/project/pcb/PCB1.epcb2: POUR e75c8cb2bbb8bba5 path must be an array of polygon arrays
<副本>/project/pcb/PCB1.epcb2: POUR 16d3f5894b693e12 path must be an array of polygon arrays
```

（脚本退出码 1；`<副本>` 是临时副本的目录。）

### 3.2 证据

1. **这两条记录的记录体是空的。** `project/pcb/PCB1.epcb2` 第 2231 行和第 2233 行：

   ```
   2231: {"type":"POUR","ticket":2810,"id":"e75c8cb2bbb8bba5"}|||
   2233: {"type":"POUR","ticket":2813,"id":"16d3f5894b693e12"}|||
   ```

   紧跟在后面的第 2232、2234 行是对应的 `POURED` 记录，`pourFill` 为空数组。

2. **空记录体是合法写法。** 官方 `scripts/lib/eprj3.js` 第 9 行的记录格式说明：
   `Record grammar:  {"type":"T","ticket":N,"id":"..."}||{body}|   (empty body:  ...}|||)`。
   官方 `scripts/lib/checks.js` 对 POUR / FILL / REGION 做 path 检查时没有跳过空记录体，所以报了错。

3. **这是客户端重新铺铜时留下的删除记录。**
   - log #074：`eda.js pour --net GND --outline 20,-1080,1880,-20 --layers 1,2` 生成了 `e75c8cb2bbb8bba5`（顶层）和
     `16d3f5894b693e12`（底层）两块铺铜边界，`filled: false`（RUN.md 第 3 节、第 5 节已说明是坐标取了负号）。
   - log #076、#077：这两个 id 的边界是 `["R", 20, -1080, 1860, 1060, 0, 0]`，落在板外，填充为空。
   - log #078：`tools/pour_gnd.js` 第 11、31 行先删除全部已有的铺铜边界，再新建；日志第 26 行 `"deleted": true`。
     新建的是 `1e0620f2bb8b27b5`（顶层）和 `524458e39eff051d`（底层）。
   - 这两条有效记录在 `PCB1.epcb2` 第 2235、2236 行，path 为 `[["R",20,1080,1860,1060,0,0]]`，官方 validate 没有对它们报错。

4. **客户端没有报错。** 铺铜之后的客户端 PCB DRC 通过（log #079），丝印调整后再次通过（log #084）。

### 3.3 wish verify 现在怎样处理

`wish verify` 只精确识别这一种误报：到临时副本的工程文件里找这条 id 的记录，记录体为空、且同 id 没有 path 错误的非空记录时，
降为警告，写“官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）”，附文件名和行号，
在报告里单列“已识别的误报”一节。记录体不为空但 path 不对，以及 validate 的其他任何错误，仍然算不通过。不提供通用的忽略开关。

对本基线的结论：

```
✓ 通过　　  官方检查：validate 通过（已识别的误报 2 条），erc 通过，netcheck 通过，drc 通过，intent 通过
已识别的误报 2 条（降为警告，不算不通过）：
  - validate：官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 2231 行，POUR e75c8cb2bbb8bba5（project/pcb/PCB1.epcb2）
  - validate：官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 2233 行，POUR 16d3f5894b693e12（project/pcb/PCB1.epcb2）
```

没有验证过的一点：这两条删除记录是否会影响客户端以后再次打开或导出工程。从 log #079、#084、#093（导出生产文件）看，
当时没有出现问题。
