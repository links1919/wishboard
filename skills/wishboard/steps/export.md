## 目标
用客户端导出生产文件（Gerber 和钻孔、BOM、坐标文件）到 {{work}}/outputs/，并自动核对。
通过后流水线“完成”（done）。这一步由工具完成，你只运行命令、读结果。

## 怎么做
- 运行 {{wish}} check --work {{work}}（大约 1 分钟；中间不要打断）
- 如果输出“需要嘉立创EDA专业版 ≥ 4.1.126……可以停在这里。”：现在停下，把这句话原样告诉用户。
- 不要自己运行 eda.js，也不要在客户端里点导出。

## 输出
- outputs/Gerber_<板名>.zip（各层 Gerber 和钻孔文件）
- outputs/BOM_<板名>.xlsx、.csv；outputs/PickAndPlace_<板名>.xlsx、.csv（坐标文件，单位 mm）
- reports/export.json：下面四项核对的结果

## 自动核对（全部通过才算通过）
1. 外框：Gerber 板框的尺寸与 design.json 的板子一致；
2. 钻孔：钻孔数 = 过孔数 + 通孔焊盘数（通孔焊盘来自第 8 步的回读 reports/holes.json）；
3. BOM：每一行的数量和位号与 design.json 的器件一致；
4. 坐标文件：包含所有贴片器件。

## 什么时候算“完成”
- 核对全部通过，并且 spec.json、design.json、geometry.json、project/ 与第 9 步校验时完全一致（哈希没变），
  state.json 才记 done = true。{{wish}} status --work {{work}} 的“完成”一行会显示“是”。
- 校验之后改过这些文件：“已校验”会被清掉，先回第 9 步重新 verify，再回来 export。

## 不通过时
- 按 check 的“修改”处理。核对不通过多半是工程和 design.json 不一致：从第 8 步重新做。
- 不要手改 outputs/ 里的文件，不要自己写“完成报告”：以 state.json 的 done 为准。
