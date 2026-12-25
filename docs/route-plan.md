# 布线规划文件 `route-plan.json`

`route-plan.json` 是模型（或工程师）给离线布线器 `wish route` 下达的**意图级规划**：告诉工具两层怎么分工、关键网络走哪条走廊、同网络内焊盘按什么顺序串连、哪些区域要避让、哪些网络锁住不动；而具体格点、45° 倒角、间距避让和冲突协商由工具自动完成。

完整 JSON Schema 见 [`schemas/route-plan.schema.json`](../schemas/route-plan.schema.json)，也可以通过 `wish schema route-plan [--json]` 查看。

---

## 1. 设计原则

- **只写意图，不写逐段坐标**：用层角色、通道区域、焊盘连接顺序（`chains`）和少量粗略经过点（`waypoints`，建议每个网络不超过 3 个）表达思路，不替工具画线段。
- **每条规则必填 `reason`**：说明“为什么要这样安排”，便于复盘和人工审核。
- **安全约束永远不可覆盖**：板边间距、铜间距、禁布区（`meta.layout.keepouts`）、晶振/非屏蔽电感下方禁走异网（WL-SIG-006）以及手画走线（`model`/`author`）均高于规划。规划文件**不能**包含 `release` 或 `unlock` 字段；放开手画走线只能在命令行显式传入 `--release`。
- **软约束优先、硬约束显式声明**：
  - 软约束（默认 `strict: false`、`avoid.mode: "soft"`、通道、经过点）转成 A* 寻路代价，实在走不通时自动让步，并在报告 `report.plan.unmet` 中逐条说明“没做到以及原因”；
  - 硬约束（`strict: true`、`avoid.mode: "hard"`、`locks`）严格执行，做不到时该网络记为未布通并给出诊断。

---

## 2. 区域写法（`corridor` / `avoid.region` / `--only`）

支持三种写法，均与预览图（`wish route preview`）的坐标系一致；`corridor` 与 `avoid.region` 也支持写成一个区域数组（按并集处理）：

| 写法 | 示例 | 含义 |
|---|---|---|
| 预览图格子 | `"@C3"`、`"@C3:F4"` | 与预览图一致的 250 mil 网格（列 `A, B, ...` 从左到右，行 `1, 2, ...` 从下到上）；`@C3:F4` 表示从 C3 到 F4 的矩形范围 |
| 板边条带 | `"edge:top/150"` | 紧贴指定板边（`top` / `bottom` / `left` / `right`）向内指定宽度（mil）的条带，不能超过板子对应方向尺寸 |
| 矩形坐标 | `[200, 100, 1200, 350]` | `[x1, y1, x2, y2]`（mil，左下角为原点，`x1 < x2` 且 `y1 < y2`） |

---

## 3. 字段详解

顶层对象必须含 `"version": 1`，可选 `"description"`（整份规划的简要说明），以及以下 5 个可选区块（不能出现 Schema 未定义的键，特别禁止 `release` / `unlock`）：

### 3.1 `layers`：层的分工

键为 `"1"`（顶层）和/或 `"2"`（底层）；四层板还可以写 `"15"`（内层1）、`"16"`（内层2）。各处的 `layer` 同样可以写 15、16：双层板会报 `BAD_LAYER`，内层没开放走线时提醒 `LAYER_NOT_ROUTABLE`，不会用它走线。不写时工具按默认值工作：顶层 `signal / any`，底层 `gnd-priority`，优先走向沿板长轴（板宽 ≥ 板高时 `"h"`，否则 `"v"`）。

| 字段 | 类型 / 取值 | 说明 |
|---|---|---|
| `role` | `"signal"` \| `"gnd-priority"` | `gnd-priority` 表示优先留给连续地平面：从其他层进入该层加一次性切入代价（`cost.gndLayerEntry`），引导工具少而集中地借道，避免把地铜切成碎片 |
| `direction` | `"h"` \| `"v"` \| `"any"` | 优先走向；在非优先方向上走线加罚 `cost.wrongDir`，避免同层横竖交叉围出死铜 |
| `maxRunMil` | 正数（mil，可选） | 单段连续非地走线长度上限；超过后每 mil 追加 `cost.maxRunOver` 罚分 |
| `reason` | 非空字符串（必填） | 分工原因 |

