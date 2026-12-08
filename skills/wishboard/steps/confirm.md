## 目标
把 spec.json 里的问题一次性问用户，记下回答。

## 输入
- {{work}}/spec.json 的 questions

{{questions}}

## 输出
- 只改 spec.json 的 answers，写成 { "Q1": 回答, "Q2": 回答 }。
- 回答是数字就写数字（写 500，不要写 "500mAh"）。
- 有 field 的问题，工具会把回答填进对应字段，你不用填。

## 怎么问
- 把上面所有问题合成一条消息，一次问完。不要一条一条地问。
- 每条都带上默认值，告诉用户“不回答就用默认值”。
- “需要用户决定”的矛盾问题，必须由用户选，不能用默认值。

## 没人可问时（评测、无人值守）
- 运行 {{wish}} check --work {{work}} --assume-defaults
- 工具使用默认值，并把每个默认值记进 assumptions。

## 验收
- 每个问题都有回答，或者用了 --assume-defaults。
- 填入回答后，spec.json 仍然通过第 1 步的全部检查。

## 常见错误
- 把回答写进 questions，而不是 answers。
- 替用户回答，或者只问了一部分。

## 需要数值时
用 {{wish}} calc，不要自己算。
