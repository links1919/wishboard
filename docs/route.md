# 离线布线器 `wish route`

`wish route` 给已经摆好器件的 design.json 补齐还没连通的网络。它不需要嘉立创EDA客户端，零依赖，同样的输入得到逐字节相同的输出。

- 流水线第 7 步：L1 保留板模板 `routes.json` 中显式声明的少量人工走线（如有，当前模板为 0 条）并由它生成其余块间网络；L2 由它布全部块间网络；L3 先保留模型在 `routes.json` 里写的走线，再由它补齐其余网络（[pipeline.md](pipeline.md) 第 2.1 节）；
- 单独运行：给任意 design.json 布线，用于基准测试和调试，输出新文件，不修改输入。

代码在 `src/route/`：`grid.js` 栅格，`space.js` 障碍/端点/规划掩码，`astar.js` 寻路（含 PathFinder 拥挤代价），`plan.js` 布线规划（`route-plan.json` 校验、编译与链拓扑检查），`post.js` 后处理，`optimize.js` 布完再优化，`via-elim.js` 消除过孔，`stitch.js` 见缝补地过孔，`explain.js` 代价解释与草图对比，`fanout.js` GND 扇出，`hotspots.js` 最差位置分析，`preview.js` 预览图与规划叠层，`variants.js` / `variant-worker.js` 多方案并行布线，`review.js` 看图改线复查回路，`router.js` 总流程（PathFinder 协商、局部重布、兜底拆线重布与复核），`diagnose.js` 失败诊断，`report.js` 文字输出，`params.js` 参数与多方案清单。规划接口见 [route-plan.md](route-plan.md)，看图复查见 [route-review.md](route-review.md)，改线见 [route-edit.md](route-edit.md)，基准见 [route-bench.md](route-bench.md)。

## 1. 命令

```bash
node bin/wish.js route --design <design.json> --geometry <geometry.json> [--out <routed.json>]
    [--variants 1..6] [--plan <route-plan.json>] [--only <网络列表|区域>]
    [--strip-tracks] [--nets VBAT,VSYS] [--grid 5] [--max-ripup 20] [--report <report.json>] [--json] [--no-fanout] [--no-stitch]
    [--release <网络列表|all>] [--preview <目录>] [--explain <网络名>] [--sketch "x1,y1;x2,y2;..."]

node bin/wish.js route review <start|show|try|pick|done> [--dir <目录> | --work <工作目录>] [...]
node bin/wish.js route plan-check --design <design.json> --geometry <geometry.json> --plan <route-plan.json> [--json]
node bin/wish.js route preview    --design <design.json> --geometry <geometry.json> [--plan <route-plan.json>] --out <preview.svg>
```

| 选项 | 作用 |
|---|---|
| `--out` | 布好的 design.json。不给就只报告。不能和输入文件相同 |
| `--variants <1..6>` | 多方案并行布线数量，默认 `1`（保持单方案行为与 `routesHash`）；> 1 时用 `worker_threads` 并行跑固定参数清单并按 `compare` 确定性择优（见第 3.12 节） |
| `--plan <file>` | 读取意图级布线规划 `route-plan.json`（层分工、走廊、经过点、焊盘连接顺序 `chains`、避让区、锁定，详见 [route-plan.md](route-plan.md)）；先校验格式与引用，有输入错误返回退出码 2 |
| `--only <目标>` | 局部重布：接受逗号分隔的网络名（如 `3V3,VIN`）或区域（如 `@C3:F4`、`edge:top/150`、`200,100,800,400`），只重布目标网络并在冲突时自动挤动挡路工具网，其余网络与锁定/手画走线逐字节不动 |
| `--strip-tracks` | 先删掉全部走线和过孔，只保留器件位置，从头布（基准 B3 用）。完全落在同网络焊盘里的过孔（导热过孔）以及 `route-plan.json` 里 `locks` 锁定的网络走线与过孔保留 |
| `--nets A,B` | 只布这些网络。默认：所有还没连通、至少有两个焊盘的网络；地网络不走线（靠铺铜，只打扇出和缝合过孔） |
| `--grid` | 网格，mil，默认 5 |
| `--max-ripup` | 协商未收敛时退回顺序拆线重布的轮数上限，默认 20 |
| `--no-fanout` | 不打 GND 扇出过孔 |
| `--no-stitch` | 不补 GND 缝合过孔。默认：design.json 声明了地铺铜（`meta.layout.pours`）时，布线和扇出之后补（与流水线一致）；没声明就不补，报告里写明 |
| `--release` | 仅限命令行显式放开手画走线（`model`/`author`）；规划文件内禁止写 `release`/`unlock` |
| `--preview <目录>` | 同时导出带编号网格、规划叠层、最差位置编号与图例的预览 SVG/PNG |
| `--report` | 完整报告（JSON）：耗时、按网络汇总、协商收敛轮次、规划达成情况、消除过孔、局部重布、补地过孔按用途分类、优化轮、绕远、收窄、复核、失败诊断 |
| `--json` | 把报告打印到标准输出 |
| `--explain <网络>` | 打印指定网络最终路线的逐段长度/层/过孔、各项规则罚分明细与总代价 |
| `--sketch "x1,y1;..."` | 配合 `--explain` 使用：按给定拐点（单位 mil，可选 `@1`/`@2` 指定层）经局部走廊 A* 生成草图路线，检查真实几何合法性并与实际路线并排对比代价 |

子命令 `wish route plan-check` 只检查 `route-plan.json` 的格式、引用与物理冲突，不运行布线（退出码：0 通过，1 存在错误或冲突，2 命令行输入错误）。

退出码（`wish route`）：0 全部布通；1 有网络布不通（同时输出失败报告）；2 输入错误（缺参数、文件读不到、`--out` 与输入相同、不是两层板、规划文件格式/引用错误等）。

design.json 里有 `meta.wishboard.floorplan`（流水线展开的设计）时，用它的块外框计算“穿过别的块”的代价，失败报告里的“移动”选项也按实例给。

## 2. 总流程

1. **找岛与来源识别**：同网络、铜相接触的焊盘、走线、过孔连成一个岛（过孔和通孔焊盘连通两层）。按 `meta.wishboard.routing.provenance` 区分 `tool`（工具走线）与 `model`/`author`（手画走线）；只连还没连通的部分，手画走线与 `locks` 锁定网络作为固定障碍逐字节不动。
2. **加载与编译规划**（有 `--plan` 时）：编译 `layers`、`nets`、`chains`、`avoid`、`locks`（不给规划时，默认层配置为顶层 `signal / any`、底层 `gnd-priority` 且优先走向沿板长轴 `W >= H ? 'h' : 'v'`）。
3. **定顺序**：`plan` 中带 `order` 的网络按数值升序优先；其次电源网络（含 `powers`、`meta.layout.powerPaths` 与宽线电源网，按线宽从大到小）→ `sensitiveNets`（WL-SIG-001）→ 其余网络（按端点外接框半周长从短到长）；同类按网络名。确定、可复现。
4. **协商式全局布线（PathFinder，第 3.3 节）**：
   - 第 1 轮在无当前拥挤惩罚下让每个网络各自找理想路线，**允许不同网络的工具铜暂时共享格子**（绝不穿过固定障碍、安全禁布区与硬避让区）；
   - 从第 2 轮起统计每格的共享占有数，逐轮提高当前拥挤因子 `p_fac` 与历史拥挤代价 `h(c)`，仅重布涉及冲突的网络，直到 0 冲突收敛（最多 `maxNegotiate = 20` 轮）；
   - 带 `chains` 的网络按指定焊盘顺序逐段直连并做防旁路保护；带 `waypoints` 的网络依次吸附到合法格点经过；
   - 若到达轮数上限仍有少数网格冲突，或设为 `maxNegotiate = 0`，自动保留无冲突网络并把剩余冲突网络退回**顺序事务式拆线重布**（最多 `maxRipup = 20` 轮）兜底；
   - 局部重布（`--only`）在同一套协商机制下只把目标网络与发生冲突的相邻工具网纳入重布集合（第 3.10 节）。
