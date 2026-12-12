# 校验汇总（`wish verify`）与用例回放（`wish case`）

## 1. wish verify

`wish verify` 是唯一能让工作目录进入“已校验”（`state.verified`）的命令；“完成”（done）还要第 10 步 export 通过，见 `docs/pipeline.md` 第 4.1 节。
它把五个关卡的结论汇总成一个总结论，写出
`reports/verify.json`（完整数据）和 `reports/verify.md`（中文）。

```bash
# 在流水线里（第 9 步）：工作目录里的 spec.json、design.json、geometry.json、project/ 自动使用
node bin/wish.js verify --work <工作目录>

# 单独检查一块板
node bin/wish.js verify --design <design.json> [--spec <spec.json>] [--geometry <geometry.json>] \
  [--project <工程目录或 .eprj3>] --out <报告目录> [--require-official] [--json]
```

| 关卡 | 检查什么 | 跳过的条件 | 不通过的条件 |
|---|---|---|---|
| 流水线 | 第 1～8 步都已通过，或按档位跳过 | 没有 `--work` 或没有 state.json | 有步骤没通过（列出哪一步，以及是否尚未实现或需要客户端，例如“第 8 步 build 需要客户端”） |
| 规格达标 | 从 design.json 的实际器件值反算 spec 的量化指标（见第 2 节） | 没有 spec，或没有一项指标能反算 | 有指标不达标 |
| 布局质量 | `wish lint-pcb`（带 geometry），摘要写质量分（通过率）、must 和 should 级的不通过与无法判断条数。expand 记下的块间待布线网络（`meta.wishboard.unrouted`）作为说明列出，标“待布线”，不算失败 | — | 没有 PCB 布局（`pcb.place` 为空）；没有 geometry（提示“缺少 geometry.json，先运行 compose，或用官方 `build.js --geometry` 导出”）；must 级有“不通过”或“无法判断”。should 级的不通过和无法判断不卡关，只计入通过率 |
| 官方检查 | 官方 eprj3 Skill 的 `validate.js`、`erc.js --design`、`netcheck.js --design`、`drc.js --design`、`intent.js --design`，都加 `--json` | 没有 `--project`，或找不到官方 Skill | 任一脚本报错误（已识别的误报除外，见下文）；加了 `--require-official` 时“跳过”也算不通过 |
| 客户端检查 | 读第 8 步 build 写的 `reports/pcb-drc.json`（客户端 PCB DRC）、`sch-drc.json`（原理图 DRC）、`pour.json`（铺铜连通），见 `docs/client.md` | 没有 `--work`；三份报告都没有（没有客户端时，提示“离线部分已经完成，可以停在这里”）；第 8 步状态是“未开始”（报告是上一次构建留下的，作废） | PCB DRC 有违规；原理图 DRC 有 fatal 或 error；铺铜网络没有全部连通。原理图 DRC 的警告照列，不卡关 |

- **总结论**：有一个关卡不通过就是不通过；没有不通过、且至少一个关卡通过，才是通过。退出码 0 通过、1 不通过、2 输入错误。
- **不通过时**列出最需要先修的 5 项，顺序：流水线 → 官方检查的错误 → 客户端检查的错误 → 指标不达标 → 布局 must → 布局 should → 官方检查的警告 → 客户端检查的警告。
- **报告开头**写明输入文件、WishBoard 版本、官方 Skill 版本和时间（verify.md 用本地时间，verify.json 用 UTC）。
- **在流水线里**（`wish check` 的第 9 步）：前 5 项作为问题列出，代码为 VER-PIPE（流水线）、VER-SPEC（指标）、VER-LAYOUT（布局）、VER-OFFICIAL（官方检查）、VER-CLIENT（客户端检查）。
- **状态**：带 `--work` 且流水线正停在第 9 步时，经由状态机记录结果，通过则写 `verified = { at, hashes }`（`done` 仍为 false，
  要等第 10 步 export）；其他情况只出报告，不改 state.json。