### 3.2 `nets`：网络安排

数组；每条可用 `net` 指定单个网络，或用 `nets` 指定一组网络（同一网络命中多条规则时按顺序合并，硬约束冲突由 `plan-check` 报错）：

| 字段 | 类型 / 取值 | 说明 |
|---|---|---|
| `net` / `nets` | 字符串 / 字符串数组（二选一） | 目标网络名（必须存在于当前设计中） |
| `layer` | `1` \| `2` \| `"any"` | 期望层；`strict: false`（默认）时走另一层加罚 `cost.wrongLayer`，`strict: true` 时禁止走另一层 |
| `strict` | 布尔（默认 `false`） | 是否将 `layer` 视为硬约束 |
| `maxVias` | 非负整数 | 非地换层过孔上限；超过上限时打孔额外加重罚（`cost.maxViasOver`），布完后仍超出则记入 `report.plan.unmet` |
| `corridor` | 区域或区域数组 | 希望走的通道；走线离开通道时每 mil 加罚 `cost.corridorOut` |
| `waypoints` | `[[x, y], ...]` | 按顺序经过的粗略点（mil）；工具就近吸附到最近合法格点依次经过，建议每网不超过 3 个 |
| `order` | 数字 | 布线先后优先级，数字越小越靠前（同权冲突时也优先保序） |
| `reason` | 非空字符串（必填） | 安排原因 |

### 3.3 `chains`：同网络内部连接顺序

用于电源滤波链路、退耦电容先经电容再进芯片引脚、菊花链时钟/数据等对**电流拓扑顺序**有严格要求的非地网络。

| 字段 | 类型 / 取值 | 说明 |
|---|---|---|
| `net` | 非空字符串（必填） | 网络名，**不能是地网络** |
| `pads` | `["位号.焊盘号", ...]`（至少 2 个，必填） | 按物理顺序串连的焊盘列表，如 `["SW1.2", "C1.2", "C2.2", "U1.3"]` |
| `segments` | 数组（可选） | 针对某一段相邻焊盘覆写 `{ from, to, layer, strict, width, waypoints, corridor, maxVias }`；`from`/`to` 必须与 `pads` 中相邻一对一致，`width` 只能 ≥ 该网络声明线宽（不能更窄） |
| `strict` | 布尔（默认 `false`） | 做不到时的行为：`false` 退回工具自由连接并在报告里记为未做到；`true` 保留不布、算该网络未布通 |
| `reason` | 非空字符串（必填） | 按此顺序串连的原因 |

**连接顺序的拓扑生效规则（防旁路保证）**：
1. 布线时按 `pads[0] → pads[1] → … → pads[k]` 逐段从前一个焊盘直连到下一个焊盘，禁止绕过中间焊盘直接把两头接通；如果该网络还有未列在 `chains` 里的其余焊盘，在链布完后再接入。
2. 链布完后的后处理（拉直、少弯拉直）、优化轮和消除过孔，都会实时运行**拓扑验证**（`verifyChainTopology`）：把链中任意一个中间焊盘从铜连接图里移除，链的前后两段**必须断开**（不能存在跨过该中间焊盘的旁路铜线）。
3. 同一网络可写多条链（例如电源干线的两条支路），只要两条链对共享焊盘没有互相矛盾的先后顺序；若存在矛盾，`plan-check` 会直接报错。

### 3.4 `avoid`：避让区