5. **布完再优化（优化轮，第 3.8 节）**：全部网络布通之后、打 GND 扇出和缝合过孔之前，按“过孔数从多到少 → 绕路比从大到小 → 网络名”逐网尝试多拓扑重试与耦合让路，只在整板总代价严格下降（且不破坏 `chains` 拓扑）时采纳，最多 `maxOptRounds`（默认 3）轮。
6. **布完后消除过孔（第 3.9 节）**：在优化轮之后，以短跳线为最先目标，逐一尝试将换层过孔改回单层走通；**双 `compare` 门控**——与上一步比必须“更好”、与消除前基线比不能“更差”，且保持 `chains` 拓扑成立、DRC 0 才采纳，被拒候选记录键值不再反复试，最多 `maxViaElimPasses`（默认 3）轮。
7. **后处理（第 3.4 节）**：每次连接（含协商、优化轮、消孔）均经过合并共线点、拉直（不拉出超过 `diagMax` 的长斜线、不跨链内其他焊盘形成旁路）、去掉多余过孔、正交化（WL-RTE-014）、少弯拉直（WL-RTE-016）和进小焊盘收窄。
8. **GND 扇出、泪滴声明、清死头与见缝补地过孔**：
   - 打 GND 扇出过孔（WL-RTE-007，第 3.5 节），并检查剩余无法避免的走线中段 T 形接头写入 `meta.layout.teardrops`（WL-RTE-017）；
   - 流水线第 7 步与基准统一调用 `trimDeadEnds` 清理功能块模板悬空引线（WL-RTE-018）；
   - 声明了地铺铜（`meta.layout.pours`）且未设 `--no-stitch` 时，调用**见缝补地过孔**（`stitchGroundVias` / `stitchVias`，第 3.5 节）：按真实几何 DRC 检查见缝落孔，优先接活孤立死铜、环绕晶振包地（WL-SIG-002）、靠近信号换层过孔补回流孔、靠近贴片地焊盘补孔、最后网格补齐，按用途分类并记录仍被挡住的缺口。
9. **输出前复核与规划履约检查**：每段工具走线、每个工具过孔按真实几何检查，再跑 drc-lite 和连通性（第 3.6 节）；核对每条 `route-plan.json` 规则（含 `chains` 拓扑校验）是否做到，未做到的逐条记入 `report.plan.unmet`。
10. **失败诊断**：每个布不通的网络写明卡在哪里，给出 2～4 个可以照做的修改（第 5 节）。

流水线里，第 7 步在工作目录存在 `route-plan.json` 时自动校验并启用规划；拿到结果后再清理死头与补 GND 缝合过孔（存在待布线块间网络时，L1/L2/L3 的缝合过孔均在布线之后补，免得先占掉块间通道）。

## 3. 算法

### 3.1 栅格和障碍

- 网格默认 5 mil，两层。每种线宽一张表（`Int16Array`，长度 2 × 格子数），分 `fixed`（固定障碍）和 `live`（固定障碍 + 已布的工具走线）。
  同一线宽只算一次，搜索时查表，不逐步调用 `querySegment`。
- 障碍来自 drc-lite 的 `buildObstacles`：别的网络的焊盘、走线、过孔；不接网络的焊盘；板边（`pcb.rules.edgeClearance`）；
  `meta.layout.keepouts`（含晶振和非屏蔽电感下方全层禁铺——用户明确要求的，不放宽）。
- 一个格子能不能走线宽 w 的网络：格子中心到别的网络的铜 ≥ `clearance + w/2`，再加斜向余量（两端都满足距离 R 时，斜走一格的线段中间最多近
  R − √(R² − (step·√2/2)²)），再加 0.01 mil。禁布区按 `w/2` 膨胀（不允许铜进入）。
- 格子的值：`0` 空；`≥ 1` 只离某一个网络太近（这个网络可以走）；`-1` 离两个以上网络太近（谁都不能走）；
  `-2` 板边、禁布区（谁都不能走，诊断搜索也不能穿过）；`-3` 只允许地网络的禁布区（例如接地安装孔的禁布圆）。
- 线宽来自 design.json 的 `nets`、`netClasses`；没有声明时用 `pcb.rules.trackWidth`。收窄宽度 wn = max(`pcb.rules.trackWidth`, 按声明的持续电流用 IPC-2221 算出的线宽)，只在 wn 小于线宽时才有收窄。
- 过孔另有一张表（一层）：外径 + 间距在两层都放得下；不在禁布区；不压焊盘；离同网络焊盘边缘 ≥ 6 mil。
- **晶振和非屏蔽电感的下方禁走别的网络（硬约束，WL-SIG-006 的 must 部分）**：和 `WL-SIG-006` 用同一套识别（位号 X、Y、XTAL、OSC 或型号像晶振的器件；位号 L 的电感，`meta.layout.classes.shielded` 里声明的屏蔽电感除外）。禁区 = 器件外框 + 20 mil，**顶层和底层都禁**；器件**自己的网络**（它焊盘上的网络）可以走进来，别的网络的走线和过孔一律不行，GND 也不例外（除非 GND 就是器件自己焊盘上的网络）；GND 扇出过孔同样不进禁区。WishBoard 自己的板子和导入的板子都适用。格子里这块区域按“谁离得近谁能走”处理：禁区内的每个格子归属最近的本器件焊盘的网络（Voronoi 划分），只有这个网络能走；器件没有带网络的焊盘时整块禁止。输出前复核（`querySegment`）把禁区当成一个带 `allowNets` 的障碍，距离 < 0 即违规；失败诊断会写“X1 下方的禁走线区（晶振或非屏蔽电感，WL-SIG-006，别的网络不许进）”。测试：`test/route.test.js` 的晶振/电感禁区用例。

### 3.2 寻路：A*

- 状态 =（层，格子，进入这一格时的方向）。8 个方向，斜走一格按 √2 × `cost.diagonal`（默认 1.4）计（满足 √2 × 1.40 ≈ 1.98 < 2，保持八方向最短路性质，同时在协商轮进一步抑制无谓斜线）。
  斜走加价是为了在寻路阶段就偏向横平竖直，再由后处理正交化把所有超过 `diagMax` 的长斜段换成“横平竖直 + 短倒角”（第 3.4 节）。
  实测过把“当前连续斜走步数”放进 A* 状态并在超过 `diagMax` 后大幅加价（任务 03d 第 3.2 节），结果在 B3 上会沿走廊一侧挤占 Q1 引脚空间导致 WL-MECH-004 退化、在 `cost.diagonal < √2` 时产生“49.5 mil 斜线 + 10 mil 短直段”的锯齿且状态展开数近翻倍；单独靠后处理正交化 + `cost.diagonal = 1.4` 在 B1～B3 上都是 0 例外、lint 更好、也更快（[route-bench.md](route-bench.md) 第 4 节）。
- **一步最多转 45°**：从方向 d 只能走 d−1、d、d+1，所以路径天然是 45° 倒角，不会出现 90° 直角（WL-RTE-010）。
- **换层与地平面保护代价**：在同一格打过孔换层，按次计 `cost.via`（默认 350；持续电流 ≥ 500 mA 的网络用 `cost.viaHighCurrent` 默认 1400；连接器本体下方打孔另加重罚 `50 × cost.connectorBody`）。
  - **进地平面优先层的一次性入口代价（`cost.gndLayerEntry`，默认 600）**：当某层声明为 `gnd-priority`（默认底层为 `gnd-priority`、优先走向沿板长轴）且网络从另一层换入该层时，额外按次加罚 `cost.gndLayerEntry`，而**不再按底层每 mil 长度加罚**（`cost.bottom = 0`）。结果是：短跳线为了绕几步障碍打一对孔的成本高达 `2×350 + 600 = 1300` mil 折合长度，自然被抑制；而确实需要跨半块板的长干线一旦进底层，走 500 mil 与走 50 mil 不再被按长度惩罚，减少来回穿孔把底层地铜切碎。
  - **层优先走向（`cost.wrongDir`，默认 1.5）**：底层默认沿板长轴（`W >= H ? 'h' : 'v'`），逆向走线每 mil 加罚 `cost.wrongDir`，让底层少量走线彼此平行、不纵横交叉围出死铜。
  - **局部过孔密度罚分（`cost.viaDensity`，默认 120）**：半径 `viaDensityRadius`（100 mil）内已有其他网络过孔时，新打过孔按局部密度追加罚分，避免过孔扎堆把两层铺铜打穿。
  - **贴线代价（未采用）**：曾实测紧挨同层已有非地走线给空旷地带加价，在 B2 上全部正值档位都会拉低顶层地平面最大占比（95.8% → 93.7%，`compare` 退化），在密板上非单调且存在地平面塌陷风险，按“试过有用才保留”原则已移除（A/B 数字见 [route-bench.md](route-bench.md) 第 12 节）。
- **多起点、多终点（焊盘内缩 + 优先焊盘到焊盘）**：起点是整棵已连好的树（焊盘、过孔、走线开放端头及走线中段），终点是其余所有岛；先到哪个岛就连哪个。
  - **进焊盘不对准中心**：焊盘范围向内缩进半个线宽（`w/2`）后的区域内的全部格点均可作为终点，仅加极小中心偏置（0.01/mil），偏差在该范围内直接直线进焊盘、不再拐小台阶；仅在 0.5 mil 内缘的格点保留作紧密封装兜底（加边缘偏置 40，宽裕焊盘不会挂到焊盘角上，而紧密焊盘内缩无格点时自动零偏置兜底）。
  - **优先连到焊盘、少用 T 形接头**：焊盘、过孔和走线开放端头（如功能块端口锚点）不加 T 罚分；落在走线中段或已有拐点处（形成 T 形接头）加罚 `cost.tee`（信号网默认 120）或 `cost.teePower`（电源网默认 80），引导多端网络从焊盘直接连到焊盘（E13 / WL-RTE-017）。
  - 落在比线窄的同网络焊盘里的点（收窄段在焊盘里的那一头、焊盘里的导热过孔）不作全宽端点：从这里以全宽出线会触发 WL-RTE-009，窄焊盘只能经收窄引出段进出（第 3.4 节）。
