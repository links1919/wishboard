## 目标
把用户的一句话愿望写成 spec.json（规格）。只写用户说了的和你确定的；拿不准的写成问题。

## 输入
- 用户原话：{{wish_text}}
- 字段表（必看）：{{wish}} schema spec

## 输出
- 文件 {{work}}/spec.json（UTF-8）。不要写 answers，不要改 wish.txt 和 state.json。

## 最小示例
{ "version": 1, "wish": "（逐字复制用户原话）",
  "product": { "name": "呼吸灯板", "summary": "一句话说明" },
  "functions": [ { "id": "osc", "kind": "oscillator", "desc": "LED 缓慢呼吸",
    "metrics": [ { "key": "period", "label": "呼吸周期", "min": 3, "max": 6, "unit": "s" } ] } ],
  "power": { "input": { "type": "usb-c", "v_min": 4.75, "v_max": 5.25, "current_mA": 500 },
    "battery": null,
    "rails": [ { "name": "VBUS", "v_min": 4.75, "v_max": 5.25, "source": "input", "via": "direct" } ] },
  "interfaces": [ { "id": "usb", "type": "usb-c", "purpose": "供电", "user_facing": true } ],
  "mechanical": { "layers": 2 },
  "constraints": [], "assumptions": [],
  "questions": [ { "id": "Q1", "q": "板子最大多宽（mm）？", "field": "mechanical.max_width_mm", "default": 50 } ] }

## 规则
- 指标写 key、min/max（或 target）和 unit。key 先从这些里选：period、frequency、duty、
  charge_current、led_current、battery_life、output_voltage、cutoff_freq、time_constant。
- 用户没说的数值：有把握的写进 assumptions；拿不准的写进 questions，每条带 default。
- 用户说“不允许 / 必须”的写进 constraints，kind 选最贴近的一项；用户原话要求的加 locked: true。
- 对外供电的电压（例如给灯带的 12 V）也写成一条 rails。
- 电池写 chemistry、cells、capacity_mAh；电压范围可以不写，工具按化学体系补典型值。

## 验收
- 格式符合 wish schema spec；一致性规则（SPEC-C01…C06）没有错误。提醒可以留着。
- 工具会自动补问题（例如成本目标）并写回 spec.json，不要删。

## 常见错误
- 数字写成带单位的字符串，例如 "5V"。只写 5，单位看字段名。
- 自己编需求。拿不准就写成问题。
- 发现需求自相矛盾就自己改需求。矛盾交给工具报出来，再问用户。
- check 报出矛盾（SPEC-C01 等）时：马上把工具加的 Q-C01-… 原样问用户，按回答改 spec，再 check。

## 需要数值时
用 {{wish}} calc（calc 555、calc rprog、calc led、calc battery 等），不要自己算。