| 字段 | 类型 / 取值 | 说明 |
|---|---|---|
| `region` | 区域或区域数组（必填） | 需要避让的区域 |
| `layer` | `1` \| `2` \| `"any"`（默认 `"any"`） | 生效的层 |
| `net` / `nets` | 字符串 / 字符串数组（可选） | 生效的网络；都不写时对**全部非地网络**生效 |
| `mode` | `"soft"` \| `"hard"`（默认 `"soft"`） | `soft` 进入加罚 `cost.avoidSoft`；`hard` 禁止走线和过孔进入 |
| `reason` | 非空字符串（必填） | 避让原因 |

### 3.5 `locks`：锁定网络

```json
{ "version": 1, "locks": [{ "nets": ["XTAL_IN", "XTAL_OUT"], "reason": "晶振走线已人工确认，后续重布不得改动" }] }
```

被锁定的网络现有的走线与过孔（无论来源是 `tool`、`model` 还是 `author`）在全量布线（含 `--strip-tracks`）、优化轮、消除过孔及 `--only` 局部重布中均保持**逐字节不动**。若被锁定的网络本身在输入中尚未连通，`plan-check` 会提前给出 `LOCKED_NET_UNCONNECTED` 提醒，布线时该网络记为未布通（`ok: false`、退出码 1）并在 `report.plan.unmet` 中注明“锁定的网络本身没有连通”。

---

## 4. 命令与工作流

```bash
# 1. 先检查规划（不布线，检查格式、引用与物理冲突；退出码 0 通过，1 有冲突/错误）
node bin/wish.js route plan-check --design board.json --geometry geom.json --plan route-plan.json

# 2. 按规划全量布线（自动输出报告，含每条规划达成情况与未做到清单）
node bin/wish.js route --design board.json --geometry geom.json --plan route-plan.json \
    --out routed.json --report report.json

# 3. 局部重布（改了一条规划后，只重布指定网络或区域，挤动挡路工具网，其余不动）
node bin/wish.js route --design routed.json --geometry geom.json --plan route-plan.json \
    --only 3V3 --out routed-local.json --report local-report.json
# 也可按区域重布：--only @C3:F4 或 --only edge:top/150

# 4. 带规划叠层的预览图（输出 SVG 与 PNG）
node bin/wish.js route preview --design routed.json --geometry geom.json --plan route-plan.json \
    --out ./preview/
```

**`plan-check` 检查项**：
- Schema 格式校验（未知键、缺少 `reason`、禁止 `release`/`unlock`）；
- 引用校验（网络名、焊盘 `位号.焊盘号`、焊盘归属该网络、无重复焊盘、非地网络、链段相邻性、链段线宽不低于声明线宽、同网多链无先后矛盾、区域坐标在板框内）；
- 物理冲突检查：
  - `STRICT_LAYER_OPPOSITE_PAD`：硬限制只走单层，但网络有贴片焊盘只在另一层；
  - `MAX_VIAS_ZERO_BOTH_SMD`：`maxVias: 0`，但网络在两层均有仅单层贴片焊盘且无通孔焊盘桥接；
  - `WAYPOINT_BLOCKED`：经过点落在禁布区、敏感区或硬避让区内（在所有允许层都不可达）；
  - `CORRIDOR_BLOCKED_BY_AVOID`：通道在所有允许层被硬避让区完全盖住；
  - `HARD_AVOID_COVERS_PAD`：硬避让区覆盖了某非地网络焊盘所在的全部层；
  - `CHAIN_CONFLICT_NET_STRICT_LAYER` / `CHAIN_STRICT_LAYER_OPPOSITE_PAD`：链段与网络或焊盘层冲突。

**预览图规划叠层图例**（`preview --plan`）：
- **青色虚线框**：`nets[].corridor`（标注网络名）；
- **橙色/红色斜线填充框**：`avoid`（橙色 = `soft`，红色 = `hard`）；
- **青色圆圈序号**：`waypoints` 经过点；
- **紫色虚线箭头**：`chains` 焊盘连接顺序（标明链段次序）；
- **金色加粗边框**：`locks` 锁定网络与手画走线保护标示；
- **未做到条目**：在图例/标注中标红并对应报告 `report.plan.unmet`。

