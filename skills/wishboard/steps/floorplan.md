## 目标
把每个功能块实例放到板上，写 floorplan.json。L1 档位跳过这一步（用板模板）。

## 状态
格式是草案，检查尚未实现（任务 03b）。现在停下并报告，不要先写这个文件。

## 输入
- {{work}}/spec.json 的 mechanical（尺寸上限、安装方式）
- {{work}}/blocks.json 的实例
- 每个块的外框、是否必须贴边：{{wish}} blocks show <块 id>

## 输出（草案）
- 文件 {{work}}/floorplan.json，格式见 {{wish}} schema floorplan
- 坐标单位 mil，原点在板框左下角，Y 轴向上。

## 最小示例
{ "version": 1, "board": { "width": 1900, "height": 1100 },
  "blocks": [ { "instance": "usb", "at": [0, 550], "rotation": 0, "edge": "left" } ],
  "mounting": [ { "at": [120, 120], "screw": "M2" } ] }

## 规则
- 面向用户的接口块必须贴板边，插口朝外。
- 块与块的外框不能重叠。
- 摆放顺序：接口 → 电源 → 主功能 → 指示灯。

## 常见错误
- 用 mm 写坐标。这里一律用 mil（1 mm ≈ 39.37 mil）。

## 需要数值时
用 {{wish}} calc，不要自己算。
