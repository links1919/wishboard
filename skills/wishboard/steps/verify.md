## 目标
汇总所有检查，判断能不能交付。只有这一步通过，state.json 才进入 done。这一步由工具完成，你只运行命令、读报告。

## 怎么做
- 运行 {{wish}} verify --work {{work}}
  （工作目录里的 spec.json、design.json、geometry.json、project/ 会自动用上）
- 或者运行 {{wish}} check --work {{work}}，效果相同。

## 检查什么（四个关卡）
- 流水线：前面每一步都已通过，或按档位跳过。
- 规格达标：从 design.json 的实际器件值反算指标（例如 R_PROG → 充电电流），与 spec 的范围比较。
- 布局质量：wish lint-pcb，must 级别不能有不通过；没有 PCB 布局也算不通过。
- 官方检查：validate、erc、netcheck、drc、intent，在工程的临时副本上运行。
  找不到官方 Skill 时记为“跳过”，不算失败。

## 输出
- {{work}}/reports/verify.md（中文）和 verify.json。最终报告就是它，不要另写“完成报告”。

## 不通过时
- 报告列出最需要先修的 5 项。回到对应步骤改上游文件，再重新 verify。
- 不要手改 design.json 让数字“好看”：改 blocks.json、floorplan.json，让工具重新生成。
- 指标不达标时用 {{wish}} calc 反算器件值，不要自己估。
- 不要自己宣布“完成”：以 verify 的总结论为准。