- **启发函数**：到最近目标岛外接框的八方向距离（octile），斜走一格按 min(√2 × `cost.diagonal`, 2) 计。所有代价系数 ≥ 1，所以严格搜索下可采纳；协商第 2 轮起引入经典加权启发系数 `negHWeight = 1.4` 加速收敛，收敛后由优化轮与后处理精细化。排序键 = g + h × weight × 1.000001，同分时偏向离目标近的。
- 每一步的代价 = 长度 × (1 + 规则罚分)，规则罚分见第 4 节：规划软层偏好（`wrongLayer`）、逆向走向（`wrongDir`）、离开走廊（`corridorOut`）、进入软避让区（`avoidSoft`）、单段超 `maxRunMil`（`maxRunOver`）、贴板边和平行板边（WL-RTE-003）、连接器固定脚附近和本体下方（WL-MECH-004）、穿过别的功能块、敏感网络（罚分除以权重）、每转 45° 一点罚分。
  **这些都是加罚，不是禁止**；禁止只有间距、板边、禁布区、晶振/非屏蔽电感禁区、规划 `strict` 禁层与 `avoid hard`。
- 四种模式：`strict`（只走无冲突格子）；`negotiate`（PathFinder 协商模式：允许与其他工具网共享格子，按拥挤代价 `(1 + p_fac × occ) × (1 + h(c))` 计价，绝不穿过固定障碍与安全禁区）；`soft`（顺序拆线重布用，每穿一格工具走线加 `cost.softCross`）；`diag`（失败诊断用，每穿一格固定铜加 `cost.diagCross`，板边和禁布区仍然不能穿）。
- 一次搜索最多展开 `maxExpansions` 个状态（协商第 2 轮起单网展开上限 `negLimit = 1 000 000`），超过记为“搜索超过上限”。

### 3.3 协商式布线（PathFinder）与兜底拆线重布

默认启用基于 **PathFinder**（McMurchie & Ebeling, 1995，第 9 节）的协商式全局布线，从根源消除“先布的线乱占地盘、后布的线被迫满板打过孔”的顺序依赖：

1. **第 1 轮（无拥挤惩罚）**：按排序让所有待布网络在 `negotiate` 模式下各自找最自然路径，允许不同网络的工具铜暂时共享格点，但不允许穿过固定铜、板边、安全禁布区（含晶振/电感禁区）或规划硬避让区；
2. **第 2～`maxNegotiate` 轮（拥挤协商）**：
   - 检查所有活跃网络的实际几何/格点冲突（`findNegotiationConflicts`）；若冲突网数为 0，立即收敛结束；
   - 逐轮递增当前拥挤因子 `p_fac`（第 2 轮初值 `presentInit = 1.0`，每轮乘 `presentGrowth = 1.6`，上限 `presentMax = 6.0`），并对本轮冲突区格子累加历史代价 `h(c) = min(historyMax, h(c) + historyInc)`；
   - 按“低优先级 / 无显式 `order` 先让路 → 冲突数降序（横穿多根信号的干扰源先让位）→ 线宽升序 → 网络名”排序，**只重布本轮仍然冲突的网络**，把共享过载格子的代价 `(1 + p_fac × occ) × (1 + h(c))` 纳入 A* 寻路，直到双方自动协商出互不干扰且总过孔更少的路径；
   - 协商轮内仅做轻量拉直，收敛后再对全部无冲突网络统一执行完整后处理（正交化、少弯拉直）并做真实几何与 `chains` 拓扑校验；
3. **停滞检测与顺序拆线重布兜底**：
   - 当 `p_fac` 触顶且连续 3 轮冲突网数未下降（或到达 `maxNegotiate = 20` 轮上限仍未清零）时，保留已经无冲突的网络，把剩余少数冲突或失败网络卸下，交由**事务式顺序拆线重布**（最多 `maxRipup = 20` 轮）收尾：
     - `soft` 搜索找出挡路的工具走线 → 拆掉挡路网络 → 先布受阻网络再按原顺序重布被拆网络（最多向外扩 2 层）→ 任一布不通则**整体撤销**并记住组合不重复试；
   - 手画走线（`model`/`author`）、块模板走线与规划 `locks` 网络在协商和拆线重布中一律不拆。
   - 设 `maxNegotiate = 0` 可直接关闭协商退回纯顺序拆线重布（供单元测试和 A/B 对照使用）。

报告的 `negotiate` 字段记录每轮冲突网数（`conflictsByRound`）、总轮数、是否收敛、历史代价峰值以及退回兜底的网络清单。

### 3.3b 规划约束与连接顺序（`route-plan.json`、`plan.js`）

启用 `--plan` 时（规则语法见 [route-plan.md](route-plan.md)）：

- **软约束进代价**：`nets[].layer`（非 `strict`）走异层加 `wrongLayer`；`layers[].direction` 逆向走线加 `wrongDir`；`layers[].maxRunMil` 超限段加 `maxRunOver`；`corridor` 走廊外加 `corridorOut`；`avoid`（`soft`）区内加 `avoidSoft`；`maxVias` 超出上限后的换层过孔追加 `maxViasOver`；
- **硬约束进掩码**：`nets[].layer`（`strict: true`）限定允许层集；`avoid`（`hard`）写入走线与过孔禁入掩码并在 `Space.check` 中按真实几何复核；`locks` 锁定网络归入固定铜集合逐字节保护；
- **经过点（`waypoints`）**：按顺序把每个粗略点吸附到最近的合法格点，A* 分段串接经过；无法吸附或未经过时记录在 `report.plan.unmet`；
- **连接顺序（`chains`）**：对链 `pads[0] → pads[1] → … → pads[k]` 逐段连线（可单独覆写每段的层、`strict`、更宽线宽、通道与经过点），寻路与拉直/少弯后处理均通过 `avoidTrack` 避开链内非本段目标焊盘及已布前置段，防止跨焊盘形成旁路；布完、优化轮及消除过孔后统一用 `verifyChainTopology` 验证（拿掉任意中间焊盘后前后两头必须断开）。`strict: false` 且链布不通时退回自由连接并在报告里列为未做到；`strict: true` 时保留不布并记为未布通。

### 3.4 后处理

- **合并共线点**；
- **拉直**：一段折线如果能换成更短的水平、竖直或 45° 线段，并且 `querySegment` 确认不违规，就换掉；布线时带 `diagMax` 限制，不会把已经横平竖直的路径重新拉直成超过 `diagMax` 的长斜线；
- **去掉多余过孔**：换层后又马上换回来的，如果原层能直接走通，就不换层；
- **正交化（WL-RTE-014，作者布线经验 E9）**：找出长度超过 `diagMax`（默认 50 mil；设计声明 `meta.layout.diagMax` 时自动采用）的斜线段，把该段（及相邻直段窗口）换成“横平竖直为主、每段 45° 倒角 ≤ `diagMax`”的候选形状：
  - L 形（先横后竖、先竖后横，拐角一段 45° 倒角）；
  - Z 形（横—竖—横、竖—横—竖，两处拐角各一段 45° 倒角，按网格采样多个中间切分位置）；
  - “短斜 + 直线 + 短斜”（两端各一段 ≤ `diagMax` 的 45° 斜线，中间水平或竖直长线）；
  - 两段阶梯（当单 L / 单 Z 被斜向走廊两侧障碍挡住时的兜底正交阶梯）。
  每个候选都按真实几何用 `querySegment` 复核（间距、板边、禁布区、不与其他网络走线交叉），并检查同层不新增过孔、不自交、不与同网络走线交叉、不产生 90° 拐角；在合格候选中选布线器规则代价最低的一个。如果所有候选都不合格，保留原斜线，并在报告（`reports/route.json` 的 `diagExceptions`）里记为例外并写明受阻原因（如通道太窄及挡路的障碍）；
- **少弯拉直（WL-RTE-016，作者布线经验 E12）**：在正交化之后，对每条走线的连续 2～6 段尝试换成弯更少的合法形状（直线、1 弯、倒角 L 形、倒角 Z 形；首尾落在焊盘内时允许端点在焊盘 `w/2` 内缩范围内平移以拉平小台阶）：
  - 每个候选均用 `querySegment` 按真实几何复核（间距、板边、禁布区），确认不新增过孔、不新增与同网络其他走线的 T 形接头、不产生 90° 拐角、不新增超 `diagMax` 长斜线、不恶化高优先级区域罚分（板边/连接器/穿块）；
  - 比较时**先看逻辑弯数，再看顶点数与长度**；
  - 若因障碍夹缝保留了不可避免的 45° 错位且挤在端角附近形成锯齿（`zigzagWindow` 内 ≥ `zigzagTurns` 次转向），还会尝试把该 45° 错位沿同向长直段滑动到空旷中段，消除局部锯齿；
