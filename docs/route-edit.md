# 看图与按线段修改：`wish route hotspots / edit / compare`

> **原则**：修改走线一律使用 `wish route edit`，**不要直接手改 `design.json`**。直接改 `design.json` 容易引入短路、间距不足、压进禁布区或破坏来源指纹，且无法原子回滚。

本指南面向看图改线的模型，说明如何查看最差位置清单与预览图、如何编写 `edits.json`、如何验证改线是否变好。

## 1. 标准改线工作流

1. **看清单与整板图**：运行 `wish route hotspots`，拿到按类别分组的最差位置清单以及带编号网格的整板图（SVG + PNG）：
   ```sh
   node bin/wish.js route hotspots --design routed.json --geometry geometry.json --preview ./preview --congestion
   ```
   - 开头打印 `routesHash` 与各类别的数量统计；第 1 级（DRC、未布通）全部排在最前面，其余每一类按优先级各显示最差的 3 处，编号保留全局排名；
   - 只看某一类时加 `--kind <类别>`（如 `plane_cut`、`short_jumper`、`detour`、`diagonal_exception`、`dead_end`、`simplifiable_bend`），可配合 `--top N` 使用；
   - 整板图上叠加 **250 mil 粗网格**（列 `A, B, C…` 从左到右，行 `1, 2, 3…` 从下到上，与板坐标左下原点一致）；
   - 红色为顶层走线、蓝色为底层走线；实线为工具线（`tool`）、青边白虚芯为模型线（`model`）、黑边为作者线（`author`）；
   - 紫圈标出非地过孔，橙色虚线与橙圈高亮短跳线，带数字的红/橙/黄圆徽章只标清单中显示的那些最差位置（使用全局排名）；
   - 加 `--congestion` 可叠加 100 mil 网格拥挤度热力图。

2. **放大看目标区域与精确坐标**：光看图定不准坐标，对最差位置所在的格子运行局部放大，同时得到带编号的放大图与文字清单：
   ```sh
   node bin/wish.js route preview --design routed.json --geometry geometry.json --out ./preview/z1 --zoom @C3:D4
   ```
   - 局部放大图上标出每条走线编号 `tN`、过孔编号 `vN`、焊盘编号 `Ref.Pin`；
   - 同步生成 `z1-inventory.txt`（含 `routesHash`），逐条列出该区域内的走线（含每段 `tN.M` 的起止坐标、线宽、层、来源）、过孔、焊盘（中心与外接矩形）、器件外框和禁布区。

3. **写 `edits.json` 并原子执行**：
   ```sh
   node bin/wish.js route edit --design routed.json --geometry geometry.json --edits edits.json --out routed-v2.json --preview ./preview/step1
   ```
   - `wish route edit` 不覆盖原文件，全部操作合法才写出 `routed-v2.json`，自动同步 T 形接头泪滴声明（新接头补工具声明，失效工具声明删除，失效作者声明保留并在报告中提示），并输出改动区域修改前/修改后的放大对比图、新指标以及与原文件的 `compare` 结论；
   - 任何一条操作不合法（间距不够、短路、进禁布区、穿晶振/非屏蔽电感下方、线宽低于声明、未带 `--release` 删除 `author` 线、`rip` 未删到任何目标、端点引用已删或异网元素），整组操作**全部不执行**，不写输出文件，并报告撞到了什么编号和网络、差多少 mil，方便继续修正。

