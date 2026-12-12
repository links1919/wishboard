# 合成、平面布局、展开、块间走线与 drc-lite

本文说明流水线第 4～7 步：

- 第 4 步 compose：合成；
- 第 5 步 floorplan：平面布局；
- 第 6 步 expand：展开；
- 第 7 步 route：块间走线（L1、L2、L3 均由离线布线器 `wish route` 完成或补齐，算法见 [route.md](route.md)）。

另外还说明离线预检 `wish drc-lite`、L1 整板模板，以及什么时候需要客户端。功能块本身的格式见 [blocks-format.md](blocks-format.md)。

坐标约定与官方 design.json 一致：

- 单位 mil，原点在板框左下角，Y 轴向上；
- 旋转为逆时针；
- 板子尺寸用 mm，取 0.5 mm 的整数倍。

## 1. 第 4 步 compose（工具）：`blocks.json` → `design.json`、`geometry.json`、`bom.json`

流水线里由 `wish check` 自动执行。也可以单独运行：

```bash
node bin/wish.js compose --spec <spec.json> --blocks <blocks.json> [--design 旧 design.json] [--out 目录]
```

1. 第 3 步的架构检查必须通过，否则报 COMP-A01。
2. 求参数：
   - 用户给了值的参数，直接用；
   - 其余参数由 `derive` 算出，例如由 `charge_mA` 算 R_PROG；
   - `catalog` 无源件按取值查 `src/blocks/catalog.js`，得到立创编号和型号；目录里没有的取值报 COMP-C01。
3. 位号重新编号，按实例顺序、同一前缀连续编号，写进 `design.meta.wishboard.refMap`。工作目录里已有 design.json 时，**沿用它的 refMap**，位号不会因为重新合成而改变。
4. 网络改名：
   - 端口网络用 blocks.json 里接的系统网络名（如 VBAT）；
   - 块内网络加实例前缀（如 `chg` 的 `PROG` → `CHG_PROG`）。
5. 原理图：每个块的原理图框按顺序排开、互不重叠；导线、标签和电源符号随框平移。
6. 线宽和 expect：
   - 按端口电流写 `nets`、`netClasses` 和 `meta.layout.powerPaths`；
   - 由 spec 的指标范围反推器件取值范围，写进 `expect.valueRange`（例如 R3 3k～4.9k）。
7. BOM：没有可靠来源的单价一律为 null（待任务 06）。
8. 块缺少 sch、pcb 或 geometry（例如仅测试用的块）时报 COMP-B01。

同样的输入，输出逐字节相同。compose 不写 PCB 坐标。

## 2. 第 5 步 floorplan（L2、L3 由模型写；L1 跳过）

`floorplan.json` 写板子尺寸、安装孔和每个块的位置。字段表：`wish schema floorplan`。示例：`cases/01-555-breathing-typec/golden/floorplan.json`。

`wish check --step floorplan` 在展开前做快速检查。每条错误都给出具体的修改建议，例如“把 led 块向上移 35 mil”或“改 rot”：

| 代码 | 检查 |
|---|---|
| FP-S01 | 格式 |
| FP-B01 / B02 | 实例缺位置 / 写了 blocks.json 里没有的实例 |
| FP-D01 / D02 | 板子尺寸不是 0.5 mm 的整数倍 / 超出 spec 的尺寸上限。L1 的布局来自板模板、模型改不了，建议改为“回第 2 步问用户能否放宽尺寸”（第 3 步已由 L1-B04 提前检查） |
| FP-O01 | 块出了板框 |
| FP-G01 | 块外框重叠，或间隙不足 50 mil（与 WL-PART-001 一致） |
| FP-E01 / E02 | 必须贴边的块（`pcb.edge.required`）离板边超过 20 mil / 朝外的一侧没有对着板边 |
| FP-M01 | 块占用了安装孔区：孔心 ± 154 mil 的方形，加上禁布圆 |
| FP-K01 | 块进入板级禁布区 |
| FP-W01（提醒） | 坐标不在 5 mil 网格上 |
| FP-A01（提示，info 级，不卡关） | 同一块间网络的两个块锚点在一个方向上只差 0 ～ `routeBeauty.stepMax`（默认 30 mil，WishBoard 默认值，待校准，可在 `meta.layout.routeBeauty` 覆盖）而另一个方向上相距更远。**先试布，有效才提示**：有候选时在内存里 expand + wish route 试布（第 5 步 check 提供试布函数，`src/pipeline/impl/trial.js`），该网络试布后确实有小台阶（WL-RTE-016）才继续；每个挪法（一块移 N mil 对齐）先在副本上跑 `checkFloorplan`（不引出其他 FP 问题），再在副本上重新试布，只有“该网络小台阶减少、整板总弯不增加、非地过孔不增加、drc-lite 0、线长增加 ≤ 2 %”才列出，选项里写出试布得到的数字（“试布：小台阶 1→0，总弯 56→54，线长 3327.9→3337.9，过孔不变”）；两个挪法都不满足就不提示；没有候选时不试布。锚点差几 mil 但试布没有小台阶（布线器直接接焊盘）不提示 |

