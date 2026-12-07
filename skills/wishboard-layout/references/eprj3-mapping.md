# 规则在官方 eprj3 流程中的落地（eprj3-mapping）

本 Skill 不引入新的文件格式。每条规则都通过下面三种方式之一落地：

1. **design.json 的声明式字段**：构建时写入工程，重建可以复现，是首选。
2. **构建后的客户端脚本**：铺铜、丝印、禁布区、板框修改。它们不在 design.json 里，`build.js --force` 重建后全部丢失。
3. **布局意图 `meta.layout`（建议，尚未确定）**：记录 design.json 原生字段表达不了的意图，例如连接器朝向、电源路径的电流、丝印计划，供评审和以后的 `wish lint-pcb` 使用。

以下内容依据官方 eprj3 Skill v2.2.11 的文档（SKILL.md、docs/ai-layout.md、docs/checks.md、docs/cli.md、docs/build.md）和脚本参数说明整理；
标注“未验证”的做法还没有在本项目中实际跑通。

## 1. design.json 字段速查

| 字段 | 含义 | 本 Skill 用它做什么 |
|---|---|---|
| `board` | `{width, height, layers}`，从 (0,0) 开始的矩形，单位 mil | 板框尺寸（WL-OUT-002）；板边距离的计算基准 |
| `parts[]` | `id`、`ic`、`lcsc`、`value`、`pins`（引脚 → 网络）、`polarity`、`role` | 识别连接器、电容、保护器件、极性方向；安装孔也作为器件放在这里 |
| `blocks[]` | `{title, parts, desc}` | 功能分区（WL-PART-001～003）；数组顺序默认代表流向 |
| `powers` | 网络 → `up` / `down` | 识别电源网络（WL-PWR-002）；第一个 `down` 网络是官方 D006 检查铺铜的对象 |
| `nets`、`netClasses` | 每个网络的 `width` 或 `class`；类的 `width` | 成为官方 D002 的按网络线宽下限（WL-PWR-002） |
| `expect` | `decoupling`、`pairs`、`valueRange`、`divider` | 差分对配对（WL-SIG-003）；官方 I002～I006 检查 |
| `pcb.place` | 位号 → `[x, y, angle]`，单位 mil，角度逆时针，只能放顶层 | 所有摆放规则 |
| `pcb.tracks` | `{net, layer, width, points}`，layer 1 为顶层、2 为底层，只能是折线 | 线宽、离板边、绕行、底层用法等布线规则 |
| `pcb.vias` | `{net, at, diameter, drill}` | 地过孔、换层过孔、导热过孔 |
| `pcb.mode` | `routed`（默认）或 `placed-only` | `placed-only` 时只检查摆放类规则 |
| `pcb.rules` | 只接受 `clearance`（10）、`trackWidth`（8）、`edgeClearance`（12）、`minDrill`（12）、`minRing`（4）、`minAngle`（45），括号内为默认值 | 制造下限；本 Skill 的阈值都在它之上 |
| `meta` | 构建不读取的自由字段 | 建议在其中放 `meta.layout`（见第 4 节） |

## 2. 规则类别 → 实现方式

| 规则 | design.json 字段 | 客户端步骤 | 引用的官方检查 |
|---|---|---|---|
| 连接器与开关（WL-MECH-001、005、006） | `pcb.place` 的坐标和角度；朝向写进 `meta.layout.connectors` | 无 | D014（本体出框） |
| 固定脚周围（WL-MECH-004） | `pcb.tracks` 避开固定脚 | 可选：`add-region.js` 画 TRACK 禁布区 | 无 |
| 安装孔（WL-MECH-002、003） | `parts[]` 中加器件 H1…，内联封装或库器件（未验证）；`pcb.place` 放到四角 | 可选：`add-region.js` 画 COMPONENT、TRACK、VIA 禁布区 | D007（无网络焊盘）、D009、D010 |
| 板框（WL-OUT-001、002、003） | `board` 尺寸；器件到板边的距离由 `pcb.place` 决定 | 圆角需要在客户端修改板框（未验证） | D003、D005、D014 |
| 分区（WL-PART-*） | `blocks[]`、`pcb.place`；流向写进 `meta.layout.flow` | 无 | 无 |
| 去耦与电源（WL-PWR-001、003、004、005） | `pcb.place`、`pcb.tracks`；主干写进 `meta.layout.powerPaths` | 无 | W002、I002（只查有没有电容） |
| 线宽声明（WL-PWR-002、WL-RTE-001、002） | 顶层 `nets`、`netClasses`；`pcb.tracks[].width` | 无 | D002 |
| 热（WL-THM-*） | `pcb.vias` 放在外露焊盘内；`pcb.place` 控制间距 | 铺铜后检查散热铜面积 | 无 |
| 信号（WL-SIG-*） | `pcb.place`、`pcb.tracks`；差分对用 `expect.pairs` | 差分走线也可以在客户端完成 | I003、I006 |
| 走线与过孔（WL-RTE-003～005、007～009） | `pcb.tracks`、`pcb.vias`、`pcb.rules.edgeClearance` | 无 | D001、D003、D008～D010、D012 |
| 铺铜（WL-RTE-006） | 无 | `eda.js pour` | D004、D006 |
| 器件间距与朝向（WL-DFM-*） | `pcb.place` | 无 | D013（只查重叠） |
| 丝印（WL-SILK-*） | 无（建议把计划写进 `meta.layout.silk`） | `add-pcb-text.js`；位号位置用客户端脚本调整 | D011（丝印压焊盘） |

