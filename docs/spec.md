# 规格 spec.json

第 1 步（spec）由模型把用户的一句话写成结构化规格，第 2 步（confirm）把要问用户的问题一次问完、把回答填回去。
完整的字段表用 `node bin/wish.js schema spec` 查看（由 `schemas/spec.schema.json` 生成，文档和工具不会不一致）。

## 1. 结构

| 部分 | 内容 | 备注 |
|---|---|---|
| `version` | 固定为 1 | |
| `wish` | 用户原话 | 与 `wish.txt` 不一致时工具改回原话 |
| `product` | `name`、`summary` | |
| `functions[]` | `id`、`kind`、`desc`、`metrics[]` | 量化指标见第 2 节 |
| `power` | `input`（类型、电压范围、电流）、`battery`（化学体系、节数、容量）、`rails[]` | `rails[].source` 写 input、battery 或另一条轨的名字；`via` 写直连、开关或稳压类型 |
| `interfaces[]` | `id`、`type`、`purpose`、`user_facing` | `user_facing: true` 的接口必须贴板边 |
| `mechanical` | 最大宽高、层数、板厚、`mounting`（`grounded` / `isolated` / `none`，螺钉规格，孔数） | |
| `cost` | `target_cny`（元）、`quantity` | `target_cny: null` 表示用户明确不设目标 |
| `constraints[]` | `id`、`kind`、`text`、`locked`、`value` | 用户原话里的要求加 `locked: true`，任务 05 的增量修订不能改 |
| `assumptions[]` | `id`、`text`、`field`、`value`、`source` | `source`：model 模型假设；default 按默认值处理的问题；tool 工具补的 |
| `questions[]` | `id`、`q`、`field`、`default`、`options`、`kind` | 每条都要有默认值；`kind: "conflict"` 的问题不能用默认值 |
| `answers` | `{ "问题 id": 回答 }` | 第 2 步才写 |
| `conflicts[]` | `id`、`rule`、`text`、`resolved`、`resolution`、`source` | 工具检测到的矛盾自动写入，`source: "wish check"` |

可选字段 `name`、`function`、`mcu`、`package`、`environment.temp_c`、`power.current_mA` 沿用官方 intake 的字段名（见第 5 节）。

数值一律写数字，不带单位。单位由字段名决定（`_mm`、`_mA`、`v_` 开头为伏），量化指标由 `unit` 字段决定。
写成 `"5V"` 这样的字符串会报 SPEC-S01，并提示“写成数字”。

## 2. 量化指标

```json
{ "key": "period", "label": "呼吸周期", "min": 3, "max": 6, "unit": "s", "source": "user" }
```

- `min`、`max`、`target` 至少写一个；只写 `target` 时按 ±`tolerance_pct`（默认 10%）理解。
- `key` 先从标准名里选，后面的步骤才能自动核对：

| key | 含义 | 量纲 | 由谁核对 |
|---|---|---|---|
| period / frequency / duty | 振荡周期、频率、占空比 | 时间 / 频率 / 比例 | `calc 555` |
| charge_current | 充电电流 | 电流 | `calc rprog` |
| led_current | LED 电流 | 电流 | `calc led` |
| battery_life | 续航 | 时间 | `calc battery` |
| output_voltage | 输出电压 | 电压 | （待功能块提供） |
| cutoff_freq / time_constant | RC 截止频率、时间常数 | 频率 / 时间 | `calc rc` |
| ldo_dissipation / temp_rise | LDO 功耗、温升 | 功率 / 温度 | `calc ldo` |

- 单位可以带前缀：`ms`、`kHz`、`mA`、`%` 等；量纲与 key 不符时报错（例如周期写成 `V`）。
- 非标准的 key 也允许写，工具只给一条说明，不参与自动核对。

## 3. 一致性规则

规则写在 `src/spec/consistency.js` 的 `RULES` 表里，新增一条规则只需要加一项。