### 布局关卡比单独的 lint-pcb 严格

单独运行 `wish lint-pcb` 时，缺数据的规则如实报告“无法判断”，不算不通过。`wish verify` 是交付前的最后一关，所以：

- 没有 geometry 直接不通过；
- must 级“无法判断”算不通过。修改建议写明在 design.json 的 `meta.layout` 里补什么声明才能让它变成可判断（只用 lint 已经读取的字段，
  见 `skills/wishboard-layout/references/eprj3-mapping.md` 第 4 节），例如基线的 WL-MECH-001：
  “在 design.json 的 meta.layout.connectors 里为 J2 加一条声明：`{"ref":"J2","role":"user-facing","edge":"top","facing":"+Y"}`”。
  缺的是坐标、焊盘、钻孔或走线这类数据、补声明也没用时，如实写“不能靠 meta.layout 声明解决”和该补的数据；
- should 级的不通过和无法判断不卡关，只计入质量分（通过率）。

### 官方检查的已知误报（只识别这一种）

官方 `validate.js` 对记录体为空的删除记录会误报 `POUR/FILL/REGION <id> path must be an array of polygon arrays`：
官方 `scripts/lib/eprj3.js` 第 9 行的记录格式说明写明空记录体（`{"type":"POUR","ticket":N,"id":"…"}|||`）是合法写法，
但 `lib/checks.js` 的 path 检查没有跳过它。客户端重新铺铜时会留下这种删除记录。

verify 在工程副本还在时逐条核对：到副本的工程文件里找这个 id 的记录，记录体为空、且同 id 没有 path 错误的非空记录，才降为警告，
写“官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）”，附文件名和行号，
在报告里单列一节“已识别的误报”（不进“最需要先修的 5 项”）。记录体不为空但 path 不对、找不到记录，以及 validate 的其他任何错误，照常算不通过。
不提供通用的忽略开关。代码在 `src/verify/false-positives.js`。

### 官方检查的安全措施

- 先把工程目录和 design.json **复制到系统临时目录**，五个脚本都在副本上运行，结束后删除副本；原工程不会被改动（测试里比对了哈希）。
- 只运行这五个离线脚本，不运行 `build.js`、`eda.js`、`open.js`、`init.js` 等会启动嘉立创EDA客户端的脚本。
- 报告里的临时路径写成 `<副本>/…`，不同机器的报告可以直接比较。
- 查找官方 Skill 的顺序：环境变量 `WISH_EPRJ3_DIR` → `~/.claude/skills/easyeda-eprj3` → `~/.codex/skills/easyeda-eprj3` → `~/.agents/skills/easyeda-eprj3`。
  以目录里有全部五个脚本为准，版本取自它的 `package.json`。

## 2. 指标反算

“规格达标”关卡不相信模型报的数字，而是从 design.json 的器件值重新算。从哪几个器件算，有两种来源，前者优先：

1. **绑定**：`design.meta.wishboard.metrics`，例如
   `{ "period": { "fn": "ne555.astable", "args": { "ra": "R8", "rb": "R9", "c": "C6" } } }`。
   `args` 的值是位号时取该器件的 `value`，否则按数值解析。第 4 步 compose 按功能块 `metrics.<名字>.bind` 写这一段。
2. **识别规则**（`src/verify/derive.js`）：
   - 555 无稳态：芯片型号含 555；RA 接 8 脚–7 脚，RB 接 7 脚–6 脚，C 接 6 脚–1 脚，2 脚与 6 脚同网络。
   - TP4056：R_PROG 接 2 脚（PROG）–3 脚（GND）。

识别不唯一（例如两个 555）或找不到外围器件时不猜，记为“无法核对”并说明原因。目前没有规则的指标（LED 电流、续航等）也记为“无法核对”。

## 3. 基线验证

