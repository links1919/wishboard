# mounting-holes：安装孔

## 用途

一个安装孔，使用内联封装，不需要外部封装库。用户不在 `blocks.json` 里写这个块，而是由 `wish expand` 按 `floorplan.json` 的 `mounting`（如 `{ "type": "grounded", "screw": "M2.5", "count": 4 }`）在四角各放一个，位号为 H1～H4。

- **接地孔（grounded）**：焊盘接 GND，外径等于垫圈外径，四周有 8 个 GND 过孔。
- **绝缘孔（isolated）**：焊盘不接网络，周围留出禁布圆。

## 参数

| 参数 | 默认 | 可选值 | 说明 |
|---|---|---|---|
| `screw` | M2.5 | M2、M2.5、M3 | 孔径按 ISO 273 精密级：M2 2.2 mm、M2.5 2.7 mm、M3 3.2 mm |
| `type` | grounded | grounded、isolated | 接地孔或绝缘孔 |

## 端口

| 端口 | 角色 | 说明 |
|---|---|---|
| GND | gnd | 接地孔的焊盘网络；绝缘孔不接 |

## 计算

尺寸不是手写的，而是由 `src/blocks/mounting.js` 按 `rules.json` 的规则计算：

- WL-MECH-002：孔径（ISO 273）；
- WL-MECH-003：垫圈尺寸（ISO 7089）和禁布半径（M2.5 为 129.9 mil）；
- WL-MECH-007：接地孔的过孔环。

`block.json` 中的数值只是 M2.5 接地孔的示意，展开时一律按参数重新计算。

孔心离板边的距离由 `wish expand` 计算，取以下三者中最大的一个，再落到 5 mil 网格上：

- 3 mm；
- 禁布半径；
- 过孔环外缘 + 12 mil。

M2.5 接地孔的结果是 165 mil。

## 布局要点

- 焊盘在构建出的工程里是**圆形**（见“已验证”）；WishBoard 的 lint、drc-lite 按它的外接正方形检查，间距只会算小。
- 8 个 GND 过孔放在外接正方形四条边的外侧，每边 2 个。过孔中心与方形边的距离要同时满足两条：
  - ≥ 过孔半径 + 6.5 mil（WL-RTE-007）；
  - 不超过“焊盘半径 + 过孔外径”（WL-MECH-007）。
- 禁布圆内只允许 GND 铜。floorplan 检查把“孔心 ± 154 mil”的方形区当作障碍物，功能块不能放进去。

## 已验证（任务 04，客户端 4.1.126）

- **内联安装孔能被官方 build.js 正确构建。** 构建出的 L1 板上，H1～H4 都是多层（第 12 层）焊盘：圆形（`ELLIPSE`）铜 236.3 mil、
  圆孔 106.3 mil（2.70 mm，M2.5），金属化，网络 GND（构建后回读，`reports/readback.json`）。
- 每个孔周围的 8 个 GND 过孔是独立过孔，导出时进了钻孔文件：L1 板钻孔 79 个 = 过孔 66（其中安装孔 32）+ 通孔焊盘 13（`reports/export.json`）。
- 圆形焊盘对过孔的实际间距（过孔边缘到焊盘边）：M2 10.3、M2.5 10.1、M3 10.0 mil；按外接正方形算是 6.5～7.2 mil。都满足 WL-RTE-007（≥ 6 mil）。
- 两面铺铜后，安装孔焊盘和过孔都连在 GND 铜上，客户端 PCB DRC 0 违规。
- 截图：`runs/2026-12-12_gpt-6.3-astra_case01-L1/reports/img/zoom-H1.png`。

## 已知限制

- 焊盘只能是圆形：内联封装写了钻孔的焊盘，官方 build.js 一律生成圆形铜和圆孔，写不出方形的通孔焊盘。
- 单块检查时，WL-RTE-001 记为“不适用”：安装孔块没有走线，也不承载工作电流。理由写在 `src/blocks/check.js` 的 `NOT_APPLICABLE_MOUNTING` 中。
- 只支持 M2、M2.5、M3 三种螺钉规格。

## 出处和参考

- `skills/wishboard-layout/rules.json`：WL-MECH-002（ISO 273 孔径）、WL-MECH-003（ISO 7089 垫圈、禁布半径）、WL-MECH-007（接地孔过孔环）。
- **参考了官方 eprj3 Skill 的配方格式 `recipe/mounting-holes.json`**：内联焊盘的写法 `[编号, x, y, 宽, 高, 钻孔]` 和 TEST_POINT 符号。只参考了格式，尺寸和过孔环是 WishBoard 按上面的规则重新计算的，没有复制配方的内容和代码。
