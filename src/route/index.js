// wish route：离线、懂规则的网格布线器。说明见 docs/route.md。
export { routeDesign, islandsOf } from './router.js';
export { diagnose } from './diagnose.js';
export { formatRoute, formatFailure } from './report.js';
export { explainNet, formatExplain, parseSketch, evaluateTracks } from './explain.js';
export { simplifyBends, orthogonalize, straighten, mergeCollinear } from './post.js';
export { daisyChainOrders, routeByDaisyChain } from './optimize.js';
export { DEFAULTS, ROUTER_VERSION, resolveParams } from './params.js';
