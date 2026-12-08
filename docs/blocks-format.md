# 功能块格式与架构检查

功能块是经过验证的小电路（例如“TP4056 充电”“555 无稳态振荡”），带参数、对外端口和指标算法。
第 3 步（architecture）模型只需要**从库里选块、填参数、给端口接网络**，写成 `blocks.json`；
后面的步骤由工具把块展开成 design.json。仓库的 `blocks/` 有用例 1 的 7 个功能块（任务 03b），清单见 [blocks/README.md](../blocks/README.md)。
`test/fixtures/blocks/` 下的三个最小测试块（`test_only: true`）只用于测试。

完整字段表：`node bin/wish.js schema block`（块）、`node bin/wish.js schema blocks`（blocks.json）。

## 1. 文件位置和查找顺序

- 每个块一个目录：`blocks/<块 id>/block.json`，`id` 必须与目录名相同，小写字母、数字和 `-`。
- 查找目录：先找环境变量 `WISH_BLOCKS_PATH` 列出的目录（多个用系统路径分隔符隔开，Windows 是 `;`，其他系统是 `:`），
  再找仓库的 `blocks/`。同名的块取先找到的。
- 格式有误的块不会加载，`wish blocks list` 会列出原因。

## 2. 与官方 recipe 格式的关系

格式以官方 eprj3 Skill（2.2.11 版）的 `recipe/*.json` 为基础扩展。我们读过它的 recipe 文件和 `scripts/recipe.js list|show` 的输出，
沿用了字段的含义，没有复制它的代码或 recipe 内容。

| 字段 | 官方 recipe | WishBoard 块 |
|---|---|---|
| `parts` | 与 design.json 相同 | 相同；字符串里可以用 `${参数名}`，网络名写块内网络名 |
| `powers`、`blocks`、`nets`、`expect`、`notes`、`name`、`type` | 有 | 原样沿用 |
| `bind` | 器件角色绑定 | 块级原样保留，WishBoard 暂不使用；指标里的 `metrics.<名字>.bind` 是另一回事，见第 5 节 |
| `board`、`sheet` | 有（recipe 可以单独成板） | 允许写，块级不使用 |
| `params` | `{ "名字": "默认值" }` | 扩展为 `{ "名字": { default, unit, min, max, choices, series, desc } }`，可以检查范围 |
| `ports` | 个别 recipe 有，`{ "端口名": "块内网络名" }` | 扩展为 `{ "端口名": { role, net, v_min, v_max, current_mA, follows, desc } }`，`net` 就是官方的那个网络名 |
| `id`、`title`、`version`、`category`、`description`、`test_only` | 无 | 新增 |
| `metrics` | 无 | 新增：由参数算指标的方式 |
| `sch`、`pcb`、`geometry` | recipe 只有原理图器件，坐标由 build 生成 | 新增：原理图模板、PCB 模板（相对块原点）、焊盘缓存，见第 9 节 |
| `derive`、`parts[].catalog` | 无 | 新增：派生参数和按取值查目录，见第 8 节 |
| `bom`、`sources` | 无 | 新增：采购信息（立创编号、价格、价格日期、基础库/扩展库）和数据手册出处 |

## 3. 参数

```json
"params": {
  "rb": { "default": "330k", "unit": "Ω", "min": "1k", "max": "1M", "series": "E24", "desc": "放电电阻" },
  "color": { "default": "red", "unit": "", "choices": ["red", "green"], "desc": "颜色" }
}
```

- 取值可以写数字（按 `unit` 理解）或带前缀的字符串：`47k`、`4k7`、`4R7`、`10uF`、`100n`、`500mA`。
- 有 `choices` 的只能从中选；有 `min`/`max` 的超出就报错；`series` 只用于提醒。
- 代入时保留用户的写法：`blocks.json` 里写 `"rb": "100k"`，器件值就是 `100k`。

## 4. 端口

| role | 含义 | 必填 |
|---|---|---|
| `power-out` | 向外供电 | `v_min`、`v_max`（或 `follows: "另一个端口"`，例如开关的输出跟随输入）；`current_mA` 为最多能提供的电流 |
| `power-in` | 从外面取电 | `v_min`、`v_max` 为允许的输入范围；`current_mA` 为最多消耗的电流 |
| `signal-in` / `signal-out` | 信号 | 可写电平范围 |
| `gnd` | 地 | |

`net` 是块内网络名，必须在 `parts` 的引脚里出现。

## 5. 指标