- **进入小焊盘时收窄**：线宽大于焊盘窄边的焊盘，只能从收窄段进出：从焊盘里的格点出发，用收窄宽度 wn 走到第一个全宽能走的格点，
  长度不超过 `neckLength`（50 mil）和焊盘长边；收窄段单独成一条走线，按真实几何复核。焊盘周围太挤、全宽出不来时也可以用收窄段（加 `cost.neck` 罚分）。
  收窄的位置记在 `meta.wishboard.routing.necks`（WL-RTE-002 允许这样做，WL-RTE-009 要求进焊盘的线不宽于焊盘）。

### 3.5 GND 扇出过孔（WL-RTE-007）与见缝补地过孔（`stitch.js`）

信号线和电源线布完、优化并消孔通过以后才打地过孔，免得过孔占掉通道：

1. **GND 扇出过孔（`fanout.js`，WL-RTE-007）**：
   - 每个贴片 GND 焊盘，100 mil 内要有 GND 过孔或接地通孔焊盘，并且要有“自己的”过孔；同一器件上相邻、同层直连的 GND 焊盘算一组，可以共用。分组和二分匹配直接复用 lint WL-RTE-007 的实现，判定与 lint 完全一致；
   - 缺过孔的组：在焊盘 100 mil 内由近到远找合法的过孔位置（两层间距、不压焊盘、离同网络焊盘边缘 ≥ 6 mil、不在禁布区），用一小段走线连到焊盘；打不下的写进报告 `fanout.failed`。
2. **见缝补地过孔（`stitch.js` / `stitchVias`）**：
   - 旧版缝合只查 200 × 200 mil 整块空白格，密板上几乎补不进孔；新版改为**真实几何见缝找空位**——凡两层铜间距满足 `pcb.rules.clearance`、不压焊盘、离同网络焊盘边缘 ≥ `sameNetViaToPad`、离板边 ≥ `edgeClearance`、不在禁布区与晶振/非屏蔽电感下方异网禁区、且两层均能接入 GND 铺铜的合法空隙均可落孔（与现有 GND 过孔保持合理最小间距，不堆叠），每颗候选均以 drc-lite 几何复核并保证幂等（二次调用补 0 个）。
   - 按工程价值分 5 级优先顺序补打并按用途分类记入报告 `stitch.byPurpose`：
     1. **`dead_copper`（死铜/孤岛接地）**：用连通分量扫描两层地平面网格，对每个无接地焊盘/过孔的死铜岛，在其内部寻找能连通对层主地平面的合法空位打孔接活；仍被走线/禁布完全占住而打不进孔的死铜岛逐块列出坐标、面积与阻挡原因（`stitch.deadCopper.ungroundable`）；
     2. **`crystal_guard`（晶振外围包地，WL-SIG-002）**：沿晶振本体禁区外缘按均匀间隔环绕补打 GND 过孔，达到 WL-SIG-002 要求数量（默认 ≥ 10）；某处被禁布区或走线挡住而打不下时记为缺口并说明被什么挡住（`stitch.crystalGuard.gaps`）；
     3. **`return_via`（信号换层回流孔）**：在非地信号换层过孔周围优先补打就近 GND 回流过孔，缩短两层回流路径；
     4. **`gnd_pad`（贴片地焊盘就近补孔）**：对周围已有扇出但仍缺少多点低阻接地的地焊盘周边空隙补孔；
     5. **`grid_fill`（空旷区均匀补齐）**：覆盖其余 200 mil 空白格（WL-RTE-012）并按网格间距把大块空旷地铜缝合均匀。
   - 单独运行时若 `design.json` 声明了地铺铜（`meta.layout.pours`）默认启用（`--no-stitch` 关闭）；流水线第 7 步在整板展开与清理死头之后统一调用同一函数。

### 3.6 输出前复核

- 每段工具走线用 `querySegment`、每个工具过孔用过孔检查，按真实几何（不是栅格）检查间距、板边、禁布区；
- 每个网络的工具铜必须和原有的岛连成一个整体；
- 组装成 design.json 后跑一遍 drc-lite：哪个网络的工具铜出现在错误里，就整网退回；
- 最后跑连通性检查。

退回的网络按布不通处理，报告里写“复核不通过”和具体哪一段、离哪个障碍多远。测试里用 `rasterSlack`（故意让栅格“放水”）验证过这一层确实能拦住违规走线。

### 3.7 确定性

不用随机数；网络、岛、端点、候选修改都先按名字或坐标排序再处理，搜索的同分打破方式固定。耗时**不写进 design.json**（写进去同样的输入就会得到不同的文件），
只写在报告（`--report`、流水线的 `reports/route.json`）里。`meta.wishboard.routing.inputHash` 是输入（design + geometry + 参数）的哈希。

### 3.8 布完再优化（优化轮，`optimize.js`）

全部网络布通之后、打 GND 扇出过孔和缝合过孔之前运行：

1. **排序**：过孔数多的优先 → 绕路比（工具走线长度 ÷ 初始岛曼哈顿 MST 总长）大的优先 → 网络名（确定性）；
2. **多拓扑重试**：逐个网络拆掉它自己的工具走线（其余网络、模型走线和块模板走线全部不动），尝试：
   - 以每个初始岛为起点各做一次贪心连接（岛数 > 6 时，确定性挑选 6 个代表起点：首岛 + 四向极值岛 + 最接近质心的岛，不足则按序补齐）；
   - 当初始岛 ≥ 3 个时，再试“先按曼哈顿距离求最小生成树（Prim）逐边布线”，以及**串珠拓扑**（按主轴排序与两端最近邻开放链，最多 3 条去重顺序，逐个焊盘到焊盘相连，不从前段走线中段分叉）；
   每个候选均经过拉直、去多余过孔、正交化、少弯拉直（第 3.4 节）和真实几何逐段复核（间距、板边、禁布、连通、无 90° 拐角），单网排优时同时抑制无谓的 > 1.3× U 形绕远（WL-RTE-004）；
3. **耦合让路（带过孔网络）**：若某网络单网多拓扑重试后仍有换层过孔，先将其底层跳线段投影回顶层（若正上方无工具网络则退回仅顶层 `soft` 搜索），定位挡住顶层通道的 1～2 条已布工具网络；原子拆掉它们，让当前网络先在顶层走通、再重布挡路网络，全部逐段复核通过且**整板总代价严格下降**时整体采纳（记为 `swap:<挡路网络>`），否则全部原样恢复；
4. **严格改进才采纳**：单网重试与耦合让路均只在**整板总代价严格下降**时才替换，否则原样恢复；
5. **终止条件**：最多循环 `maxOptRounds`（默认 3）轮，某一轮没有任何改进立即停止；若某网络自上次尝试以来整板未发生任何变动，直接跳过以加速。每轮改进记录（网络、拓扑、代价前后变化、过孔数变化）写入 `reports/route.json` 的 `optimization` 字段。

### 3.9 布完后消除过孔（`via-elim.js`）

在优化轮之后、打 GND 扇出和缝合过孔之前运行（最多 `maxViaElimPasses = 3` 轮）：

1. **短跳线优先**：先从当前指标中提取所有短跳线（`shortJumpers.list`，按长度升序），先试仅拆该短跳线两孔及跳线段在原主层单层直连，再试整网单层重布；之后按过孔数从少到多扫描其余有非地过孔的网络（锁定网络不碰）；
2. **双 `compare` 门控与拓扑校验**：每次单层重布后先查真实几何复核、DRC 0、整网连通以及 `chains` 拓扑（`verifyChainTopology`）；再调用 `compareRouting` 做**双重比较**：
   - 与“消除前的上一步”相比必须判定为**“更好”（`better`）**；
   - 与“进入消除过孔前的初始基线”相比**不能为“更差”（`!worse`）**，防止多步累加把地平面慢慢切坏；
   若消孔导致顶层地平面碎裂或总绕行显著恶化，门控自动拒绝并原样保留原过孔；
3. **去重不反复试**：被拒绝的尝试按候选键记入 `rejectedKeys`，后续轮次不重复尝试同一处。消除结果记入报告 `viaElimination`。

**窄电源焊盘**：已接线且窄边小于干线宽度的焊盘不再作为分支端点，整板、优化、消孔和局部重布共用。常规连接和收窄都失败才尝试放开；显式 `chains` 按规划执行。整板从零布线时（不要求 `--strip-tracks`），按新接头重建泪滴，不用旧铜判断是否补试。无规划、有窄电源脚且本轮底层地最大占比低于 99% 时，默认方案补试一次协商；仅接受无重复收窄、无穿脚且第 2 级更好的结果。`WL-RTE-019`（should）对未铺铜、非地的电源网逐个移除窄 IC 焊盘，检查其余焊盘是否因此分岛。报告 `powerPins` 给网络、焊盘和下游；没有明确电源端时标记推断。穿脚是电气问题，不是 DRC 错误。