4. **比较两版结果**：
   ```sh
   node bin/wish.js route compare routed.json routed-v2.json --geometry geometry.json
   ```
   按四级优先级逐级判定（前一级分出好坏即定结论；以下容差均标注“WishBoard 默认值，待校准”）：
   - **第 1 级 · 能不能用（无容差）**：DRC 错误、未布通网络；
   - **第 2 级 · 电气**：电源干线穿窄芯片引脚数（WL-RTE-019，无容差）；晶振/非屏蔽电感下方异网铜（无容差）；**底层**（默认主地平面）看最大占比（±1 个百分点）、岛数（±1）、死铜数（±1）、死铜面积（±该层可铺面积 1%）；**顶层**只看“接到地的铜占可铺面积的比例”（±1 个百分点），顶层死铜数、死铜面积、最大占比与岛数照常输出并标“参考，不参与判定”。
   - **第 3 级 · 整齐**：短跳线（无容差）、斜线超出总长（逐段累加 `max(0, 长度 − diagMax)`，容差取 100 mil 和原值 5% 的较大者）。
   - **第 4 级 · 代价**：始终列非地过孔、非地线长（±1%）、弯数（±2%，至少 ±2 个）、小台阶+锯齿（无容差）。第 3 级决定更好时，若新增非地过孔超过 max(3 个, 原值 20%) 或非地线长增加超过 20%，改判需要判断并列出超预算项。作者经验 E15（2026-12-13）：偏好平行、横平竖直，允许略长或多弯；仅用三块板的七组版本校准，阈值均为 WishBoard 默认值，待校准。
   - **最差位置清单口径（04e 第 2.2、2.3 节与审核意见第 1 节）**：底层 `plane_cut` 保持第 2 级，只报使底层地平面不再完整（最大占比 < 99% 或有死铜）的走线；顶层死铜 `plane_cut` 归入第 3 级并排在最后，且只报去掉后能让顶层接地铜占比提高 ≥ 0.5 个百分点的走线；`simplifiable_bend` 的每一条建议先在内存里用 `edit` 校验（合法、连通、`compare` 不变差），通过才给出并附可直接照抄的 `edits`，走不通的只列问题与碰撞原因，不给建议走法。
   - **连续多步改线提醒**：连续改很多步时，建议直接使用复查回路 `wish route review`（见 [route-review.md](route-review.md)），自动与出发版和 `v0` 同时比较。

## 2. 位置与元素写法

| 对象 | 写法 | 示例 | 说明 |
|---|---|---|---|
| 粗网格区域 | `@列行` 或 `@列1行1:列2行2` | `@C3`、`@C3:F4` | 前面的 `@` **不可省**，否则会与电容 `C3` 混淆 |
| 板边带状区 | `edge:top\|bottom\|left\|right[/宽度]` | `edge:top/150` | 宽度单位 mil，省略时默认 100 mil |
| 矩形区域 | `[x1, y1, x2, y2]` | `[500, 400, 900, 700]` | 板坐标 mil，左下原点 |
| 焊盘 | `位号.焊盘号` | `C1.2`、`U1.14` | 必须存在于设计中 |
| 走线 / 线段 / 过孔 | `tN` / `tN.M` / `vK` | `t12`、`t12.3`、`v7` | 1 起全板唯一编号，不带网络名（兼容含 `#`、`/`、`.` 的网络名） |

## 3. `edits.json` 格式与三种操作

格式定义在 `schemas/route-edits.schema.json`（可用 `node bin/wish.js schema route-edits` 查看）：

- `version`：固定为 `1`；
- `routesHash`：原 `design.json` 的 16 位布线指纹（`wish route`、`hotspots`、`preview`、`edit` 的文字输出、JSON 和区域清单都会打印）。指纹对不上直接报错，防止删错线；
- `edits`：按顺序执行的操作数组，**每条必填 `reason`**。
- **编号约定（重要）**：
  - 同一份 `edits.json` 里，所有 `tN`、`tN.M`、`vK` 编号**一律指原文件**（与 `routesHash` 对应的那一份），不随前面 `rip` 错位；
  - 删掉一条线的某一段后，其余段仍可用原编号继续删；再删整条 `tN` 会删掉剩下的全部；
  - **这一组里新画的线没有编号**，同一份 `edits.json` 里后面的操作要用坐标 `[x, y]` 或焊盘 `Ref.Pin` 去接；
  - 端点引用前面已经删掉的线/段/过孔，或引用不属于本条 `net` 的元素，整组判为不合法；
  - 用 `tN` / `tN.M` 当端点时，取这条线上离对方最近的点（`route` 的对方是另一端，`draw` 的对方是相邻折线点；双方都用走线编号时取两条线之间最近的一对点）。