```json
"metrics": {
  "period": { "fn": "ne555.astable", "args": { "ra": "${ra}", "rb": "${rb}", "c": "${ct}" } },
  "led_current": { "fn": "led.current", "args": { "vs": "${port:VIN}", "vf": "${vf}", "r": "${r_led}" } }
}
```

- 键是 spec 的标准指标名；`fn` 是 `src/metrics/registry.js` 里的函数（`ne555.astable`、`tp4056.charge`、`led.current`、`rc.filter`、`ldo.thermal`、`battery.life`）。
- `${参数名}` 取参数值；`${port:端口名}` 取该端口所接网络的标称电压（电压范围的中点）。
- `out` 选函数的哪个输出，默认与键相同。
- `bind`：`{ "函数参数": "块内位号" }`，例如 `{ "rprog": "R3" }`。compose 把它换成实际位号，写进 `design.meta.wishboard.metrics`。
  这样 `wish verify` 可以从 design.json 里的实际器件值反算指标，而不是相信参数。

## 6. 块的格式检查

除了 JSON Schema，加载时还检查：`id` 与目录名一致；每个 `${…}` 都有对应参数；`follows` 只能用在 power-out 上并指向存在的端口；
power-out 和 power-in 必须有电压范围；端口的 `net` 在 parts 里出现；指标函数存在、参数齐全、没有多余参数、输出存在；
参数默认值本身在范围内。

## 7. blocks.json 与架构检查

```json
{ "version": 1,
  "instances": [
    { "id": "usb", "block": "usb-c-input", "ports": { "VBUS": "VBUS", "GND": "GND" } },
    { "id": "osc", "block": "ne555-astable", "params": { "rb": "330k" },
      "ports": { "VCC": "VSYS", "OUT": "TMR_OUT", "GND": "GND" } } ] }
```

（块名只是示意，真正的块名用 `wish blocks list` 查看。）`metrics` 字段可选：`{ "spec 指标名": "块的指标名" }`，用于多个实例都能提供同一指标时指定哪一个。

`wish check` 在第 3 步做下面的检查：

| 代码 | 级别 | 检查 |
|---|---|---|
| ARCH-S01 / S02 | 错误 | 格式错误 / 实例 id 重复 |
| ARCH-L01 | 错误 | 功能块库是空的（`WISH_BLOCKS_PATH` 指向的目录里没有功能块，仓库 `blocks/` 也被移走） |
| L1-B01 / B02 / B03 | 错误 | L1 档位：blocks.json 没写 `board` / 板模板不存在 / 实例、块或端口连接与板模板不一致（只能改参数） |
| L1-B04 | 错误 | L1 档位：板模板的尺寸超过 spec 的上限。提示回第 2 步问用户能否放宽；不能放宽时把错误原文告诉用户（第 6 步的 FP-D02 是兜底） |
| ARCH-C01 | 错误 | 参数决定的阻容值（`parts[].catalog`）不在器件目录里：列出目录里最接近的可用值和对应的指标结果；要用其他值需等选型功能（任务 06） |
| ARCH-B01 | 错误 | 功能块不存在（提示最接近的块名） |
| ARCH-P01 / P02 | 错误 | 参数名写错 / 参数无法理解、不在可选值里或超出范围 |
| ARCH-N01 / N02 | 错误 | 端口没接（不接要写 `"NC"`）/ 端口名写错 |
| ARCH-N03 | 提醒 | 电源输入或地端口标成了 NC |
| ARCH-V01 | 错误 | 同一网络上的电压不兼容：power-out 的范围必须落在所有 power-in 的允许范围内（信号电平同理） |
| ARCH-V02 | 错误 | 同一网络有两个 power-out |
| ARCH-V03 | 错误 | 网络上有 power-in 但没有任何供电 |
| ARCH-V04 | 错误 | 地端口接到了电源网络 |
| ARCH-V05 | 提醒 | 网络电压无法确定 |
| ARCH-V06 | 错误 | 用电总和超过供电能力 |
| ARCH-M01 | 错误 | 指标不达标：列出算出的值、要求范围、差距，以及由 `wish calc` 反算的建议参数 |
| ARCH-M02 | 提醒 | 没有块能算这个指标，留给 `wish verify` 从 design.json 反算 |
| ARCH-M03 / M04 | 错误 | 多个实例都能提供同一指标 / `metrics` 绑定写错 |
| ARCH-M05 | 提醒 | 参数或端口有错，指标算不出来 |
| ARCH-F01 / F02 / F03 | 错误 | blocks.json 不存在 / 不是合法 JSON / spec.json 读不出来 |