### 3.10 局部重布与局部推挤（`--only`）

修改了某条规划或只想调整局部走线时，传入 `--only <网络列表|区域>`（例如 `--only 3V3` 或 `--only @C3:F4`）：

1. **确定目标集合**：网络模式直接取指定网络；区域模式找出走线或过孔经过该区域的全部非地、非锁定工具网络；
2. **先接边界，再放宽**：区域模式无论几个目标，都先保留区外铜，区内连接包括没有焊盘的边界断头；只把接不上的网络放宽到整网，记在 `expandedToWholeNet`。按网络名指定时直接处理整网。
3. **前后 `compare` 与二次扩网协商**：第一版布完并做局部优化与消孔后，与重布前执行 `compareRouting`；若结论为“更差”，先收紧启发重跑协商，仍“更差”时用 `soft` 探测挡路的非锁定工具网络一起拉入局部协商再试一版，在两版中取较好的一版；其余未涉冲突的网络、锁定网络与手画走线保持**逐字节不动**；
4. **事务与软条件**：复核所有网络。若出现新的断网，带软条件的规划先从原稿去掉软条件重试一次，记录 `softRetry` 和原规划未做到的条目；重试仍断网则 `rolledBack=true`，CLI 原字节写回 `--out`，退出 1。`disconnected`、`blockers` 说明尝试失败的网络和障碍，`rippedNets` 是尝试拆过的网络，`changedNets` 和 `pushedNets` 只统计实际落盘的变化。
5. **报告输出**：在 `report.localReroute` 中列出模式、目标网络、`pushedNets`（实际被挤动的网络）以及局部重布前后的 `compare` 结论；若最终结论仍为“更差”，文字报告第一行直接写明“比重布前更差”并列出退化项。

### 3.11 路线解释与草图对比（`--explain` / `--sketch`，`explain.js`）

- **`--explain <网络>`**：使用与 A* 搜索及优化轮完全一致的规则罚分口径（`cellPenalties`、`viaBodyPenalty`），输出该网络最终路线的每段长度、层、方向、各项罚分（底层、板边近边/平行、连接器固定脚/本体/本体打孔、别的块、本块、转角、斜走、收窄）以及总代价；
- **`--sketch "x1,y1;x2,y2;..."`**：在相邻拐点之间的局部走廊内用同一套 A* 规则生成草图路线（允许局部微调，支持 `@1`/`@2` 指定层），逐段做真实几何合法性检查（间距、板边、禁布区；不合法时标出具体段号和原因），并与实际路线（多端网络自动提取起止点对应的最短子路径）并排对比逐项代价。

### 3.12 多方案并行布线（`--variants 1..6`，`variants.js`）与复查回路（`review.js`）

单次布线受参数权衡与拥挤协商顺序影响带有一定波动，多跑几组通用参数方案择优比继续微调单一参数更划算：

- **固定方案清单（`ROUTE_VARIANTS`，`src/route/params.js`）**：按固定顺序写死 6 套通用方案，第 1 个固定为默认参数（`--variants 1` 与单方案完全等价且保持原 `routesHash`）；其余 5 套通过公开基准与高密度双层板实验筛选确定，只保留至少在一块板上胜出或与胜者互为“需要判断”的方案：
  1. `default`（`{}`）：默认平衡参数（在 B1、B2 与高密度双层板上胜出）；
  2. `clean-bend`（`cost: { turn: 35, diagonal: 1.48 }`）：严控拐弯与斜线（在 B3、S1 胜出）；
  3. `avoid-tee`（`presentGrowth: 2.0, historyInc: 1.4, cost: { tee: 220, teePower: 140, turn: 28 }`）：少 T 接头串珠连接（在 T1 胜出，在高密度双层板上与胜者互为“需要判断”）；
  4. `fast-neg`（`presentGrowth: 2.0, historyInc: 1.4`）：快收敛协商，探索更少超限斜线与顶层死铜的替代通道；
  5. `strict-gnd`（`presentGrowth: 2.0, historyInc: 1.4, cost: { gndLayerEntry: 900, wrongDir: 2.5 }`）：强保底层地平面、压低非地过孔；
  6. `neg-present`（`presentGrowth: 2.3, historyInc: 1.2`）：强即时拥挤避让，促使拥挤走廊内尽早分流以减少总弯数。
- **确定性并行**：通过 `worker_threads` 并行运行，并行度由 CPU 核数与可用内存自动决定（每 worker 预留 ~300 MB），但按固定索引顺序汇总，并行度 1 与最大并行度输出**逐字节相同**；
- **择优与备选版**：从第 1 个方案开始按序调用 `compareRouting`，仅当后一个相对当前最优为“更好”（`better`）时替换（“持平”和“需要判断”均不替换）；在与最终选中版互为“需要判断”的去重方案里，按「非地过孔 + 短跳线」从少到多取前 2 个（数量相同按清单顺序）作为备选版供 `wish route review` 挑选；
- **看图改线复查回路（`wish route review`）**：由多方案结果初始化 `v0` 与备选版，支持 `start` / `show` / `try` / `pick` / `done` 逐轮试改与回退，详细用法与看图 8 条原则见 [route-review.md](route-review.md)；流水线 L1/L2/L3 接入与走线保护规则见 [pipeline.md](pipeline.md)。

## 4. 参数和默认值

参数在 `src/route/params.js`。代价单位是“折合多少 mil 顶层直线走线”：一格直走的代价 = 格长 ×（1 + 各项罚分）。未提供 `route-plan.json` 时，默认层分工为：**层 1 `signal / any`，层 2 `gnd-priority` 且优先走向沿板长轴（板宽 ≥ 板高为 `"h"`，否则 `"v"`）**。

