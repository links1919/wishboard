// wish route 的可调参数。默认值写进 docs/route.md 第 4 节；改动请同步文档。
// 代价单位是“折合多少 mil 顶层直线走线”：一格直走的代价 = 格长 ×（1 + 各项罚分），斜走一格按 √2 倍格长。
// 罚分是“加罚”，不是禁止：真正的禁止只有间距、板边、禁布区（用户明确要求的晶振、非屏蔽电感下方禁铺不能放宽）。

export const ROUTER_VERSION = '2.0.0';

/** 多方案布线的有序参数清单（第 1 个固定为默认参数；由 B1～B3、T1、S1、B5 实验筛选确定，仅保留至少在一块板上胜出或与胜者“需要判断”的通用方案，任务 04e 第 3 节与审核意见第 1 节）。 */
export const ROUTE_VARIANTS = Object.freeze([
  Object.freeze({
    id: 'default',
    name: '默认参数',
    rationale: '默认平衡参数（--variants 1 保持原行为与哈希；在 B1、B2 与高密度双层板上胜出）',
    params: Object.freeze({})
  }),
  Object.freeze({
    id: 'clean-bend',
    name: '严控弯与斜线',
    rationale: '提高拐弯与斜线代价，优先减少弯数与长斜线（在 B3、S1 胜出）',
    params: Object.freeze({ cost: Object.freeze({ turn: 35, diagonal: 1.48 }) })
  }),
  Object.freeze({
    id: 'avoid-tee',
    name: '少 T 接头串珠',
    rationale: '加大中段分叉（T 接头）与拐弯罚分并加快协商，引导焊盘到焊盘串珠连接（在 T1 胜出，在密板上与胜者互为“需要判断”）',
    params: Object.freeze({ presentGrowth: 2.0, historyInc: 1.4, cost: Object.freeze({ tee: 220, teePower: 140, turn: 28 }) })
  }),
  Object.freeze({
    id: 'fast-neg',
    name: '快收敛协商',
    rationale: '加快 PathFinder 拥挤罚分增长，探索更少超限斜线与顶层死铜的替代通道（在密板上与胜者互为“需要判断”）',
    params: Object.freeze({ presentGrowth: 2.0, historyInc: 1.4 })
  }),
  Object.freeze({
    id: 'strict-gnd',
    name: '强保底层地平面',
    rationale: '提高进底层一次性入口代价与逆向罚分，保护底层地平面完整并压低非地过孔（在密板上与胜者互为“需要判断”）',
    params: Object.freeze({ presentGrowth: 2.0, historyInc: 1.4, cost: Object.freeze({ gndLayerEntry: 900, wrongDir: 2.5 }) })
  }),
  Object.freeze({
    id: 'neg-present',
    name: '强即时拥挤避让',
    rationale: '加快当前拥挤系数增长步长，促使拥挤走廊内多网尽早分流以减少总弯数（在密板上与胜者互为“需要判断”）',
    params: Object.freeze({ presentGrowth: 2.3, historyInc: 1.2 })
  })
]);

export const DEFAULT_MULTI_VARIANTS = ROUTE_VARIANTS.length;

/** 解析流水线 L2/L3 与考试方式 C复查的默认多方案数：显式环境变量 WISH_ROUTE_VARIANTS 优先，否则使用全部清单方案。 */
export function resolveDefaultMultiVariants() {
  const envVal = process.env.WISH_ROUTE_VARIANTS;
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isInteger(n) && n >= 1 && n <= ROUTE_VARIANTS.length) return n;
  }
  return DEFAULT_MULTI_VARIANTS;
}