参数有错的实例不计算指标（先修参数）。

`board` 字段：L1 档位写整板模板 id（`wish boards list`），例如 `"board": "555-breathing-typec"`。L2、L3 不写。

## 8. 派生参数和器件目录

```json
"params": { "charge_mA": { "default": 300, "unit": "mA", "min": 100, "max": 1000, "desc": "…" },
            "rprog": { "default": null, "unit": "Ω", "min": "1.2k", "max": "12k", "series": "E24", "desc": "…" } },
"derive": { "rprog": { "fn": "tp4056.rprog", "args": { "current": "${charge_mA}" }, "out": "rprog" } },
"parts": [ { "id": "R3", "value": "${rprog}", "catalog": "R0603", "pins": { "1": "PROG", "2": "GND" } } ]
```

- **派生参数**：`default: null` 的参数由 `derive` 算出。函数在 `src/blocks/derive.js` 中：
  - `tp4056.rprog`；
  - `ne555.design`：先挑 E6 电容，再反算 E24 电阻；
  - `led.resistor`：取不小于理想值的 E24。

  用户在 blocks.json 里直接给值时，不再计算。算出的值同样要检查范围。
- **器件目录**：`parts[].catalog`（R0603、C0603、C0805）表示这个无源件的取值由参数决定。compose 按取值查 `src/blocks/catalog.js`，填写立创编号和型号。
  - 目录只收录已核实编号的器件，目前取自基线 design.json，这些器件都通过了官方库导入；
  - 目录里没有的取值，第 3 步就报 ARCH-C01，列出最接近的可用值和换用后的指标（例如 `charge_mA=500` 要 2.4k，目录里最接近的 3.9k → 307.7 mA）；第 4 步的 COMP-C01 是兜底；
  - ARCH-M01 的修改建议如果不在目录里，会改荐目录里能达标的取值；
  - 不会自己编造编号；实时选型留给任务 06。

## 9. PCB 模板和几何缓存

`pcb` 里的坐标都相对块原点，单位 mil，块不旋转。字段表见 `wish schema block`，下面是要点：

| 字段 | 作用 |
|---|---|
| `place`、`tracks`、`vias` | 块内器件位置、走线和过孔，格式与官方 design.json 的 `pcb` 相同 |
| `bbox` | 块外框。floorplan 检查用它判断重叠和间距（≥ 50 mil）；必须贴板边的块，外框的那条边就是贴板边的边 |
| `anchors` | 端口锚点 `{ 端口名: [x, y] }`。块内走线从端口焊盘引到锚点，块间走线（routes.json）从锚点接出 |
| `edge` | 必须贴板边的器件：`side`（块不旋转时朝外的一侧）、`facing`（插口朝向）、`role`、`ref`、`confirmed`。expand 加上旋转后写进 `meta.layout.connectors`，WL-MECH-001 据此判断插口朝向。`confirmed: false` 表示朝向是推断的，还没有在客户端或实物上核对 |
| `powerPaths`、`testPoints`、`silk`、`throughHole`、`keepouts` | 块内的 `meta.layout` 片段。位号用块内位号，由 compose 或 expand 换成实际位号 |
| `mounting` | 只用于安装孔块：尺寸由 `src/blocks/mounting.js` 按螺钉规格计算 |

`geometry` 缓存块内器件的焊盘和外框，格式与官方 `build.js --geometry` 的输出相同。用例 1 的块原样取自基线 `geometry-v2.json`。有了它，lint、drc-lite 和连通性检查都可以离线运行，不需要客户端。

## 10. `wish block check`：功能块自检

```bash
node bin/wish.js block check <块 id> [--params k=v,...] [--no-official] [--out 目录] [--json]
```

用默认参数（或 `--params` 给的参数）把一个块单独放在一块检查板上，依次检查：

1. 参数范围和派生、目录查找；
2. 原理图自检：引脚都接上，导线端点落在引脚或导线上，不同网络不相碰；
3. lint-pcb：must 级规则不能失败，也不能“无法判断”。只对整板有意义的规则（板子尺寸、安装孔等）记为“不适用（单块检查）”，理由写在 `src/blocks/check.js` 的 `NOT_APPLICABLE` 中；
4. drc-lite 0 错误；
5. 块内网络全部连通；
6. 官方 `intent.js` 0 错误：在临时副本上运行，没有找到官方 Skill 时跳过。

退出码：0 通过；1 不通过；2 输入错误。block check 用到了 compose、expand 和 drc-lite 的代码。

