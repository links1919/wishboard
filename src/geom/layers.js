// 铜层：编号沿用嘉立创（1 顶层、2 底层、15 内层1、16 内层2），全仓库只用这一套编号，不另做换算。
//
// design.board = { width, height, layers: 2 | 4, inner?: { 15: { net, tracks }, 16: { net, tracks } } }
//   net     这一层整层铺的网络（地或电源），null 表示不铺；
//   tracks  这一层是否允许走信号线。自动布线只用允许的层；已有的线、手画的线不受它限制。
// 实际铺铜仍以 meta.layout.pours 为准，inner 只说明每层的用途。

export const INNER_LAYERS = [15, 16];
const NAMES = { 1: '顶层', 2: '底层', 15: '内层1', 16: '内层2' };
export const layerName = (id) => NAMES[id] || `第 ${id} 层`;
/** 复制给 AI 和画布标签用的短名。 */
export const layerTag = (id) => ({ 1: 'L1', 15: 'L2', 16: 'L3', 2: 'L4' })[id] || `L${id}`;

const boardOf = (x) => (x && x.board ? x.board : x) || {};

/** 全部铜层，从上到下。过孔和插件焊盘贯穿这些层。双层板固定返回 [1, 2]。 */
export function copperLayers(design) {
  return Number(boardOf(design).layers) >= 4 ? [1, 15, 16, 2] : [1, 2];
}

/** 内层用途：Map(层 → { net, tracks })，双层板为空。 */
export function innerPlan(design) {
  const board = boardOf(design), out = new Map();
  if (copperLayers(board).length === 2) return out;
  for (const id of INNER_LAYERS) {
    const row = board.inner?.[id] || {};
    out.set(id, { net: row.net || null, tracks: row.tracks === true });
  }
  return out;
}

/** 自动布线可以用的层，从上到下。 */
export function routingLayers(design) {
  const plan = innerPlan(design);
  return copperLayers(design).filter((id) => id === 1 || id === 2 || plan.get(id).tracks);
}

/** 有内层整层铜的网络 → 所在内层。这些网络的贴片焊盘就近打孔接到内层，不必点对点拉线。 */
export function planeNets(design) {
  const out = new Map();
  for (const [id, { net }] of innerPlan(design)) if (net) out.set(net, [...(out.get(net) || []), id]);
  return out;
}

/** 整板铺铜声明：地铺两面外层，内层按用途铺。双层板与原来相同。 */
export function defaultPours(design, ground) {
  const { width: W, height: H } = boardOf(design), outline = [0, 0, W, H];
  const planes = planeNets(design), pours = [];
  if (ground) {
    const layers = copperLayers(design).filter((id) => id === 1 || id === 2 || planes.get(ground)?.includes(id));
    pours.push({ net: ground, layers, outline });
  }
  for (const [net, layers] of planes) if (net !== ground) pours.push({ net, layers, outline });
  return pours;
}

