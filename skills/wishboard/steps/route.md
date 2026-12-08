## 目标
布线。当前档位：{{level}}。
- L1（工具）：板模板的块间走线已在第 6 步合并，这里确认整板完全连通。运行 {{wish}} check --work {{work}}。
- L2（客户端，任务 04）：块间网络交给嘉立创EDA 客户端自动布线，离线做不了。现在停下，告诉用户“流水线停在第 7 步 route，等客户端自动布线（任务 04）”。
- L3（你写）：写 {{work}}/routes.json，把块与块之间的网络连起来。

## L3 的输出
- 文件 {{work}}/routes.json，格式见 {{wish}} schema routes
- 端点写“实例.端口”（例如 chg.BAT），工具换算成锚点坐标；也可以写板坐标 [x, y]，接到另一条同网络走线上（T 形）。
- 中间点用板坐标（mil）。块间网络和锚点：{{wish}} expand --work {{work}} 的输出，或 design.json 的 meta.wishboard.anchors。

## 最小示例
{ "version": 1, "tracks": [
  { "net": "VBAT", "layer": 1, "width": 20, "from": "chg.BAT", "to": "prot.BAT", "via": [[1275, 980], [1295, 960]] } ] }

## 规则
- 相邻两点要么水平、要么竖直、要么 45°；不要 90° 拐角。
- 电源线宽用 {{wish}} calc trace-width --current <A> 算；信号 10 mil。
- 块间走线走在块外框之间的缝里，不要穿过块内部。
- 地（GND）不用走线：两面地铜由客户端铺（任务 04）。

## 验收
- 每个网络完全连通；drc-lite 没有间距错误（{{wish}} drc-lite --work {{work}}）。

## 常见错误
- 端点写错实例名或端口名：只能用 blocks.json 里的实例和功能块的端口。
- 走线贴着别的网络的焊盘过去：离开至少 6 mil（线宽一半之外）。