| 参数 | 默认值 | 含义与设定依据 |
|---|---|---|
| `grid` | 5 | 网格，mil |
| `maxNegotiate` | 20 | PathFinder 协商式布线最大轮数（0 = 退回纯顺序拆线重布） |
| `presentInit` / `presentGrowth` / `presentMax` | 1.0 / 1.6 / 6.0 | 协商拥挤因子 `p_fac` 初值（第 2 轮）、倍率与上限；`(1+6)×(1+6) = 49×` 足以压倒换层代价同时保持高速收敛 |
| `historyInc` / `historyMax` | 1.0 / 6.0 | 每轮冲突格子累加的历史代价步长与上限 |
| `negHWeight` / `negLimit` | 1.4 / 1 000 000 | 协商第 2 轮起的 A* 启发权重与单网展开上限（降低大板受阻网展开量 10～30 倍，收敛后由优化轮与后处理精细化） |
| `maxRipup` | 20 | 协商未收敛时兜底顺序拆线重布的轮数上限 |
| `maxOptRounds` | 3 | 布完后的优化轮上限（某一轮无改进立即停止） |
| `maxViaElimPasses` | 3 | 布完后消除过孔的最大轮数（无采纳提前结束） |
| `maxExpansions` | 4 000 000 | 严格模式与协商第 1 轮一次 A* 最多展开多少个状态 |
| `via.diameter` / `via.drill` | 24 / 12 | 过孔外径、孔径，mil（与功能块模板一致） |
| `sameNetViaToPad` | 6 | 过孔边缘到同网络焊盘边缘，mil |
| `viaDensityRadius` | 100 | 局部过孔密度统计半径，mil |
| `neckLength` | 50 | 进入小焊盘时允许收窄的最大长度，mil |
| `fanoutRadius` | 100 | GND 焊盘到扇出过孔的最大距离，mil（WL-RTE-007） |
| `detourRatio` | 1.3 | 布完后报告“走线长度 / 曼哈顿距离”超过它的连接（WL-RTE-004；只报告，不限制） |
| `detourWarn` | 3 | 比值超过它的连接，流水线 `check` 输出里单独列为提醒 RTE-W01（警告，不算失败；绕远不设硬上限） |
| `edgeNear` / `edgeParallel` | 40 / 80 | WL-RTE-003：铜边到板边的目标距离；平行于板边时的目标距离，mil |
| `connectorZone` | 40 | WL-MECH-004：连接器不接网络的焊盘铜边外多少 mil 内加罚 |
| `diagMax` | 50 | WL-RTE-014（作者经验 E9）：45° 斜线段长度上限，mil（WishBoard 默认值，待校准；设计声明 `meta.layout.diagMax` 时自动采用） |
| `rasterSlack` | 0 | **只给测试用**：把障碍的膨胀半径减小多少 mil，用来证明复核有效 |
| `cost.via` | 350 | 单个换层过孔代价（由 300 提至 350，与 `gndLayerEntry` 配合使一对短跳线成本达 1300 mil，抑制无谓换层且 B1～B3/T1/S1/S2 均无退化） |
| `cost.viaHighCurrent` | 1400 | 持续电流 ≥ 500 mA 的网络的过孔（与 `cost.via` 保持 4× 比例，尽量不换层） |
| `cost.gndLayerEntry` | 600 | 进入 `gnd-priority` 层（默认底层）的一次性入口代价（按次不按长：取代旧版 `cost.bottom = 3` 按长度加罚，既防短跳线随意穿层，又让确需借道底层的长干线一次走完、不再反复穿孔碎裂地铜） |
| `cost.viaDensity` | 120 | 局部 100 mil 半径内已有过孔时的额外加罚，抑制过孔扎堆打碎两层地铜 |
| `cost.turn` | 20 | 每转 45°（在 5 / 10 / 12 / 15 / 20 / 25 中由 L1/B1～B3/T1 校准选定，抑制无谓小弯与台阶，[route-bench.md](route-bench.md) 第 1.3 节） |
| `cost.tee` | 120 | 信号网络在走线中段分叉（形成 T 形接头）的一次性加罚（引导优先焊盘到焊盘串珠；同时低于一对换层过孔代价） |
| `cost.teePower` | 80 | 电源网络在走线中段分叉（形成 T 形接头）的一次性加罚（低于信号网，避免电源主干大绕圈；地网络不走线不受影响） |
| `cost.diagonal` | 1.4 | 斜走长度倍率（由 1.35 调至 1.40：保持 √2 × 1.40 ≈ 1.98 < 2 的八方向最短路性质，避免 1.55 破坏八方向不变量；在 B1～B3/T1/S1/S2 上不退化且略提速，并在协商轮进一步减少无谓斜线） |
| `cost.bottom` | 0 | 底层每 mil 加罚（由 3 改为 0；底层保护改由 `gndLayerEntry = 600` + 默认 `direction` 长轴走向 `wrongDir = 1.5` 承担，彻底消除“怕底层长而故意打短跳线”的反向激励） |
| `cost.wrongLayer` | 2.5 | 规划软层偏好（`nets[].layer` 非 `strict`）走另一层时的每 mil 加罚 |
| `cost.wrongDir` | 1.5 | 层优先走向（`h` / `v`，默认底层沿板长轴）逆向走线的每 mil 加罚 |
| `cost.corridorOut` | 2.5 | 规划通道（`corridor`）区域外走线的每 mil 加罚（通道内 0，保持启发函数可采纳） |
| `cost.avoidSoft` | 12 | 规划软避让区（`avoid` `mode: "soft"`）内走线的每 mil 加罚 |
| `cost.maxRunOver` | 20 | 规划 `layers[].maxRunMil` 单段超限后的每 mil 加罚 |
| `cost.maxViasOver` | 2500 | 规划 `maxVias` 超出上限后的每个额外换层过孔重罚 |
| `cost.edgeNear` | 2 | 铜边离板边 < 40 mil（WL-RTE-003） |
| `cost.edgeParallel` | 4 | 平行于板边、铜边离板边 < 80 mil，再加在 `edgeNear` 之上（WL-RTE-003） |
| `cost.connectorFix` | 10 | 连接器不接网络的焊盘周围 40 mil（WL-MECH-004，重罚，不是禁止） |
| `cost.connectorBody` | 10 | 连接器本体下方，**只罚不接这个连接器的网络**（网络自身要接进该连接器尚未连通的焊盘时不计本体罚分，WL-MECH-004） |
| `cost.otherBlock` | 6 | 穿过别的功能块外框（[layout.md](layout.md) 第 4 节：块间走线不穿过别的块） |
| `cost.ownBlock` | 0.5 | 在本网络所在块的外框里走（让块间走线尽量从锚点出块） |
| `cost.sensitiveWeight` | 3 | 敏感网络的规则罚分与过孔代价均除以它（WL-SIG-001，防止高阻敏感网因过孔加价绕远超 500 mil） |
| `cost.neck` | 2 | 收窄段每 mil 加罚 |
| `cost.softCross` | 400 | 拆线重布与局部重布探测的 `soft` 搜索：每穿过一格工具走线 |
| `cost.diagCross` | 2000 | 失败诊断的 `diag` 搜索：每穿过一格固定的铜 |

`floorplan.json` 可以用 `routing.layers` 限定网络只走哪几层，例如 `{"routing": {"layers": {"VBUS": [1]}}}`；不写时两层都可以走。更细粒度的意图规划写在 `route-plan.json`（[route-plan.md](route-plan.md)）。

## 5. 布不通时的失败报告

报告（`--report` 的 `failures`、流水线的 RTE-R01、`wish next` 卡片里的 `{{route_options}}`）对每个布不通的网络写明：

- **要连的两个岛**：器件引脚，以及流水线里的“实例.端口”；
- **卡在哪里**：用 `diag` 模式再搜一次，路径上压到障碍的连续几段就是卡点（最多 3 处）。每处写坐标、层、挡路的东西
  （属于哪个实例或器件；或者是哪个网络的工具走线），以及通道宽度：
  - 需要 = 本网络线宽 + 两侧间距；通道里还有别的网络的工具走线时，再加上它们的线宽和间距；
  - 实际 = 只算固定障碍（焊盘、模板走线、禁布区、板边），在卡点处沿垂直方向量出的空隙；
  - 实际 ≥ 需要时，说明不是缝太窄，而是同一层上的走线交叉，“移动”没用，只有换层能解决；
- **2～4 个选项**，最后一个总是“把错误原文发给用户……”（一般是“问用户怎么办”；被禁布区隔开时写明是哪块禁布区、来自哪里）。候选修改有：
  - 允许走底层：只在网络被 `routing.layers` 限定为顶层时出现（`floorplan.json → routing.layers.<网络> 改为 [1, 2]`）；
  - 移动卡点两侧的实例：`floorplan.json → blocks.<实例>.x / y 改为 <数值>`；单独运行时移动器件：`design.json → pcb.place.<位号>[0 / 1]`；
  - 板子加宽、加高（卡点一侧是右边或上边的板边、安装孔时）：`floorplan.json → board.width_mm 改为 <数值>`，并注明是否超过 spec 的尺寸上限；
  - 两个岛被禁布区**完全隔开**时（`diag` 搜索也找不到路）：去掉全部禁布区再搜一次，路径穿过的就是隔断。**只报告，不提议改**：
    禁布区是机械约束或用户约束（例如晶振下方全层禁铺是用户明确要求的），工具和模型都不能改，也不作为选项让模型去选。
    卡点写明是哪块禁布区（原因、矩形）、来自哪里（`floorplan.json` 的 `keepouts[i]`、安装孔、功能块模板、`design.json` 的 `meta.layout.keepouts[i]`）、
    是机械约束还是用户约束；选项只给移动功能块、加宽板子这类，最后一项是
    “把错误原文发给用户：网络 X 被禁布区 Y 隔开，它来自 Z（机械约束 / 用户约束），工具不能修改它”。
    这时不给“手写这条线”的兜底，因为手写的线同样穿不过禁布区。
- **每个候选都真的试一次**：流水线里改一份 floorplan.json → 平面布局检查 → 展开 → 布线；单独运行时改一份 design.json 或布线参数再布。
  只保留能布通全部网络的（最多 3 个），写“已试过：这样改能布通”；试过不行的记在 `tried` 里（例如“仍有 TMR_OUT 布不通”）。
- 候选不到 2 个时补一个兜底：流水线里是“改用 L3，在 routes.json 里手写这条线”；单独运行时是“手工在 design.json 的 pcb.tracks 里补这条线”；
  被禁布区隔开时是“把两边的器件放到禁布区同一侧”。

流水线里布不通时，`design.json`、`routes.json` 都不动，只写 `reports/route.json`。模型照选项改了 floorplan.json 再 check，
状态机发现第 5 步负责的文件变了，回到第 5 步，依次重新检查到第 7 步。

例（用例 01 的 L2 平面布局，在 led 与 osc 两块之间加一道外壳加强筋禁布区 `[850, 830, 905, 1575]`，并且 4 个块间网络限定只走顶层；`wish check` 的输出）：

```
✗ E1 [RTE-R01] 位置：网络 TMR_OUT
     问题：布不通（没有通道）：led.IN（R10.1） ↔ osc.OUT（U3.3）。卡点：(620, 580) 顶层：通道已被 VBUS 的工具走线占用（拆线重布试过，让不开）；
           通道需要 58 mil，两侧（实例 usb 的走线（VBUS） 与 实例 chg 的走线（VBUS））之间有 115 mil，宽度够：是同一层上的走线交叉，只能走这一层的网络在这里绕不开；……
     修改：选一个：A. 允许网络 TMR_OUT 走底层（floorplan.json → routing.layers.TMR_OUT 改为 [1, 2]）——已试过：这样改能布通；
           B. 允许网络 VBAT 走底层（floorplan.json → routing.layers.VBAT 改为 [1, 2]）——已试过：这样改能布通；C. 把错误原文发给用户，问用户怎么办
```