| 代码 | 级别 | 规则 | 工具的动作 |
|---|---|---|---|
| SPEC-C01 | 错误 | 某条电源轨的电压高于所有输入电压（包括电池最高电压），但约束里禁止升压（`kind: "no-boost"`），或者没有升压类功能 | 禁止升压时是需求矛盾：写入 `conflicts`，加一道选择题 `Q-C01-<轨名>`（`kind: "conflict"`）。只是缺功能时让模型补功能，不问用户 |
| SPEC-C02 | 错误 | 电池供电的电源轨不在电池电压范围内，又没有对应的稳压功能（或 `via` 写的稳压类型做不到，例如 LDO 升压） | 电池电压没写时按化学体系 × 节数取典型值，并在说明里注明 |
| SPEC-C03 | 提醒 | 有面向用户的接口，但没有安装方式，也没有尺寸约束 | 已经有 `mechanical.*` 的问题时降为说明 |
| SPEC-C04 | 错误 | 量化指标 min > max、单位不能识别、单位量纲与 key 不符、target 不在 min～max 之间 | |
| SPEC-C05 | 提醒 | 成本目标缺失或 ≤ 0 | 加入问题 `Q-COST`；按默认值处理后不再提醒 |
| SPEC-C06 | 错误 | 既没有输入电源也没有电池 | |

另有格式类代码：SPEC-S01 格式错误（带中文路径和“是不是想写”提示）、SPEC-S02 编号重复、SPEC-F01 文件不存在、
SPEC-F02 不是合法 JSON（报行列）、SPEC-C00 模型自己记下的矛盾还没解决。

**矛盾的闭环**：工具写入的矛盾编号为 `C01-<对象>`。用户回答后，模型按回答修改 spec（删约束、改电压或加功能），
重新检查时规则不再触发，工具把矛盾标为 `resolved: true` 并写明原因。模型自己发现的矛盾（`source: "model"`）需要它自己标为已解决。

格式不对时不跑一致性规则，先把格式修好。

## 4. 确认步骤（confirm）

- `questions` 为空：直接通过。
- 否则步骤卡把全部问题列出来，要求模型**一次性**问用户，把回答写进 `answers` 再检查。
- 回答写成 `"1000mAh"`、`"30 元"` 也可以：问题有 `field` 且默认值是数字时，工具取出数字填进去，并说明是怎么理解的；理解不了报 CONF-004。
- 没有人可以回答时（评测、回放），用 `wish check --assume-defaults`：没回答的问题按默认值填入 `field`，同时在 `assumptions` 里记一条 `A-<问题 id>`、`source: "default"`。
- `kind: "conflict"` 的问题不能用默认值（CONF-002），流水线停在这里，必须由用户决定。
- 其他代码：CONF-001 问题没回答、CONF-003 `answers` 里有不存在的问题（提醒）、CONF-S01 / F01 / F02 同 spec。

## 5. 与官方 intake 需求表的区别

官方 eprj3 Skill 的 `scripts/intake.js` / `scripts/lib/intake.js`（2.2.11 版）定义了一张需求表和追问协议：字段分为必填、需要问、有默认值三档，
缺必填字段就追问。我们参考了它的字段名和“缺什么就问什么”的思路，没有复制它的代码。

**沿用的字段名**：`name`、`function`、`power.input`、`power.rails`、`power.current_mA`、`interfaces`、`mcu`、`package`、`cost.quantity`、
`environment.temp_c`；官方的 `board.layers` 在我们这里是 `mechanical.layers`。

**结构上的差别**：官方 `power.input` 是一句话（“5V USB-C”），我们拆成类型和电压范围，`rails` 写成带来源和得到方式的对象，这样工具能做电压推理。

**我们多出来的部分**：

| 我们有、官方没有 | 用途 |
|---|---|
| 成本 `cost.target_cny`（人民币），参与选型比较 | 官方 `cost.target_usd` 只记录，不参与比较 |
| 量化指标 `functions[].metrics[]` | 每一步都能用 `wish calc` 核对，`wish verify` 从实际器件值反算 |
| 锁定约束 `constraints[].locked` | 增量修订时保留用户明确的要求 |
| 矛盾检测 `conflicts[]` + 一致性规则 | 需求自相矛盾时先问用户，不让模型自己“圆”过去 |
| 假设记录 `assumptions[]` | 用了默认值、做了假设都留痕，便于验收 |
| 电池 `power.battery` | 电池电压范围参与规则 C01、C02 |

**官方有、我们暂时没有的**：`schematic.sheets`、`constraints.differential`、`constraints.crystal`、`output.schematic_only`、`recipes`。
这些属于后面的步骤（组装和出图）需要的信息，等对应步骤实现时再决定是放进 spec 还是由功能块决定。
