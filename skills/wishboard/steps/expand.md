## 目标
工具把功能块模板按平面布局展开成器件坐标、块内走线和过孔，在四角放安装孔，写回 design.json 和 geometry.json。你不需要写文件。

## 怎么做
- 运行 {{wish}} check --work {{work}}。
- L1：布局、块间走线和补充的 meta.layout 都来自 blocks.json 的 board 指定的板模板，展开后整板应完全连通。
- L2：布局来自你写的 floorplan.json；块间网络还没有走线，记为“待布线”（第 7 步由离线布线器 wish route 布线）。
- L3：同 L2；块间走线在第 7 步由你写 routes.json。

## 规则
- 不要手改 design.json：要改布局就改 floorplan.json（L2、L3），再重新跑这一步。expand 每次都从第 4 步的结果重新展开。

## 验收
- 展开前的平面布局检查通过。
- 块内网络全部连通（块内断开说明功能块模板有错，报告给用户）。
