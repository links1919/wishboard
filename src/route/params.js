// wish route 的可调参数。默认值写进 docs/route.md 第 4 节；改动请同步文档。
// 代价单位是“折合多少 mil 顶层直线走线”：一格直走的代价 = 格长 ×（1 + 各项罚分），斜走一格按 √2 倍格长。
// 罚分是“加罚”，不是禁止：真正的禁止只有间距、板边、禁布区（用户明确要求的晶振、非屏蔽电感下方禁铺不能放宽）。

export const ROUTER_VERSION = '1.0.0';

export const DEFAULTS = Object.freeze({
  grid: 5, // 网格，mil
  maxRipup: 20, // 拆线重布最多几轮
  maxOptRounds: 3, // 布完后的优化轮上限（无改进则提前停止）
  maxExpansions: 4_000_000, // 一次 A* 最多展开多少个状态（防止卡死）
  via: Object.freeze({ diameter: 24, drill: 12 }), // 与 wish expand、功能块模板一致
  sameNetViaToPad: 6, // 过孔边缘到同网络焊盘边缘（WL-RTE-007，WishBoard 默认值）
  neckLength: 50, // 进入小焊盘时允许收窄的最大长度（WL-RTE-002；不超过焊盘长边）
  fanoutRadius: 100, // GND 焊盘中心到扇出过孔中心的最大距离（WL-RTE-007）
  detourRatio: 1.3, // 布完后报告“走线长度 / 曼哈顿距离”超过它的连接（WL-RTE-004；判定由 lint 做）
  detourWarn: 3, // 比值超过它的连接，流水线 check 单独列为提醒（不算失败；绕远不设硬上限）
  edgeNear: 40, // WL-RTE-003：铜边到板边的目标距离
  edgeParallel: 80, // WL-RTE-003：平行于板边的走线铜边到板边的目标距离
  connectorZone: 40, // WL-MECH-004：连接器不接网络的焊盘铜边外多少 mil 内加罚
  diagMax: 50, // WL-RTE-014（作者经验 E9）：45° 斜线段长度上限，mil（WishBoard 默认值，待校准；设计声明 meta.layout.diagMax 时以设计为准）
  rasterSlack: 0, // 只给测试用：栅格化时把障碍的膨胀半径减小多少 mil（故意让网格“放水”，证明输出前的 querySegment 复核有效）
  cost: Object.freeze({
    via: 300, // 一个过孔折合多少 mil 走线（由 B1～B3 与 T1 校准选定，避免短跳线式换层）
    viaHighCurrent: 1200, // 持续电流 ≥ 500 mA 的网络（按 4× 同比例调整，WL-RTE-008 要求换层用 2 个过孔，尽量不换层）
    turn: 20, // 每转 45° 加罚，少拐弯、少台阶、少锯齿（由 B1～B3、L1、T1 校准选定）
    tee: 120, // 信号网络在走线中段分叉（形成 T 形接头）加罚：优先焊盘到焊盘连接，同时不因躲 T 形接头而宁可打一对换层过孔（由基准校准选定）
    teePower: 80, // 电源网络在走线中段分叉加罚（比信号网络轻；地网络不布线不受影响）
    diagonal: 1.35, // 斜走的长度按几倍算（八方向距离是 1）：配合后处理正交化（post.js），由基准 B1～B3 实测选定（docs/route-bench.md）
    bottom: 3, // WL-RTE-005：底层每 mil 加罚（底层走线代价是顶层的 4 倍）
    edgeNear: 2, // WL-RTE-003：铜边离板边 < 40 mil
    edgeParallel: 4, // WL-RTE-003：平行于板边、铜边离板边 < 80 mil（再加在 edgeNear 之上）
    connectorFix: 10, // WL-MECH-004：连接器不接网络的焊盘铜边外 40 mil 内（重罚，不是禁止）
    connectorBody: 10, // WL-MECH-004：连接器本体（焊盘包络）下方，不接这个连接器的网络
    otherBlock: 6, // 穿过别的功能块外框（docs/layout.md 第 4 节：块间走线不穿过别的块）
    ownBlock: 0.5, // 在本网络所在块的外框里走（让块间走线尽量从锚点出块）
    sensitiveWeight: 3, // WL-SIG-001：敏感网络的罚分除以它（相当于长度权重更高）
    neck: 2, // 收窄段每 mil 加罚（能不收窄就不收窄）
    softCross: 400, // 拆线重布的“允许穿过”搜索：每穿过一格工具走线加罚
    diagCross: 2000 // 失败诊断搜索：每穿过一格固定障碍加罚
  })
});

/** 合并用户参数（只认识的键）。 */
export function resolveParams(o = {}) {
  const p = { ...DEFAULTS, cost: { ...DEFAULTS.cost }, via: { ...DEFAULTS.via } };
  for (const [k, v] of Object.entries(o || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'cost' && typeof v === 'object') {
      const { tee, ...rest } = v;
      Object.assign(p.cost, rest);
      if (tee !== undefined && tee !== null) {
        if (typeof tee === 'object') {
          if (Number.isFinite(Number(tee.signal))) p.cost.tee = Number(tee.signal);
          if (Number.isFinite(Number(tee.power))) p.cost.teePower = Number(tee.power);
        } else if (Number.isFinite(Number(tee))) {
          p.cost.tee = Number(tee);
        }
      }
    }
    else if (k === 'via' && typeof v === 'object') Object.assign(p.via, v);
    else p[k] = v;
  }
  return p;
}