---

## 5. 流水线集成与局部重布提醒

在 WishBoard 流水线（[pipeline.md](pipeline.md)）的第 7 步（`route`）中：
- 如果工作目录 `<work>/route-plan.json` 存在，第 7 步会自动读取它：先执行 `plan-check`（有错误时返回 `RTE-P01` 并停止），再传入 `wish route --plan` 执行布线；
- 如果 `<work>/route-plan.json` 不存在，第 7 步按默认参数运行（与旧行为一致）；
- 在看图复查回路（`wish route review --work <w>`，见 [route-review.md](route-review.md)）中采用带规划的版本并运行 `review done` 时，`<work>/route-plan.json` 会自动同步到该规划；
- `state.json` 会跟踪 `route-plan.json` 的存在性与内容哈希：**新增、修改或删除 `route-plan.json`** 都会使第 7 步及后续步骤和 `verified`（已校验）状态失效，强制重新布线与校验；
- 按区域局部重布（`--only @C3:F4` 等）时，如果选中的网络数超过全板的 40%，工具会提示“范围太大，比整板重布还慢，建议缩小范围或整板重布”，并照常执行。

---

## 6. 完整示例（合成示例板）

```json
{
  "version": 1,
  "description": "双层 MCU 最小系统布线规划示例：底层保地平面沿横向走干线，电源按滤波顺序串连，晶振严守顶层",
  "layers": {
    "1": {
      "role": "signal",
      "direction": "any",
      "reason": "顶层承担绝大多数信号连线与局部短互连"
    },
    "2": {
      "role": "gnd-priority",
      "direction": "h",
      "reason": "底层优先保连续地平面，少数跨区长线统一横向平行，避免纵横切割产生死铜"
    }
  },
  "chains": [
    {
      "net": "VIN",
      "pads": ["J1.1", "C1.1", "U1.1"],
      "segments": [
        { "from": "J1.1", "to": "C1.1", "layer": 1 },
        { "from": "C1.1", "to": "U1.1", "layer": 1, "width": 25 }
      ],
      "strict": false,
      "reason": "输入电源从接口经输入滤波电容 C1 再进稳压器 U1，先滤波后稳压"
    },
    {
      "net": "3V3",
      "pads": ["U1.3", "C2.1", "C3.1", "U2.1"],
      "reason": "3.3V 输出经输出储能电容 C2 与 MCU 就近退耦电容 C3 再进芯片供电脚"
    }
  ],
  "nets": [
    {
      "nets": ["XTAL_IN", "XTAL_OUT"],
      "layer": 1,
      "strict": true,
      "maxVias": 0,
      "reason": "晶振网络严守顶层直连负载电容与 MCU，禁止换层打孔"
    },
    {
      "net": "3V3",
      "corridor": "@B2:G3",
      "maxVias": 2,
      "order": 1,
      "reason": "3.3V 干线优先沿中下部横向通道布设并限制换层过孔"
    },
    {
      "nets": ["SPI_CLK", "SPI_MOSI", "SPI_MISO"],
      "layer": 1,
      "corridor": "@C4:F5",
      "reason": "SPI 总线集中走中上部顶层走廊，避免穿插模拟与晶振区"
    }
  ],
  "avoid": [
    {
      "region": "edge:top/60",
      "layer": 1,
      "mode": "soft",
      "reason": "顶部板边留白，减少长走线贴边风险"
    },
    {
      "region": "@F1:G2",
      "layer": 1,
      "nets": ["SPI_CLK", "SPI_MOSI", "SPI_MISO"],
      "mode": "hard",
      "reason": "晶振周边顶层禁走高速 SPI 信号，把空间留给包地过孔"
    }
  ],
  "locks": [
    {
      "net": "BOOT_CFG",
      "reason": "启动配置短线已确认，后续迭代不改"
    }
  ]
}
```