## 3. 客户端脚本要点

| 用途 | 命令 | 要点 |
|---|---|---|
| 读器件几何 | `node scripts/build.js --design design.json --dir <project> --geometry` | 不生成工程；填了 `pcb.place` 后输出焊盘绝对坐标 `boardAt` |
| 铺铜 | `node scripts/eda.js pour --dir <project> --net GND --outline x1,y1,x2,y2 --layers 1,2` | `--outline` 单位 mil；会重建填充；基线 RUN.md §5.4 第 2 条怀疑区域锚点有误，未单独验证 |
| 截图 | `node scripts/eda.js screenshot --dir <project> --out <dir> --doc pcb` | 自检两轮都要用新截图 |
| 自动布线 | `node scripts/eda.js route --dir <project>` | 结果不在 design.json 里，重建会丢；本 Skill 推荐在 `pcb.tracks` 中显式布线 |
| 客户端脚本 | `node scripts/eda.js run --dir <project> --file <script.js> --pcb --save` | 用于位号整理等批量修改 |
| 加文字 | `node scripts/add-pcb-text.js --dir <project> --pcb PCB1 --value "..." --x <x> --y <y> --layer 3` | `--layer` 默认 1 是顶层铜，丝印要写 3（顶层）或 4（底层，默认镜像）；`--size` 是字号，默认 60 |
| 禁布区 | `node scripts/add-region.js rect\|poly --dir <project> --pcb PCB1 --prohibit "COMPONENT,TRACK,VIA" ...` | 可选类型：COMPONENT、VIA、TRACK、FILL、COPPER、PLANE |
| 图形 | `node scripts/add-pcb-shape.js rect\|poly\|circle\|arc --dir <project> --pcb PCB1 ... [--layer N]` | 能画圆弧；能否用来做板框圆角未验证 |
| 官方检查 | `node scripts/drc.js --dir <project>`；`node scripts/netcheck.js --dir <project> --design design.json` | netcheck 不带 `--design` 会误报（RUN.md §5.4 第 8 条）；最终以客户端 DRC 为准 |

**重建会丢失的内容**：铺铜、丝印文字、位号位置、板框修改、禁布区、客户端布线。
应对方法：把参数写进 `meta.layout` 或保存成脚本，并在运行记录中写明“重建后需要重做的步骤”。

## 4. `meta.layout` 建议格式（尚未实现，位置待确认）

官方构建不读取 `meta`，所以放在这里不影响构建（基线的 `meta` 中已经有 `current_mA` 等自定义字段）。
也可以改成单独的 `layout-intent.json`，这一点需要项目负责人决定。下面是用基线 555 板写的示例，数值来自基线 RUN.md §2.3：

```json
"meta": {
  "layout": {
    "version": 1,
    "mounting": { "screw": "M2.5", "count": 4 },
    "connectors": [
      { "ref": "J1",  "role": "user-facing", "edge": "left",   "facing": "-X" },
      { "ref": "SW1", "role": "user-facing", "edge": "bottom", "facing": "-Y" },
      { "ref": "J2",  "role": null,          "edge": null,     "facing": null, "note": "角色与插口方向待确认" }
    ],
    "flow": ["USB-C INPUT", "LI-ION CHARGER TP4056", "BATTERY + PROTECTION",
             "POWER SWITCH", "555 ASTABLE (CMOS)", "BREATHING LED DRIVER"],
    "powerPaths": [
      { "net": "VBUS",  "from": "J1.A9", "to": ["U1.4"],         "current_mA": 310 },
      { "net": "VBAT",  "from": "U1.5",  "to": ["J2.1"],         "current_mA": 310 },
      { "net": "BAT_N", "from": "J2.2",  "to": ["Q1.6", "Q1.7"], "current_mA": 310 },
      { "net": "GND",   "from": "Q1.2",  "to": ["U1.9"],         "current_mA": 310 },
      { "net": "VBAT",  "from": "J2.1",  "to": ["SW1.3"],        "current_mA": 15 }
    ],
    "sensitiveNets": ["TMR_CAP", "TMR_DIS"],
    "classes": { "hot": ["U1"], "sensitive": [], "noisy": [] },
    "silk": [
      { "text": "+",   "near": "J2.1", "layer": 3 },
      { "text": "-",   "near": "J2.2", "layer": 3 },
      { "text": "ON",  "near": "SW1",  "layer": 3, "note": "接通端按规格书确认" },
      { "text": "WishBoard-555 V1.0 2026-12", "layer": 3 }
    ]
  }
}
```

