// 公共测试初始化（审核意见第 3.3 节）：
// 测试默认将 WISH_ROUTE_VARIANTS 设为 1，正式代码本身不检测测试环境；
// 专门测多方案的用例可显式传 variants 参数或覆写 WISH_ROUTE_VARIANTS。
if (process.env.WISH_ROUTE_VARIANTS === undefined || process.env.WISH_ROUTE_VARIANTS === '') {
  process.env.WISH_ROUTE_VARIANTS = '1';
}
