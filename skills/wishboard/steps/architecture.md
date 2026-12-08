## 目标
选功能块，写 blocks.json：用哪些块、参数多少、每个端口接哪个网络。

## 输入
- {{work}}/spec.json（功能、电源、指标）
- 有哪些块：{{wish}} blocks list
- 某个块的参数和端口：{{wish}} blocks show <块 id>（会给出可以直接抄的实例模板）

## 输出
- 文件 {{work}}/blocks.json，格式见 {{wish}} schema blocks

## 最小示例
{ "version": 1,
  "instances": [
    { "id": "chg", "block": "tp4056-charger", "params": { "charge_mA": 300 },
      "ports": { "VIN": "VBUS", "BAT": "VBAT", "GND": "GND" } } ] }

## 规则
- 每个块的每个端口都要写：接网络名，或写 "NC"（不接）。
- 网络名用大写字母、数字和下划线，例如 VBUS、VBAT、GND。
- 一个网络只能有一个供电端口（power-out）。
- params 只写要改的，不写就用默认值。参数单位见 blocks show。
- 一个指标有多个块都能提供时，在其中一个实例里写 "metrics": { "period": "period" } 绑定。
- L1 档位：从板模板复制 blocks.json（{{wish}} boards show <板 id>，会给出完整文件，含 "board" 字段），只改 params，不增删实例、不改端口。

## 验收
- 块存在，参数在范围内，端口全部接上或标为 NC。
- 同一网络上电压兼容：供电电压范围落在每个用电端口的允许范围内。
- 用块的公式算出的指标达到 spec 的要求。没达到时，错误里给出差距和建议参数（由 calc 算出），照抄即可。

## 常见错误
- 自己编块 id 或端口名。只用 blocks list / blocks show 里出现的。
- 把 5 V 供电接到只允许 4.2 V 的端口。
- 参数单位写错。电阻写 "47k"，电容写 "10uF"，电压写数字。

## 需要数值时
用 {{wish}} calc（例如 calc 555 --period 4 --duty 0.55），不要自己算。