## 6. 输出

- **流水线**：工具走线写进 `routes.json`，带 `"auto": true`；模型写的条目没有这个字段。重新运行时只替换 `auto` 条目。
  “每次从第 4 步的结果重新展开、不手改 design.json”的约定不变：design.json 是按 routes.json 重新展开得到的。
- **`meta.layout.teardrops`**（design.json 里）：布线器复核完后对每个剩余的走线中段 T 形接头写入 `{ at, net, layer, trunkWidth, branchWidth, note }`（格式见 `schemas/teardrops.schema.json`、`wish schema teardrops`），供 WL-RTE-017 校验；泪滴由第 8 步 build 在客户端按这些声明画成同网络铜皮（[client.md](client.md) 第 6 节）。重新运行或 `--strip-tracks` 时自动清掉过期的自动泪滴声明再重算。
- **`meta.wishboard.routing`**（design.json 里）：

| 字段 | 内容 |
|---|---|
| `tool`、`version`、`grid`、`maxRipup`、`inputHash` | 布线器、版本、网格、拆线重布上限、输入哈希 |
| `order` | 布线顺序 |
| `nets` | 每个网络：状态（`routed` 新布通／`already` 原本已连通／`failed`）、线宽、允许的层、连接次数、长度、过孔、底层长度、最大绕远比、被拆次数 |
| `ripups` | 拆线重布记录 |
| `failed` | 布不通的网络 |
| `necks` | 收窄的位置 |
| `fanout` | 扇出过孔：打了几个、哪些组打不下 |
| `stitch` | 单独运行时补的 GND 缝合过孔个数（流水线里由第 7 步展开时补，这里是 0） |
| `auto` | 兼容旧版的下标范围与自动泪滴声明 |
| `provenance` | 逐条走线与过孔的来源指纹记录（`version: 1`，每条 `{ source: "tool"\|"model"\|"author", fp }`）。重新运行时只替换 `tool`；指纹对不上或旧文件无指纹时按 `author` 保护，不因改一条锁死全部；手动走线（`model`/`author`）仅经 `--release`、`--strip-tracks` 或 `wish route edit` 显式放开 |
| `trimmed` | 清理死头的记录：每处 `{ net, layer, width, block, pass, end, at, to, removed_mil, whole }`（网络、层、线宽、所属块、第几轮、原端点、剪到哪里、剪掉的长度、是否整条删除）；没有死头时为空数组 |

- **报告**（`--report`、`reports/route.json`）另外有：耗时 `elapsed_ms`、A* 展开的状态数、统计（`stats`，过孔分换层、扇出、缝合三类）、**按网络汇总**（`perNet`：状态、顶/底层线长、过孔、绕远比、规划匹配）、**协商式布线收敛记录**（`negotiation`：轮数、每轮冲突网数、是否收敛、退回拆线重布的网络）、**规划履约清单**（`plan`：逐条是否满足、未做到原因）、**消除过孔记录**（`viaElimination`）、**局部重布记录**（`localReroute`：目标网络、被挤动网络、前后 `compare`）、**集中式布线质量指标**（`metrics`，来自 `src/metrics/routing.js`，含地平面碎裂、短跳线、敏感区异网铜、绕远、弯数、斜线例外等）、最差位置清单（`hotspots`，前 10 处）、放开的手动走线列表（`releasedManual`）、优化轮记录（`optimization`）、绕远（`detours`，比值 > 3 的带 `warn: true`）、斜线正交化例外（`diagExceptions`）、缝合过孔（`stitch`：补了几个、按用途分类 `byPurpose`、无法接地死铜岛列表 `deadCopper.ungroundable`、晶振外围缺口列表 `crystalGuard.gaps`）、复核（检查了几段走线、几个过孔、退回了哪些网络）、drc-lite、连通性、失败诊断（`failures`），以及 `--explain` 输出的代价解释与草图对比（`explain`）。
- **预览与改线子命令**：`wish route` 支持 `--preview <目录> [--zoom @C3:F4] [--congestion]` 及 `wish route preview --plan <plan.json>` 输出带编号网格、规划叠层、最差位置序号、手动/工具线区分的 SVG 与 PNG（本机有 Edge/Chrome 时自动转换）；另提供 `wish route plan-check`、`wish route compare`、`wish route hotspots`、`wish route edit`（改线用法见 [route-edit.md](route-edit.md)，规划用法见 [route-plan.md](route-plan.md)）。
- **程序接口的三个可选项**（`routeDesign(design, geometry, opts)`；CLI 不暴露，规模压力测试 `tools/bench-scale.js` 在用）：`opts.allowLargeBoard`（取消 100 × 100 mm 的板子上限，默认关）、`opts.onProgress({ pass, net, done, total, ok, ripRounds, expanded })`（每布完一个网络回调一次，不影响结果）；统计里的 `stats.expansion_limit_hits` 是 A* 因超过 `maxExpansions` 放弃的次数。

### 6.1 人工反馈变成回归测试

以后仓库所有者在预览图或实板评审中指出“某一段明明可以这样走”时，不再只做一次性手工微调，而是按下面固定流程把人工直觉沉淀为可复现的自动回归测试：

1. **用 `--explain --sketch` 复现并量化差异**：把人工给出的路线坐标传给 `wish route --explain <网络> --sketch "x1,y1;..."`，先确认草图在真实几何下是否合法（间距、板边、禁布区），再看逐项代价差值，定位到底是哪一项规则罚分失衡、代码实现与文档不符，还是贪心连接顺序没试到该拓扑；
2. **修算法/参数，不改规则门槛**：修掉实现缺陷（例如 `cost.connectorBody` 误罚本网络）、补齐拓扑搜索（优化轮）或按基准扫描校准参数，**不为了凑分数放松 lint 阈值**；若确实受其他更高优先级规则阻塞而走不通，保留 `--explain` 证据如实记录；
3. **沉淀为回归测试**：在 `test/route-pipeline.test.js`（或对应基准回归测试）中写死这条人工反馈的可检验特征——例如该网络在目标区域 0 换层过孔、走线经过期望走廊、整板非地过孔数 ≤ 实测值，以及 B1～B3 与 L1/L2 回放不退化；
4. **同步基准与预览图**：跑 `npm run bench:route` 与 `npm test`，把优化前后的数字和预览图记进 `docs/route-bench.md`，以后任何改动让该路线退化都会在测试里立刻暴露。

示例（任务 03f，T1 右上角 VBAT 与 U2–R7 间 DW_OD）：
- 仓库所有者先指出 C2 到 J2 可沿 Q1 上方全程顶层走通；用 `--explain VBAT --sketch` 查出主因是 `connectorBody` 误罚了接在 J2 上的 VBAT（多计 +2927.3 代价）且 BAT_N 未进电源排序，修复并加入优化轮后，VBAT 沿 Q1 上方全程顶层 0 过孔接进 J2.1；
- 进一步用 `--explain DW_OD` 查出 U2 与 R7 之间的 70 mil 短跳线并非真实平面交叉，而是先布的 `BAT_N` 走 Q1 左侧（x = 1185）挡住了 `DW_OD` 的顶层通道；在优化轮中加入“底层跳线投影定位挡路网络 + 原子耦合让路”后，`DW_OD` 与 `BAT_N`（改走 Q1 右侧 x = 1290）以及 `TMR_CAP` 与 `VSYS` 自动交换让路，T1 与 B3 的整板非地过孔均从 8 个降至 **0 个**，两条结论均已固化为回归测试。

示例（任务 03g，L1 过期手工走线与 B2 T 形接头，作者经验 E12/E13）：
- 仓库所有者指出 L1 模板 `VSYS` 在 R12 左侧有小台阶、`TMR_OUT` 从 U3 到 R10 有连续阶梯（主因是 03b 写死的块间坐标在 03e 整理摆放后过期），以及 B2 右侧 `VBAT` 主干中段分叉；
- 解决：清空 L1 的 `routes.json` 改由 `wish route` 自动布块间走线（保留 0 条手写走线），布线器加入焊盘 `w/2` 内缩落点、`cost.tee = 120 / teePower = 80` + 串珠候选拓扑、`cost.turn = 20` + `simplifyBends` 少弯拉直与剩余 T 形接头 `meta.layout.teardrops` 声明；L1/B2 线长从 2651.6 降至 2122.7 mil、总弯数 63→50（小台阶/锯齿/可简化均 0）、所有 7 处 T 形接头均声明泪滴，并已固化为 `test/route-beauty.test.js` 回归测试。

## 7. 不支持的功能和已知限制