三种操作：

1. **`rip`（删除）**：支持三种指定方式：
   - 按编号：`{ "op": "rip", "target": "t12.3", "reason": "..." }` 或 `"targets": ["t12", "v7"]`；
   - 按某网络两焊盘之间：`{ "op": "rip", "net": "SIG_A", "between": ["R1.2", "C3.1"], "reason": "..." }`；
   - 按区域裁剪：`{ "op": "rip", "net": "SIG_A", "region": "@C3:D4", "reason": "..." }`（只删落在区域里的部分）。
   - 保护规则：模型可直接删 `tool` 和 `model` 的线；删 `author` 的线必须在命令行加 `--release <网络列表>`；**功能块内部的模板走线**不开放修改（点到时拒绝并指明所属功能块）。未点名的走线和过孔逐字节不变。
2. **`draw`（模型亲自画，来源记为 `model`）**：
   - 指定 `net`、`layer`（1 顶层 / 2 底层；四层板还有 15 内层1、16 内层2，手画不受“内层是否开放走线”限制）、`width`（不低于声明线宽）、`points`（`[x, y]`、焊盘如 `"R1.1"` 或过孔如 `"v7"`）和/或 `vias`；
   - 工具原样采用坐标，不做挪动，只做严格几何合法性校验；遇到**工具生成的**地缝合/扇出过孔挡路时会自动让位并在改完后按原规则补回（若原先有独立地过孔的地焊盘补不回来，整组不执行；作者和模型打的过孔不让位；报告写明让开几个、补回几个）；后续运行 `wish route` 时 `model` 线作为固定障碍受保护。
3. **`route`（模型给意图、工具算准，来源记为 `tool`）**：
   - 指定 `net`、`from`、`to`，可选 `layers`（如 `[1]` 强制单层；四层板可写 15、16）、`via`（建议经过点）、`corridor` / `region`（限定走廊区域）、`maxVias`（过孔上限，如 `0`）；同样支持工具地过孔自动让位与补回。

## 4. 完整示例（合成小板）

假设一块 1000 × 800 mil 的两层小板上，`P3.6/WR#` 连接 `R1.1`（165, 300）和 `R2.1`（565, 300），原工具走线 `t1` 打了一对短跳线过孔 `v1`、`v2` 和底层跳线 `t2`。

1. 查看原指纹与区域清单后，编写 `edits.json`：

```json
{
  "version": 1,
  "routesHash": "a1b2c3d4e5f60708",
  "edits": [
    {
      "op": "rip",
      "targets": ["t1", "t2", "v1", "v2"],
      "reason": "拆掉 P3.6/WR# 的短跳线换层段及过孔"
    },
    {
      "op": "draw",
      "net": "P3.6/WR#",
      "layer": 1,
      "width": 10,
      "points": ["R1.1", [165, 220], [565, 220], "R2.1"],
      "reason": "沿器件下方空旷走廊全程顶层直连，消除 2 个非地过孔"
    }
  ]
}
```

2. 执行并生成前后对比图：

```sh
node bin/wish.js route edit --design board.json --geometry geometry.json --edits edits.json --out board-v2.json --preview ./preview/step1
```

如果想让 A* 按走廊自动布出而不用自己算拐点，把第二条 `draw` 换成 `route`：

```json
{
  "op": "route",
  "net": "P3.6/WR#",
  "from": "R1.1",
  "to": "R2.1",
  "layers": [1],
  "corridor": "@A1:C2",
  "maxVias": 0,
  "reason": "让工具在 @A1:C2 走廊内单层布通 P3.6/WR#"
}
```

> **限制**：`wish route edit` 只用于单独的 `design.json`，在流水线工作目录（含 `state.json` 和 `wish.txt`）里运行会被拒绝，并提示改用 `wish route review --work <工作目录>`（见 [route-review.md](route-review.md)）。
