# 功能块格式与架构检查

功能块是经过验证的小电路（例如“TP4056 充电”“555 无稳态振荡”），带参数、对外端口和指标算法。
第 3 步（architecture）模型只需要**从库里选块、填参数、给端口接网络**，写成 `blocks.json`；
后面的步骤由工具把块展开成 design.json。本任务只定义格式、实现加载和检查；**真正的功能块由任务 03b 编写**，
仓库的 `blocks/` 目前是空的，测试只用 `test/fixtures/blocks/` 下的三个最小测试块（`test_only: true`）。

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
| `powers`、`blocks`、`nets`、`expect`、`notes`、`name`、`type`、`bind` | 有 | 原样沿用 |
| `board`、`sheet` | 有（recipe 可以单独成板） | 允许写，块级不使用 |
| `params` | `{ "名字": "默认值" }` | 扩展为 `{ "名字": { default, unit, min, max, choices, series, desc } }`，可以检查范围 |
| `ports` | 个别 recipe 有，`{ "端口名": "块内网络名" }` | 扩展为 `{ "端口名": { role, net, v_min, v_max, current_mA, follows, desc } }`，`net` 就是官方的那个网络名 |
| `id`、`title`、`version`、`category`、`description`、`test_only` | 无 | 新增 |
| `metrics` | 无 | 新增：由参数算指标的方式 |
| `sch`、`pcb`、`geometry` | recipe 只有原理图器件，坐标由 build 生成 | 新增：原理图模板、PCB 模板（相对块原点）、焊盘缓存，由 03b 填写 |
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

（块名只是示意，真正的块名以 03b 写的库为准。）`metrics` 字段可选：`{ "spec 指标名": "块的指标名" }`，用于多个实例都能提供同一指标时指定哪一个。

`wish check` 在第 3 步做下面的检查：

| 代码 | 级别 | 检查 |
|---|---|---|
| ARCH-S01 / S02 | 错误 | 格式错误 / 实例 id 重复 |
| ARCH-L01 | 错误 | 功能块库是空的（03b 之前用 `WISH_BLOCKS_PATH` 指向测试块） |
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
