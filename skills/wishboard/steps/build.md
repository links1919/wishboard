## 目标
用嘉立创EDA专业版客户端把 design.json 构建成 .eprj3 工程（原理图 + PCB），并在客户端里画泪滴、铺铜、做 DRC、截图。
这一步全部由工具完成，你只运行命令、读结果。

## 怎么做
- 运行 {{wish}} check --work {{work}}
  （大约 10 分钟，实测 9～10 分钟：预检、导出几何、构建、泪滴、铺铜、两种 DRC、截图、回读。
   你的命令工具有超时设置的，设到 20 分钟以上；中间不要打断，也不要重复运行）
- 如果输出“需要嘉立创EDA专业版 ≥ 4.1.126。离线部分（第 1～7、9 步）已经完成，可以停在这里。”：
  现在停下，把这句话原样告诉用户。这不是错误。
- 不要自己运行 build.js、eda.js、open.js、init.js；不要打开或关闭客户端窗口。

## 工具按顺序做的事
1. build.js --plan 离线预检；不通过就不构建。
2. build.js --geometry 导出构建后的几何，与第 4 步的 geometry.json 逐个焊盘比较（差 > 0.1 mil 就列出，并指明功能块）。
3. build.js 构建 → {{work}}/project/，构建报告 reports/build.json。
4. 按 meta.layout.teardrops 画泪滴（同网络的小块铜皮），再按 meta.layout.pours 铺铜、删除孤岛。
5. 客户端 PCB DRC → reports/pcb-drc.json；原理图 DRC → reports/sch-drc.json。
6. 截图 → reports/img/pcb.png、sch-*.png，局部放大 zoom-*.png（泪滴、J1、J2、SW1、安装孔）；回读工程 → reports/readback.json、holes.json。
每条命令的完整输出都在 {{work}}/logs/（按编号排，目录是 logs/index.md），check 的提示里写了日志编号。

## 通过条件
- 构建成功；几何缓存与构建结果没有 > 0.1 mil 的差异；
- 客户端 PCB DRC 0 条违规；
- 铺铜网络（GND）全部连通（删掉的孤岛数写在报告里）。

## 不通过时
- check 的每条错误都有“位置 / 问题 / 修改”，“修改”指明要改的功能块或文件。照着回到对应步骤，改上游文件。
- 不要手改 design.json 或 project/ 里的文件，也不要在客户端里手动修。
- design.json 改过以后，第 8 步和之后的结果都作废。再运行 check 时，工具会用 --force 重新构建，泪滴、铺铜、截图也一起重做。
- “运行失败”“超时”这类客户端错误连续出现两次：停下，把 check 的原文和日志编号发给用户。
