## 目标
汇总所有检查，判断能不能交付。这一步通过后 state.json 记为“已校验”（verified）；还要第 10 步 export 通过、且文件没有再改，才算“完成”（done）。这一步由工具完成，你只运行命令、读报告。

## 怎么做
- 运行 {{wish}} check --work {{work}}
  （大约 1 分钟；工作目录里的 spec.json、design.json、geometry.json、project/、reports/ 会自动用上）
- 不要自己运行官方脚本，也不要换参数重跑。

## 检查什么（五个关卡）
- 流水线：前面每一步都已通过，或按档位跳过。
- 规格达标：从 design.json 的实际器件值反算指标（例如 R_PROG → 充电电流），与 spec 的范围比较。
- 布局质量：wish lint-pcb。没有 PCB 布局或没有 geometry.json 算不通过；must 级的“不通过”和“无法判断”都算不通过
  （按“修改”在 design.json 的 meta.layout 里补声明）；should 级只计入通过率，不卡关。
- 官方检查：validate、erc、netcheck、drc、intent，在 project/ 的临时副本上运行。
  找不到官方 Skill 时记为“跳过”，不算失败。报告里“已识别的误报”一节列出的不算错误，不要去改。
- 客户端检查：汇总第 8 步在客户端里得到的 PCB DRC、原理图 DRC 和铺铜结果（reports/pcb-drc.json、sch-drc.json、pour.json）。
  没有这些结果（没有客户端）时记为“跳过”，不算失败。

## 输出
- {{work}}/reports/verify.md（中文）和 verify.json。最终报告就是它，不要另写“完成报告”。

## 不通过时
- 报告列出最需要先修的 5 项。回到对应步骤改上游文件，再重新 check。
- 不要手改 design.json 让数字“好看”：改 blocks.json、floorplan.json，让工具重新生成。
- 指标不达标时用 {{wish}} calc 反算器件值，不要自己估。
- 不要自己宣布“完成”：以 verify 的总结论为准。verify 之后又改了 spec.json、design.json、geometry.json 或 project/，
  “已校验”会被清掉，status 和 next 会提示重新 verify。
