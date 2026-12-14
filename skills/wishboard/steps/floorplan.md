## 目标
把每个功能块实例放到板上，写 floorplan.json（L2、L3）。L1 档位跳过这一步：用板模板的布局。

## 输入
- {{work}}/spec.json 的 mechanical（尺寸上限、安装方式）
- {{work}}/blocks.json 的实例
- 每个块的外框、锚点、是否必须贴边：{{wish}} blocks show <块 id>
- 参考答案：{{wish}} boards show 555-breathing-typec（L1 板模板的布局）

## 输出
- 文件 {{work}}/floorplan.json，格式见 {{wish}} schema floorplan
- 板子尺寸用 mm（取 0.5 mm 的整数倍）；块坐标是块外框左下角在板上的位置，单位 mil，原点在板框左下角，Y 轴向上。

## 最小示例
{ "version": 1, "board": { "width_mm": 54, "height_mm": 37 },
  "mounting": { "type": "grounded", "screw": "M2.5", "count": 4 },
  "blocks": { "usb": { "x": 0, "y": 650, "rot": 0 }, "chg": { "x": 630, "y": 630, "rot": 0 } },
  "silk": { "boardName": "WishBoard-555", "version": "V1.0" } }

## 规则
- rot 一律写 0：块内芯片 1 脚、二极管阴极的方向是全板统一的，旋转会破坏它（WL-DFM-003）。
- 必须贴边的块（blocks show 里写了 edge）：外框那一侧离板边 ≤ 20 mil。
- 块外框之间至少留 50 mil；四角留给安装孔（工具自动放）。
- 按信号流向摆：接口 → 充电 → 电池 → 开关 → 主功能 → 指示；端口锚点相对的块放在一起。
- 坐标取 5 的整数倍。

## 验收
- 无论是否通过，先看 reports/placement.png（没有时看 reports/placement.svg）和清单里的块间飞线，再改 floorplan.json。
- {{wish}} check 会逐条给出修改建议，例如“把 usb 块向左移 120 mil”：照做即可。
- 通过时若带有 FP-A01 提示（两个块的同网络锚点差几 mil 没对齐，工具试布后确实有一个小台阶），它给出 A/B 两种挪法和“不改”，每种挪法后面括号里是工具试布得到的实际数字（小台阶、总弯、线长、过孔的前后对比）：选一个。选挪法就改 floorplan.json 再运行 check；不改也不影响通过。没有试布验证有好处的挪法时不会出现这条提示，不要自己去对齐锚点。

## 常见错误
- 用 mm 写块坐标。块坐标一律用 mil（1 mm ≈ 39.37 mil）。
- 板子比 spec 的尺寸上限大（FP-D02）：先压缩块间距，还放不下就问用户。