安装孔不写在 `blocks` 里。expand 按 `mounting` 在四角各放一个 `mounting-holes` 块（H1～H4）。孔心离板边的距离取以下三者中最大的一个，再向上取到 5 mil 网格：

- 3 mm；
- 禁布半径；
- 过孔环外缘 + 12 mil。

M2.5 接地孔是 165 mil。

## 3. 第 6 步 expand（工具）：写入 PCB 坐标

流水线里由 `wish check` 自动执行。也可以单独运行：

```bash
node bin/wish.js expand --spec <spec.json> --blocks <blocks.json> (--floorplan <floorplan.json> | --board <板 id>) [--routes routes.json] [--date YYYY-MM-DD] [--out 目录]
```

1. 各块的 PCB 模板（器件位置、块内走线、过孔）按 floorplan 的 x、y、rot 变换到板坐标。
2. 在四角放安装孔块。
3. 生成 `meta.layout`：
   - `connectors`：块的 `pcb.edge` 加上旋转。有了它，WL-MECH-001 才能判断插口朝向；
   - `powerPaths`、`keepouts`、`silk`（板名、版本、日期）、`mounting`、`testPoints`、`throughHole`；
   - `pours`：两面 GND 铺铜，实际由客户端在任务 04 生成；
   - `teardrops`：不可避免的走线中段 T 形接头泪滴声明（`at`、`net`、`layer`、`trunkWidth`、`branchWidth`、`note`），格式见 `schemas/teardrops.schema.json`（`wish schema teardrops`）；**泪滴由任务 04 在客户端生成**，design.json 中只保存声明；
   - 板模板的 `layout-intent.json` 浅合并进来。
4. 有 routes.json 时（L3，或 L1 板模板保留的少量人工走线）合并块间走线，并把功能块模板与 `routes.json` 中的 `teardrops` 变换合并到 `meta.layout.teardrops`。
5. 在空白的 200 mil 网格中心补 GND 缝合过孔（与 WL-RTE-012 用同一套网格）。**只有 L1 且板模板已把全部块间网络走完时在这一步补**；
   存在待布线的块间网络时（L1 自动布线、L2、L3）一律留到第 7 步布线、GND 扇出之后再补，算法不变——先补的话缝合过孔会占掉块间通道。
6. 整板连通性检查：
   - 块内网络断开：EXP-C01，错误；
   - 块间网络还没有走线：EXP-C02，记为“待布线”，写进 `meta.wishboard.unrouted`。L1（板模板留空 `routes.json` 由 `wish route` 生成块间走线）、L2、L3 都是预期结果（说明：第 7 步由 `wish route` 布线）。

expand 每次都从 compose 的结果重新展开，反复运行结果相同。

## 4. 第 7 步 route

| 档位 | 谁来做 | 工具做什么 |
|---|---|---|
| L1 | 工具：保留板模板 `routes.json` 中的少量人工走线（如有），其余块间网络由 `wish route` 生成（任务 03g） | 若全部块间网络已在第 6 步连通则直接验收；有待布线网络时与 L2 相同：由 `wish route` 布块间网络、写入 `meta.layout.teardrops`（泪滴由任务 04 在客户端生成）、打 GND 扇出与缝合过孔、drc-lite 与连通性复核 |
| L2 | 工具：离线布线器 `wish route`（任务 03c～03g） | 布块间网络 → 写 `meta.layout.teardrops`（泪滴由任务 04 在客户端生成）→ GND 扇出过孔 → 逐段复核 → 写 `routes.json`（`"auto": true`）→ 重新展开 → 补缝合过孔 → drc-lite、连通性（RTE-D01、RTE-C01）。布不通报 RTE-R01 和 2～4 个选项 |
| L3 | 模型写 `routes.json`（`wish schema routes`）里要亲自定的走线，工具补齐其余 | 先校验、合并模型走线（RTE-S01 格式、RTE-F01 读不到），模型走线不拆；其余同 L2 |

