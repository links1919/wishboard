## 目标
布线。当前档位：{{level}}。
- L1（工具）：自动布块间网络并补缝合过孔（单方案，不复查）。运行 {{wish}} check --work {{work}}。
- L2（工具）：运行 check，工具多方案并行布线，布通即通过；布不通时照卡片选项改一个。可选看图复查：运行 `{{wish}} route review start --work {{work}}`（默认 3 轮），详见 `docs/route-review.md`。
- L3（模型 + 工具）：`routes.json` 与 `route-plan.json` 均可不写（想先定主干也可写）。运行 check 后工具先多方案布线，再要求你执行看图复查：`{{wish}} route review show --work {{work}}` → 按需 `review try` / `pick`（默认 8 轮）→ `{{wish}} route review done --work {{work}} --reason "<理由>"`（改 0 轮也可，须写理由）→ 再运行 `{{wish}} check --work {{work}}` 通过。
- L2、L3：用户想看着板子提意见时，运行 `{{wish}} ui start --work {{work}}`，详见 `docs/ui.md`。

{{route_options}}

## 布不通时（RTE-R01）
- 错误写明卡点与 A、B、C… 选项。只选一个照做后重跑 check；改 `floorplan.json` 会自动回到第 5 步。
- 标“先问用户”的先问再改；禁布区不能改；“把错误原文发给用户”则原样转述等用户决定。
- 提醒 RTE-W01（绕远 > 3 倍）不算失败，可继续。

## 看图复查与走线保护（详见 `docs/route-review.md`）
- 不要在流水线目录里直接用 `wish route edit` 或手改 `design.json`；统一走 `wish route review --work {{work}}`。
- `review done` 会把采用版本写回 `routes.json` 并记下输入哈希：输入未变时再次 check 直接复核不重布（`design.json` 逐字节不变）；改了 `floorplan.json` 重布时，模型画的线仍合法的保留、不合法的去掉并说明。
- 功能块内部走线来自模板，不开放修改。

## L3 事前手写 routes.json（可选）
- 格式见 `{{wish}} schema routes`；端点用“实例.端口”（如 `chg.BAT`）或板坐标 `[x, y]`，拐角 45°（无 90°）。
- 电源线宽用 `{{wish}} calc trace-width --current <A>` 算，信号 10 mil；GND 不走线（靠两面铺铜与扇出过孔）。
- 块间走线走在块外框之间的缝里，不要穿过块内部；工具写的条目带 `"auto": true`，手写不要加。

## 验收
- 全部网络连通、drc-lite 为 0、工具自动清理块内未用锚点死头；L3 须完成 `review show` 与 `review done`。报告在 `{{work}}/reports/route.json`。