export const DEFAULTS = Object.freeze({
  grid: 5, // 网格，mil
  maxNegotiate: 20, // PathFinder 协商式布线最大轮数（0 = 退回顺序拆线重布）
  presentInit: 1.0, // 协商第 2 轮的当前拥挤因子 p_fac 初值（第 1 轮为 0）
  presentGrowth: 1.6, // 每轮 p_fac 乘数
  presentMax: 6.0, // p_fac 上限（(1+6)*(1+6)=49x 压倒换层过孔代价，同时保持 A* 高速）
  historyInc: 1.0, // 每轮冲突格子累加的历史代价步长
  historyMax: 6.0, // 单格历史代价上限
  negHWeight: 1.4, // PathFinder 协商轮 A* 启发权重（经典加速，降低大板/受阻网展开量 10～30 倍；收敛后由优化轮与后处理精细化）
  negLimit: 1_000_000, // 协商第 2 轮起的单网展开上限（第 1 轮用完整 maxExpansions）
  maxRipup: 20, // 拆线重布最多几轮（协商未收敛时的兜底）
  maxOptRounds: 3, // 布完后的优化轮上限（无改进则提前停止）
  maxViaElimPasses: 3, // 布完后消除过孔最大轮数
  maxExpansions: 4_000_000, // 一次 A* 最多展开多少个状态（防止卡死）
  via: Object.freeze({ diameter: 24, drill: 12 }), // 与 wish expand、功能块模板一致
  sameNetViaToPad: 6, // 过孔边缘到同网络焊盘边缘（WL-RTE-007，WishBoard 默认值）
  viaDensityRadius: 100, // 局部过孔密度统计半径（mil）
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
    via: 350, // 一个过孔折合多少 mil 走线（每次换层单独计价，短段比长段贵；由基准校准）
    viaHighCurrent: 1400, // 持续电流 ≥ 500 mA 的网络（按 4× 同比例调整，WL-RTE-008 要求换层用 2 个过孔）
    gndLayerEntry: 600, // 进入 gnd-priority 层（默认底层）的一次性固定入口代价（按次不按长：避免直插信号随意掉底层，同时长干线进底层成本远低于旧版 per-mil 罚分）
    viaDensity: 120, // 局部过孔密度高时每单位加罚（抑制过孔扎堆打碎地平面）
    turn: 20, // 每转 45° 加罚，少拐弯、少台阶、少锯齿（由 B1～B3、L1、T1 校准选定）
    tee: 120, // 信号网络在走线中段分叉（形成 T 形接头）加罚：优先焊盘到焊盘连接，同时不因躲 T 形接头而宁可打一对换层过孔（由基准校准选定）
    teePower: 80, // 电源网络在走线中段分叉加罚（比信号网络轻；地网络不布线不受影响）
    diagonal: 1.4, // 斜走长度倍率（由 1.35 微调至 1.40，满足 √2×1.40 ≈ 1.98 < 2 保持八方向最短路性质，同时在协商轮压低无谓斜线）
    bottom: 0, // 不再单独按底层总长度加罚（04d2 第 1.2 / 3.3 节：改由换层固定代价 + gndLayerEntry 保护地平面，避免短跳线）
    wrongLayer: 2.5, // 规划软层偏好：走在非偏好层上的每 mil 加罚
    wrongDir: 1.5, // 层优先走向（h/v）逆向每 mil 加罚（默认底层沿板子长边方向走，防止横竖交叉把底层地平面切成孤岛）
    corridorOut: 2.5, // 规划通道（corridor）：走在通道外的每 mil 加罚（通道内 0，保持启发函数可采纳）
    avoidSoft: 12, // 规划软避让区（avoid soft）：进入的每 mil 加罚
    maxRunOver: 20, // 规划 maxRunMil：连续段超出上限后的每 mil 加罚
    maxViasOver: 2500, // 规划 maxVias：超出过孔上限时每个额外过孔的重罚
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

/** 四层板多出来的两项代价，双层板的参数里没有它们。 */
export const FOUR_LAYER_COST = Object.freeze({
  inner: 0.3, // 走内层每 mil 加罚：信号优先走外层；内层铺着整层铜时另付 gndLayerEntry，避免把它切碎
  plane: 120 // 接到内层整层铜的一个孔折合多少 mil 走线：比它近的同网络焊盘（去耦电容和芯片脚）先短线直连、共用一个孔
});

/** 四层板的自动过孔和缝合孔都要满足底稿的孔径与环宽下限。 */
export function viaSize(via, rules) {
  const drill = Math.max(via.drill, rules.minDrill);
  return { drill, diameter: Math.max(via.diameter, drill + 2 * rules.minRing) };
}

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