对基线 `runs/2026-12-06_opus-5.5_555/` 运行（命令见 `cases/01-555-breathing-typec/README.md`），与 `RUN.md` 第 4 节对照：

| 检查 | RUN.md 第 4 节 | wish verify |
|---|---|---|
| ERC | 0 错误 / 0 警告 | 0 错误 / 0 警告 |
| netcheck | 一致，93 个引脚 ↔ 99 个焊盘 | 一致，93 个引脚 ↔ 99 个焊盘 |
| DRC | 0 错误 / 6 警告（D010），82 分 | 0 错误 / 6 警告（D010），82 分；126 段走线、19 个过孔、4 块铺铜 |
| intent | 未记录 | 0 错误 / 0 警告，执行 6 项检查 |
| validate | **未运行** | 通过；**已识别的误报 2 条**：PCB1.epcb2 第 2231、2233 行两条 POUR 删除记录（e75c8cb2bbb8bba5、16d3f5894b693e12）记录体为空，官方 validate 报“path must be an array of polygon arrays” |
| 指标 | 周期约 4.9 s；充电约 300 mA | 周期 4.9 s（R8、R9、C6）；充电 0.3077 A（R3） |
| 布局 | — | 不通过：质量分（通过率）12/35（不含 WL-PART-005～007 为 11/32）；must 级不通过 4 条、无法判断 1 条（WL-MECH-001：J2 插口朝向未知）；should 级不通过 14 条、无法判断 2 条 |

validate 的 2 条：这两个 id 是日志 #074 生成、落在板外的铺铜边界（#076、#077），#078 的 `tools/pour_gnd.js` 删除它们并重新铺铜，
客户端在 PCB 文件里留下了记录体为空的删除记录。官方格式说明允许空记录体，是官方 validate 的误报（见第 1 节“官方检查的已知误报”）。
证据和行号写在基线目录新增的 `review/verify-vs-run.md`（`RUN.md` 不改）。官方检查一关因此通过；总结论不通过是因为布局关卡。

## 4. 用例回放（wish case）

```bash
node bin/wish.js case list
node bin/wish.js case run <id 或编号> --replay [--level L1|L2|L3] [--keep] [--json]
```

- 建临时工作目录，依次放入 `cases/<id>/golden/` 里存好的模型产出，逐步运行 `wish check`；工具步骤由工具执行。
- 第 2 步（confirm）：`expected.json` 写 `"confirm": "assume-defaults"` 时用默认值；也可以放 `golden/answers.json` 作为用户回答。
- 停下的原因：
  - `check-failed`：检查不通过；
  - `not-implemented`：步骤尚未实现；
  - `needs-client`：步骤需要嘉立创EDA客户端，例如第 8 步 build；
  - `blocked`：步骤的前提不满足（任务 03c 以前，L2 的第 7 步 route 要等客户端自动布线，就是这样停下的；现在由离线布线器完成）；
  - `pending`：golden 文件留给后续任务，原因写在 `expected.json` 的 `pending`；
  - `no-golden`：缺少 golden 文件。
- 停在 `needs-client` 或 `blocked`、并且已经有 design.json 时，接着运行 verify 的离线部分，结果写进回放报告。
- 最后与 `expected.json` 逐项比较。用的是 `replay` 段；有 `replay_by_level` 时，用当前档位那一段。比较的内容：
  - 停在哪一步、停下的原因、通过的步骤、最后一次检查报出的代码；
  - spec.json 里的问题、矛盾和假设，以及 done 和 verified；
  - 离线 verify 各关卡的结论，以及流水线关卡不通过的原因；
  - 布局通过率下限、must 级是否干净、指标范围、待布线的网络。

  **不比较 verify 的总结论**：总结论要等客户端步骤完成才能通过。
  全部一致时退出码 0，不一致 1，输入错误 2。
- 评委不需要模型，也不需要嘉立创EDA客户端，就能复现每一步的检查结果。