字段说明：

| 字段 | 用于规则 | 说明 |
|---|---|---|
| `mounting` | WL-MECH-002、003 | 螺钉规格和孔数，用来查孔径和禁布半径 |
| `connectors[]` | WL-MECH-001、005、006，WL-OUT-003 | `role` 为 user-facing 或 internal；`edge` 为 left/right/top/bottom；`facing` 为板坐标方向 |
| `flow` | WL-PART-002 | 功能块的流向顺序；与 `blocks[]` 顺序一致时可以省略 |
| `powerPaths[]` | WL-PWR-003、WL-RTE-001、002、008 | 主干的起点焊盘、终点焊盘和持续电流；没有声明时，规则只能对整个网络做提示 |
| `sensitiveNets`、`classes` | WL-SIG-001、WL-PART-004、WL-THM-002 | 敏感网络和器件分类；没有声明时按网络名、位号推断，可靠性较低 |
| `silk[]` | WL-SILK-001～004 | 丝印计划；也可以由它生成 `add-pcb-text.js` 命令，重建后重放 |

## 5. 官方限制与应对

| 限制 | 影响 | 本 Skill 的应对 |
|---|---|---|
| `pcb.place` 只能放顶层；本地 DRC 不镜像底层焊盘 | 不能双面贴装 | 小板按单面设计；必须双面时交给客户端，并以客户端 DRC 为准 |
| 走线只能是折线，没有圆弧和泪滴 | 无法做圆弧走线和泪滴加固 | 拐角用 45° 或更大的角；焊盘出线按 WL-RTE-009 |
| `board` 只能是矩形 | 圆角、异形板要在客户端改 | WL-OUT-001 标为只能人工检查；改板框在铺铜前做 |
| 没有安装孔字段 | 只能作为器件放入；NPTH 暂时无法在 design.json 中表达 | 见 board-outline.md 第 3.3 节；做法未验证 |
| 铺铜、丝印、位号、板框修改、禁布区都在构建之后 | `build.js --force` 后全部丢失 | 写进 `meta.layout` 或脚本，重建后重放 |
| D013、D014 用封装 bbox 的旋转外接矩形 | 不是真实 courtyard；有的 bbox 只包住焊盘 | 间距规则沿用 bbox；看不出本体时查规格书 |
| `nets` 中的线宽对整个网络生效 | 不能只约束主干 | 网络下限取所有分支都能做到的值，主干要求放进 `meta.layout.powerPaths` |
| 本地 DRC 只是预检 | 与客户端结果可能不同 | 最终以客户端 DRC 为准 |

## 6. 官方检查与本 Skill 规则的关系

本 Skill 不重复官方检查，只在官方下限之上补充“好不好”的要求：

| 官方检查 | 查什么 | 本 Skill 补充什么 |
|---|---|---|
| D002 | 线宽不低于下限（声明了 `nets` 时按网络） | WL-PWR-002 负责声明，WL-RTE-001、002 负责算出该声明多宽 |
| D003 | 铜到板边 ≥ `edgeClearance` | WL-RTE-003：长线离板边更远 |
| D006 | 地网络有没有铺铜 | WL-RTE-006：孤岛、缝合过孔、覆盖范围 |
| D008～D010 | 过孔尺寸、钻孔、环宽 | WL-RTE-008：大电流换层的过孔数量 |
| D011 | 丝印压焊盘 | WL-SILK-005：位号朝向、归属；WL-SILK-001～004：标识是否齐全 |
| D013 | 器件外框重叠 | WL-DFM-001：外框之间的间隙 |
| D014 | 器件本体出板框 | WL-OUT-003：离板边多远；WL-MECH-001：插座外伸与 D014 的取舍 |
| W002、I002 | 有没有去耦电容 | WL-PWR-001：去耦电容离引脚多近 |
| I001 | 极性引脚接地方向错误 | WL-DFM-003、WL-SILK-001：板上的方向和标识 |
| I003、I006 | 差分对配对 | WL-SIG-003：差分对的走线质量 |