- **实时交互式几何推挤（continuous geometric push-and-shove）**：不支持交互拖动时的连续几何滑移；但已支持通过 `wish route --only <网络|区域>` 结合 PathFinder 局部协商完成**局部重布与自动让位推挤**（自动挤动挡路的非锁定工具网、保护其余网络与手画走线不动），以及通过 `wish route edit` 做单段精修（[route-edit.md](route-edit.md)）；
- **等长、差分对、阻抗控制**：不支持；
- **四层及以上**：不支持，遇到直接报输入错误（退出码 2）；
- **绕远不设硬上限**：长度只进代价。绕远比超过 1.3 的连接写进报告，由 lint 的 WL-RTE-004 判定；超过 3 的，在流水线 `check` 输出里
  作为提醒 RTE-W01 单独列出（警告，不算失败）。例如上面那块加强筋、只把 TMR_OUT 限定走顶层时能布通，但绕了 6.4 倍：

  ```
  ! W1 [RTE-W01] 位置：网络 TMR_OUT
       问题：(340, 1140) → (1080, 1010) 走线 5571.96 mil，是曼哈顿距离 870 mil 的 6.405 倍（> 3），绕得很远
       修改：不算失败。想缩短：让两端的块在平面布局里靠近，或者允许这个网络走底层（floorplan.json → routing.layers）
  ```
- **大电流网络换层只打 1 个过孔**：WL-RTE-008 要求持续电流 ≥ 500 mA 时换层用 2 个过孔。现在只是把这类网络的过孔代价调到 1400（配合 `gndLayerEntry = 600`），尽量不换层；真的换层了，lint 会报出来；
- **地网络不走线**：两面 GND 铺铜由第 8 步 build 在客户端生成，布线器只给 GND 焊盘打扇出过孔并用 `stitchGroundVias` 见缝补地过孔（含死铜接地、晶振包地、回流孔与网格缝合）；没有声明铺铜的设计，GND 在连通性检查里会显示未连通；`chains` 第一版不支持地网络；
- **5 mil 网格**：引脚间距很小（< 0.5 mm）的器件可能出不了线，靠收窄和“从焊盘中心方向进出”缓解；更细的网格会慢；
- **客户端自动布线（备用方案）：任务 04 实测过（[route-bench.md](route-bench.md) 第 9 节 B4），不接进流水线。** 官方 `eda.js route`
  （`pcb_Document.autoRouting()`，没有参数）在 L2 布局上 25 个网络全部布通、保留全部模板走线、客户端 DRC 0 违规，但：
  不按 `netClasses` 的线宽（电源线 10 mil，要求 20 mil），连 GND 也走线（GND 本该由铺铜连通），给已经连通的网络补 7.98 mil 的短线，
  按 WishBoard 的 10 mil 间距有 10 处不够（试跑那次 27 处，两次结果不一样），出现 90° 拐角，lint 28/42（`wish route` 39/42）。所以只在 `wish route` 布不通、用户同意时手工使用：
  在临时副本上 `node tools/bench-b4.js`（或 `eda.js route`），再 `wish readback --from <回读> --geometry … --out …` 写回 `pcb.tracks`、`pcb.vias`，
  看 lint 和 drc-lite 的结果，由人决定是否采用；
- **窄通道里的斜线例外**：后处理正交化尝试 L 形、Z 形、“短斜 + 直线 + 短斜”和两段阶梯，并逐段复核；如果周围通道确实太窄、所有正交候选都通不过间距或禁布复核，会保留原来的斜线并记入报告 `diagExceptions`；需要强制“焊盘到焊盘”串连顺序的网络现可通过 `route-plan.json` 的 `chains` 声明（[route-plan.md](route-plan.md) 第 3.3 节）。

## 8. 演进与后续规划

- **为什么用“PathFinder 协商 + 意图规划”替代粗网格两阶段布线**：
  - 早期小板基准（B1～B3）一次布通不需要全局粗布线，但后续真实密板（B5）暴露了“先布的电源线横穿通道、把后续大量信号逼成短跳线换层”的顺序依赖问题；
  - 04d2 升级改为采用 **PathFinder 协商式布线**（第 3.3 节）直接按真实 5 mil 细网格迭代协商拥挤代价，再辅以 **意图级规划 `route-plan.json`**（层分工、通道、`chains` 连接顺序、避让与锁定）、**按次计价的地平面入口代价**、**双 `compare` 门控消除过孔**与**见缝补地过孔**，在无需维护两套粗/细模型的前提下大幅降低过孔数并恢复两层地平面连续性；
- **04e 新增能力与演进**：
  - 引入多方案并行布线（`--variants 1..6`、`worker_threads` 确定性择优 + 按「非地过孔 + 短跳线」升序挑最多 2 个备选版）与看图改线复查回路（`wish route review`，[route-review.md](route-review.md)），并接入流水线 L2（可选复查，默认 3 轮）与 L3（`routes.json` 可选、强制看图复查 + `review done --reason`，默认 8 轮）及考试方式 C（[exam.md](exam.md)）；
  - 修正 `compare` 顶层地平面口径（顶层仅按接地铜占比 ±1 个百分点判定，死铜数/死铜面积/最大占比/岛数均标参考）、`hotspots` `plane_cut`（底层保持第 2 级，顶层死铜移至第 3 级末尾且需 ≥ 0.5 个百分点门槛）与内存真实校验 `simplifiable_bend`、`edit` 工具地过孔让位与补回（守 WL-RTE-007 扇出过孔）；并对 `astar.js` 状态标记与方向展开做了纯性能重构（不改任何输出哈希）；
  - 后续留待处理：大电流换层自动双过孔阵列、多锚点功能块（05b）、局部重布 `--only` 的工具地缝合过孔自动让位、跨轮 `edits` 走线编号 `tN` 重排提示/稳定引用，以及自动清理死头后的二次拉直。

## 9. 思路来源

用到的都是教科书与公开学术论文算法，按这些思路自己实现，**没有复制任何代码**，也没有打开、下载或阅读过下面任何外部布线项目或官方脚本的源代码：

- C. Y. Lee, “An Algorithm for Path Connections and Its Applications”, *IEEE Transactions on Electronic Computers*, vol. EC-10, no. 3, pp. 346–365, 1961.
  <https://doi.org/10.1109/TEC.1961.5219222> —— 网格上的迷宫布线：把障碍画进网格、在网格上找路。
- P. E. Hart, N. J. Nilsson, B. Raphael, “A Formal Basis for the Heuristic Determination of Minimum Cost Paths”, *IEEE Transactions on Systems Science and Cybernetics*, vol. 4, no. 2, pp. 100–107, 1968.
  <https://doi.org/10.1109/TSSC.1968.300136> —— A* 搜索和可采纳的启发函数。
- Amit Patel, “Heuristics”（A* 网页教程）<http://theory.stanford.edu/~amitp/GameProgramming/Heuristics.html> —— 八方向网格的 octile 距离、同分时的打破方式。
- R. Nair, “A Simple Yet Effective Technique for Global Wiring”, *IEEE Transactions on Computer-Aided Design of Integrated Circuits and Systems*, vol. 6, no. 2, pp. 165–172, 1987.
  <https://doi.org/10.1109/TCAD.1987.1270260> —— 顺序拆线重布（rip-up and reroute，作为协商未收敛时的兜底）。
- L. McMurchie, C. Ebeling, “PathFinder: A Negotiation-Based Performance-Driven Router for FPGAs”, *Proceedings of the 1995 ACM Third International Symposium on Field-Programmable Gate Arrays (FPGA ’95)*, pp. 111–117, 1995.
  <https://doi.org/10.1145/201310.201328> —— **协商式布线（Negotiated Congestion Routing）的核心思路**：允许早期轮次共享过载资源，按当前拥挤因子 `p_fac` 与跨轮累加历史拥挤代价 `h(c)` 迭代重布冲突网络直至无冲突收敛；本仓库按该公开论文的算法原理在双层 PCB 网格上独立实现（含冲突网按影响面排序重布、停滞检测、局部协商推挤与顺序拆线重布兜底）。
- Freerouting <https://github.com/freerouting/freerouting>（GPL-3.0）、tscircuit <https://tscircuit.com>、KiCad 的交互式布线器
  （PCB 编辑器手册 <https://docs.kicad.org/10.0/en/pcbnew/pcbnew.html>）：只作为背景——自动布线器常见的功能划分，未阅读或引用任何源码。

以上链接 2026-12-08 逐条打开核实过（只读访问，不登录，没有下载代码）。

- **布完再优化（优化轮，`src/route/optimize.js`）与布完后消除过孔（`src/route/via-elim.js`）**：按过孔数与绕路比排序重试多种拓扑并做双 `compare` 门控单层消孔，结合本仓库的质量指标（`src/metrics/`）与真实几何复核自行实现，未复制任何外部代码。
- 由“规则 → 代价”的做法（进地平面优先层入口代价、局部过孔密度、贴板边加罚、连接器固定脚附近加罚等）来自本仓库的布局规则 `skills/wishboard-layout/rules.json`，不是来自上面的项目。
