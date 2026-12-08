## 目标
工具根据 blocks.json 生成 design.json（还没有布局）和 bom.json。你不需要写任何文件。

## 状态
尚未实现（任务 03b）。现在停下，告诉用户“流水线停在第 4 步 compose（尚未实现）”。

## 实现后的用法（预告）
- 运行 {{wish}} check --work {{work}}：工具生成文件并自检。
- 不要手改 design.json 和 bom.json。要改就改 blocks.json，再重新跑这一步。

## 验收（由任务 03b 定义）
- design.json 能被官方 eprj3 Skill 读入，器件和网络与 blocks.json 一致。
- bom.json 每行有立创编号、单价和价格日期，并与 spec 的成本目标比较。