流程细节、失败时的选择题和状态机回退见 [pipeline.md](pipeline.md) 第 2.1 节；算法、参数和基准见 [route.md](route.md)、[route-bench.md](route-bench.md)。
`floorplan.json` 可以用 `routing.layers` 限定某个网络只走哪几层（例如 `{"routing": {"layers": {"VBUS": [1]}}}`），不写时两层都可以走。

`routes.json` 的端点写“实例.端口”（如 `chg.BAT`），由工具换算成锚点的板坐标；中间点写板坐标，拐角用 45°。端点不是锚点时报 EXP-R01；网络写错时报 EXP-R02。

## 5. L1 整板模板：`boards/<板 id>/`

```bash
node bin/wish.js boards list
node bin/wish.js boards show 555-breathing-typec
```

板模板目录里有这些文件：

- `blocks.json`：实例、块和端口连接；
- `floorplan.json`、`routes.json`、`layout-intent.json`；
- `README.md`：设计说明和实测结果；
- `preview.svg`：由 `tools/preview-svg.js --board` 生成。

L1 的 blocks.json 写 `"board": "<板 id>"`，**只能改参数**。实例、块和端口连接必须与模板一致，否则报 L1-B03 并列出差异。没写 board 报 L1-B01，板 id 不存在报 L1-B02。

## 6. `wish drc-lite`：离线铜间距预检

```bash
node bin/wish.js drc-lite --work <工作目录>
node bin/wish.js drc-lite --design design.json --geometry geometry.json [--json] [--no-connectivity]
```

**这是预检。** 几何是近似的：走线 = 线段 + 半线宽，焊盘 = 旋转矩形，过孔 = 圆。它**不替代官方 DRC（D001～D014）和客户端 DRC，最终以官方结果为准**。它不属于布局质量规则，不写进 rules.json。

| 代码 | 检查 |
|---|---|
| DL-01 | 不同网络的走线与走线间距 |
| DL-02 | 走线与焊盘间距 |
| DL-03 | 焊盘与焊盘间距（同一器件内部的焊盘不查，官方 DRC 也不报） |
| DL-04 | 过孔与其他铜的间距 |
| DL-05 | 铜到板边 |
| DL-06 | 铜进入禁布区（声明了 `keepGround` 的禁布区允许 GND） |
| DL-07 | 过孔孔径或环宽不足 |

阈值取 design.json 的 `pcb.rules`，缺省时用官方默认值：间距 10 mil、板边 12 mil。连通性检查把声明的铺铜（`meta.layout.pours`）计入。

几何模块 `src/drc-lite/geometry.js` 可以单独使用：

- `buildObstacles(design, geometry)`：返回带网络和层的障碍物列表；
- `querySegment(obstacles, { layer, net, a, b, width }, 阈值, { board, edgeClearance })`：返回距离小于阈值的障碍物。

### 6.1 与官方 DRC 的对照（基线 `runs/2026-12-06_opus-5.5_555/`）

| | 官方 drc.js（基线 RUN.md 第 4 节） | drc-lite |
|---|---|---|
| 错误 | 0 | 0（检查 99 个焊盘） |
| 警告 | 6 个 D010：J1.1～4、SW1.4、SW1.5 的槽孔焊盘环宽 | 不报。drc-lite 只检查过孔的环宽，不检查焊盘 |
| 连通性 | 客户端铺铜后连通 | GND 报未连通：地铜是在客户端里铺的，design.json 没有声明 pours |

## 7. 什么时候需要客户端

| 步骤 | 需要什么 | 什么时候做 |
|---|---|---|
| 第 7 步 route | 不需要：L1、L2、L3 均由离线布线器 `wish route` 布线或补齐（任务 03c～03g）；T 形接头泪滴只写入 `meta.layout.teardrops` 声明，**泪滴由任务 04 在客户端生成**；客户端自动布线作备用方案：未实现，任务 04 验证之后再决定 | — |
| 第 8 步 build | 客户端（官方 build.js） | 任务 04 |
| 第 10 步 export | 客户端 | 任务 04 |

还没有构建验证过的内容：

- 内联安装孔封装；
- L1 模板的官方 DRC；
- 两面 GND 铺铜。

这些都写明“待任务 04 验证”。
