## 目标
工具把 blocks.json 里的功能块合成为 design.json（器件、网络、原理图，还没有 PCB 布局）、geometry.json 和 bom.json。你不需要写任何文件。

## 怎么做
- 运行 {{wish}} check --work {{work}}：工具合成并自检。L1、L2、L3 都一样。
- 不要手改 design.json、geometry.json、bom.json。要改就改 blocks.json（第 3 步），再重新跑这一步。

## 工具做了什么
- 位号按功能块顺序重新编号（R1、R2……）；工作目录里已有 design.json 时沿用它的 refMap，位号不变。
- 端口网络改成 blocks.json 里写的系统网络名；块内网络加实例前缀（例如 CHG_PROG）。
- 原理图框按功能流向排成行；电源线宽按端口电流算（powerPaths）。
- bom.json 同型号合并；单价没有可靠来源时为 null（待任务 06）。

## 验收
- 第 3 步的检查仍然通过；每个块都有原理图模板、PCB 模板和几何缓存。
- 同样的输入得到完全相同的输出。

## 常见错误
- 用了只做架构检查的测试块（COMP-B01）：换成 {{wish}} blocks list 里的完整功能块。
