## 目标
布线。当前档位：{{level}}。
- L1（工具）：保留板模板 routes.json 中的手工走线（如有），其余块间网络由 wish route 自动布线并补缝合过孔。运行 {{wish}} check --work {{work}}。
- L2（工具）：运行 check，工具会自动布线；不通过时照卡片里的选项选一个。
- L3（你写 + 工具补齐）：写 {{work}}/routes.json，只写你要亲自定的走线（例如电源主干）；运行 check，
  工具保留你写的走线，用 wish route 补齐其余网络。

{{route_options}}

## L2：布不通时
- check 的错误 RTE-R01 写明：哪个网络、卡在哪里、通道需要多宽实际多宽，以及 A、B、C… 几个选项。
- 只选一个选项，照它写的文件、字段和数值改，然后运行 check：
  - 改 floorplan.json 的选项：流水线自动回到第 5 步，重新检查平面布局、展开、布线；
  - 选项写了“先问用户”的（例如板子超过尺寸上限）：先问，用户同意了再改；
  - 禁布区（机械、用户约束）不能改，也不要提议改；被禁布区隔开时照最后一项把原文发给用户；
  - “把错误原文发给用户”：原样转述错误和选项，等用户决定。不要自己编别的改法。
- 不要手改 design.json、routes.json（L2 的 routes.json 由工具生成，每次重写）。
- 提醒 RTE-W01（某段走线超过曼哈顿距离 3 倍）不算失败，可以继续；想缩短就照它的建议改 floorplan.json。

## L3 的输出
- 文件 {{work}}/routes.json，格式见 {{wish}} schema routes；一条都不写也可以：{ "version": 1, "tracks": [] }
- 端点写“实例.端口”（例如 chg.BAT），工具换算成锚点坐标；也可以写板坐标 [x, y]，接到另一条同网络走线上（T 形）。
- 中间点用板坐标（mil）。块间网络和锚点：design.json 的 meta.wishboard.anchors 和 meta.wishboard.unrouted。
- 带 "auto": true 的条目是工具写的，重新检查时会被替换；你写的条目不要加这个字段。

## 最小示例（L3）
{ "version": 1, "tracks": [
  { "net": "VBAT", "layer": 1, "width": 20, "from": "chg.BAT", "to": "prot.BAT", "via": [[1275, 980], [1295, 960]] } ] }

## 规则（L3 手写的走线）
- 相邻两点要么水平、要么竖直、要么 45°；不要 90° 拐角。
- 电源线宽用 {{wish}} calc trace-width --current <A> 算；信号 10 mil。
- 块间走线走在块外框之间的缝里，不要穿过块内部。
- 地（GND）不用走线：两面地铜由第 8 步 build 在客户端铺，工具会给 GND 焊盘打扇出过孔。

## 验收
- 每个网络完全连通；drc-lite 没有间距错误；工具走线已逐段复核。报告在 {{work}}/reports/route.json。
- 布线后工具会自动清理功能块模板里没被布线用到的死头（悬空的锚点引线，WL-RTE-018）：剪掉的位置记在 design.json 的 meta.wishboard.routing.trimmed 和报告里，不用手动处理，也不要手改块模板；自己写的 L3 走线要保证每个端点都接到焊盘、过孔或同网络另一条走线上。
