# 规则在官方 eprj3 流程中的落地（eprj3-mapping）

本 Skill 不引入新的文件格式。每条规则都通过下面三种方式之一落地：

1. **design.json 的声明式字段**：构建时写入工程，重建可以复现，是首选。
2. **构建后的客户端脚本**：铺铜、丝印、禁布区、板框修改。它们不在 design.json 里，`build.js --force` 重建后全部丢失。
3. **布局意图 `meta.layout`（已确定，项目负责人决定）**：放在 design.json 的 `meta.layout` 里，不另建文件。
   记录 design.json 原生字段表达不了的意图，例如连接器朝向、电源路径的电流、禁布区、铺铜参数、丝印计划，供评审和 `wish lint-pcb` 使用。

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
| `meta` | 构建不读取的自由字段 | 布局意图放在 `meta.layout`（见第 4 节）；`meta.current_mA` 是没有 `powerPaths` 时的默认电流 |

## 2. 规则类别 → 实现方式

| 规则 | design.json 字段 | 客户端步骤 | 引用的官方检查 |
|---|---|---|---|
| 连接器与开关（WL-MECH-001、005、006） | `pcb.place` 的坐标和角度；朝向写进 `meta.layout.connectors` | 无 | D014（本体出框） |
| 固定脚周围（WL-MECH-004） | `pcb.tracks` 避开固定脚 | 可选：`add-region.js` 画 TRACK 禁布区 | 无 |
| 安装孔（WL-MECH-002、003、007） | `parts[]` 中加器件 H1…，内联封装或库器件（未验证）；`pcb.place` 放到四角；接地孔的过孔环写进 `pcb.vias`；类型写进 `meta.layout.mounting.type` | 可选：`add-region.js` 画 COMPONENT、TRACK、VIA 禁布区 | D007（无网络焊盘）、D009、D010 |
| 板框（WL-OUT-001、002、003） | `board` 尺寸；器件到板边的距离由 `pcb.place` 决定 | 圆角需要在客户端修改板框（未验证） | D003、D005、D014 |
| 分区（WL-PART-*） | `blocks[]`、`pcb.place`；流向写进 `meta.layout.flow` | 无 | 无 |
| 去耦与电源（WL-PWR-001、003、004、005） | `pcb.place`、`pcb.tracks`；主干写进 `meta.layout.powerPaths` | 无 | W002、I002（只查有没有电容） |
| 开关电源热回路（WL-PWR-007） | `pcb.place`、`pcb.tracks` | 无 | 无（人工检查） |
| 线宽声明（WL-PWR-002、WL-RTE-001、002） | 顶层 `nets`、`netClasses`；`pcb.tracks[].width` | 无 | D002 |
| 热（WL-THM-*） | `pcb.vias` 放在外露焊盘内；`pcb.place` 控制间距 | 铺铜后检查散热铜面积 | 无 |
| 信号（WL-SIG-001～004） | `pcb.place`、`pcb.tracks`；差分对用 `expect.pairs`；晶振包地过孔写进 `pcb.vias` | 差分走线也可以在客户端完成 | I003、I006 |
| 天线净空、晶振和电感下方（WL-SIG-005、006） | 禁布区写进 `meta.layout.keepouts`；`pcb.tracks`、`pcb.vias` 避开 | `add-region.js` 画禁布区，避免铺铜进入（重建会丢失） | 无 |
| 走线与过孔（WL-RTE-003～005、007～010、014～018） | `pcb.tracks`、`pcb.vias`、`pcb.rules.edgeClearance`；通孔焊盘写进 `meta.layout.throughHole`；斜段上限写进 `meta.layout.diagMax`；短跳线上限写进 `meta.layout.jumpMax`；多余弯折与泪滴容差写进 `meta.layout.routeBeauty`；剩余 T 形接头声明写进 `meta.layout.teardrops` | 泪滴由任务 04 在客户端按 `meta.layout.teardrops` 生成 | D001、D003、D008～D010、D012 |
| 地缝合过孔（WL-RTE-012） | `pcb.vias`（`net: "GND"`）；间距写进 `meta.layout.stitching.pitch_mil` | 无 | 无 |
| 铺铜（WL-RTE-006、013） | 参数写进 `meta.layout.pours`，供重建后重放 | `eda.js pour` | D004、D006 |
| Kelvin 采样（WL-RTE-011） | `pcb.tracks` | 无 | 无（人工检查） |
| 器件间距与朝向（WL-DFM-*） | `pcb.place` | 无 | D013（只查重叠） |
| 丝印（WL-SILK-*） | 无（建议把计划写进 `meta.layout.silk`） | `add-pcb-text.js`；位号位置用客户端脚本调整 | D011（丝印压焊盘） |

## 3. 客户端脚本要点

| 用途 | 命令 | 要点 |
|---|---|---|
| 读器件几何 | `node scripts/build.js --design design.json --dir <project> --geometry` | 不生成工程；填了 `pcb.place` 后输出焊盘绝对坐标 `boardAt` |
| 铺铜 | `node scripts/eda.js pour --dir <project> --net GND --outline x1,y1,x2,y2 --layers 1,2` | `--outline` 单位 mil；会重建填充；基线 RUN.md §5.4 第 2 条怀疑区域锚点有误，未单独验证 |
| 截图 | `node scripts/eda.js screenshot --dir <project> --out <dir> --doc pcb` | 自检两轮都要用新截图 |
| 自动布线 | `node scripts/eda.js route --dir <project>` | 结果不在 design.json 里，重建会丢；是否保留已有走线未验证（任务 03）；本 Skill 推荐在 `pcb.tracks` 中显式布线，见 routing.md 第 8.4 节 |
| 客户端脚本 | `node scripts/eda.js run --dir <project> --file <script.js> --pcb --save` | 用于位号整理等批量修改 |
| 加文字 | `node scripts/add-pcb-text.js --dir <project> --pcb PCB1 --value "..." --x <x> --y <y> --layer 3` | `--layer` 默认 1 是顶层铜，丝印要写 3（顶层）或 4（底层，默认镜像）；`--size` 是字号，默认 60 |
| 禁布区 | `node scripts/add-region.js rect\|poly --dir <project> --pcb PCB1 --prohibit "COMPONENT,TRACK,VIA" ...` | 可选类型：COMPONENT、VIA、TRACK、FILL、COPPER、PLANE |
| 图形 | `node scripts/add-pcb-shape.js rect\|poly\|circle\|arc --dir <project> --pcb PCB1 ... [--layer N]` | 能画圆弧；能否用来做板框圆角未验证 |
| 官方检查 | `node scripts/drc.js --dir <project>`；`node scripts/netcheck.js --dir <project> --design design.json` | netcheck 不带 `--design` 会误报（RUN.md §5.4 第 8 条）；最终以客户端 DRC 为准 |

**重建会丢失的内容**：铺铜、丝印文字、位号位置、板框修改、禁布区、客户端布线。
应对方法：把参数写进 `meta.layout` 或保存成脚本，并在运行记录中写明“重建后需要重做的步骤”。

## 4. `meta.layout` 格式（已确定位置；lint 已按此读取）

`meta.layout` 放在 design.json 的 `meta` 里（项目负责人决定），不另建文件。官方构建不读取 `meta`，放在这里不影响构建
（基线的 `meta` 中已经有 `current_mA` 等自定义字段）。所有字段都可以省略；省略时规则按第 4.3 节退化。

### 4.1 示例

下面是用基线 555 板写的示例，数值来自基线 RUN.md §2.3（基线 design.json 中实际**没有**这一段）：

```json
"meta": {
  "current_mA": 300,
  "layout": {
    "version": 1,
    "mounting": { "screw": "M2.5", "count": 4, "type": "grounded", "washer": true },
    "connectors": [
      { "ref": "J1",  "role": "user-facing", "edge": "left",   "facing": "-X" },
      { "ref": "SW1", "role": "user-facing", "edge": "bottom", "facing": "-Y" },
      { "ref": "J2",  "role": "internal", "facing": "+Y", "cableFrom": "+Y", "note": "插口方向待按规格书确认" }
    ],
    "flow": ["USB-C INPUT", "LI-ION CHARGER TP4056", "BATTERY + PROTECTION",
             "POWER SWITCH", "555 ASTABLE (CMOS)", "BREATHING LED DRIVER"],
    "powerPaths": [
      { "net": "VBUS",  "from": "J1.A9", "to": "U1.4",           "current_mA": 310 },
      { "net": "VBAT",  "from": "U1.5",  "to": "J2.1",           "current_mA": 310 },
      { "net": "BAT_N", "from": "J2.2",  "to": ["Q1.6", "Q1.7"], "current_mA": 310 },
      { "net": "VBAT",  "from": "J2.1",  "to": "SW1.3",          "current_mA": 15 }
    ],
    "sensitiveNets": ["TMR_CAP", "TMR_DIS"],
    "classes": { "hot": ["U1"], "heatSensitive": [], "noisy": [], "sensitive": [], "protection": [], "shielded": [] },
    "throughHole": ["J1.1", "J1.2", "J1.3", "J1.4"],
    "thermalVias": { "U1": 4 },
    "testPoints": [ { "net": "VBAT", "pad": "J2.1" }, { "net": "GND", "pad": "J1.1" } ],
    "stitching": { "pitch_mil": 200 },
    "keepouts": [],
    "pours": [],
    "silk": [
      { "text": "+",   "near": "J2.1", "layer": 3 },
      { "text": "-",   "near": "J2.2", "layer": 3 },
      { "text": "ON",  "near": "SW1",  "layer": 3, "note": "接通端按规格书确认" },
      { "text": "WishBoard-555 V1.0 2026-12", "layer": 3 }
    ]
  }
}
```

`keepouts` 和 `pours` 在基线中用不上，单独举例（数值仅为示意，未在本项目中构建验证）：

```json
"keepouts": [
  { "id": "ANT1", "kind": "antenna", "ref": "U3", "rect": [1500, 800, 1900, 1100], "layers": "all",
    "prohibit": ["COPPER", "TRACK", "VIA", "COMPONENT"], "reason": "ESP32-C3-MINI 手册的天线净空" },
  { "id": "XTAL", "kind": "crystal", "ref": "Y1", "rect": [580, 380, 760, 470], "layers": "all", "prohibit": ["COPPER"] },
  { "id": "XTAL2", "kind": "crystal", "ref": "Y2", "rect": [980, 380, 1160, 470], "layers": "all", "prohibit": ["COPPER"],
    "keepGround": true, "reason": "某 MCU 手册第 x 节要求晶振下方保留完整地" }
],
"pours": [
  { "net": "VIN", "layers": [1], "outline": [100, 100, 600, 400], "neck_mil": 120 }
]
```

### 4.2 字段说明

| 字段 | 用于规则 | 格式与说明 |
|---|---|---|
| `version` | — | 格式版本，目前为 1 |
| `mounting` | WL-MECH-002、003、007 | `screw`：M2、M2.5、M3；`count`：孔数；`type`：`"grounded"`（默认）或 `"isolated"`；`washer`：是否带平垫圈，默认 false（作者经验 E14：M3 螺钉 + 铜柱，不带垫圈；禁布半径 = 螺钉头或铜柱半径，M3 默认 3.0 mm）；声明 true 才按垫圈外径 / 2 + 0.3 mm；`screwSource`：螺钉规格的来源说明（导入器按孔径推断时写“按孔径推断”，只用于证据文字） |
| `connectors[]` | WL-MECH-001、005、006，WL-OUT-003 | `ref`；`role`：`user-facing` 或 `internal`，省略按对外处理；`edge`：left/right/top/bottom，只作记录；`facing`：`+X`、`-X`、`+Y`、`-Y`（板坐标），顶面操作的按键和开关写 `+Z`；`cableFrom`：对内连接器的线缆来向，取值同 `facing`；`plugWidth_mil`：插头护套宽，省略时取座子宽加 2 mm |
| `flow` | WL-PART-002 | 功能块标题的流向顺序；与 `blocks[]` 顺序一致时可以省略 |
| `powerPaths[]` | WL-PWR-003，WL-RTE-001、002、008、013；`wish trace-width` | `net`；`from`：起点焊盘 `位号.脚号`；`to`：终点焊盘，字符串或数组；`current_mA`：持续电流 |
| `sensitiveNets` | WL-SIG-001 | 高阻抗、敏感网络名 |
| `classes` | WL-PART-004、WL-THM-002、WL-PWR-005、WL-SIG-006 | 器件位号分类：`hot` 热源、`heatSensitive` 怕热器件、`noisy` 噪声源、`sensitive` 敏感器件、`protection` 接口保护器件、`shielded` 屏蔽电感 |
| `keepouts[]` | WL-SIG-005、006、WL-RTE-012 | 矩形禁布区：`id`；`kind`：`antenna`、`crystal`、`inductor` 或其他；`ref`：所属器件位号；`rect`：`[x1, y1, x2, y2]`，单位 mil，板坐标；`layers`：`"all"` 或层号数组，省略为 all；`polygon`：可选，多边形顶点 `[[x, y], …]`（导入器写，`rect` 是它的外接矩形；drc-lite 和布线器按多边形判断）；`prohibit`：`COPPER`、`TRACK`、`VIA`、`COMPONENT`、`FILL`、`PLANE`、`POUR` 的子集，省略为前四项（`POUR` = 只禁铺铜，走线和过孔不受限，`wish import` 把 EasyEDA 区域的 COPPER 写成它）；`keepGround`：手册要求保留地时写 true，同时必须写 `reason`；`reason`：依据 |
| `pours[]` | WL-RTE-001、002、012、013 | 构建后要重放的矩形铺铜：`net`；`layers`：层号数组（或单个 `layer`），省略为顶层；`outline`：`[x1, y1, x2, y2]`，单位 mil，与 `eda.js pour --outline` 一致；`neck_mil`：避让其他网络后的最窄处，省略时按矩形短边估计 |
| `stitching.pitch_mil` | WL-RTE-012 | 地缝合过孔的网格间距，默认 200 mil（约 5 mm） |
| `throughHole` | WL-RTE-007、WL-MECH-004 | 确实是通孔的焊盘（`位号.脚号`）或器件（`位号`）。官方 `--geometry` 对库器件不输出钻孔，lint 靠这里区分通孔和贴片。这是临时做法：以后打算从构建好的工程中自动提取钻孔信息（任务 03），到时这个字段只用来覆盖自动结果 |
| `sameNetViaToPad_mil` | WL-RTE-007 | 同网络过孔边缘到焊盘边缘的下限，默认 6 mil（阻焊开窗约 2 mil 加阻焊桥约 4 mil；WishBoard 默认值，待按嘉立创工艺核实）。风险是焊锡被吸进过孔，不是短路，所以不用电气间距 |
| `diagMax`（兼容 `diagMax_mil`） | WL-RTE-014、`wish route` | 45° 斜线段长度上限，默认 50 mil（WishBoard 默认值，待校准）。从焊盘引出的第一段且整段离同网络焊盘边缘 ≤ 30 mil 豁免；非 45° 任意角度斜线一律不通过 |
| `jumpMax`（兼容 `jumpMax_mil`） | WL-RTE-015 | 短跳线换层长度上限，默认 300 mil（WishBoard 默认值，待校准）。同一网络两个换层过孔之间在另一层走的跳线长度 ≤ `jumpMax` 判为可疑（豁免 GND 扇出/缝合过孔、导热过孔、穿越禁布区或安装孔禁布圆的必要换层） |
| `routeBeauty` | WL-RTE-016、017、`wish route` | 布线美观阈值（全部为 WishBoard 默认值，待校准）：`stepMax`（30 mil，小台阶最大错开）、`zigzagWindow`（150 mil，锯齿窗口）、`zigzagTurns`（3，锯齿转向次数）、`teardropTol`（2 mil，T 形接头与泪滴坐标匹配容差） |
| `teardrops[]` | WL-RTE-017、`wish route` | 无法避免的走线中段 T 形接头泪滴声明（见 `schemas/teardrops.schema.json`、`wish schema teardrops`）：`{ at: [x, y], net, layer, trunkWidth, branchWidth, note }`。**泪滴由任务 04 在客户端生成**，design.json 中只保存声明 |
| `passiveAlign` | WL-PART-005～007、`wish tidy` | 无源件整齐摆放阈值（全部为 WishBoard 默认值，待校准）：`pairMaxDist_mil`（150）、`alignTol_mil`（0.5）、`nearAlignMax_mil`（15）、`pitchTol_mil`（2）、`minBodyGap_mil`（20）、`minFillRatio`（0.25）、`stragglerDist_mil`（150） |
| `thermalVias` | WL-THM-001 | 位号 → 芯片手册推荐的外露焊盘导热过孔数；省略时按 ≥ 2 |
| `testPoints[]` | WL-DFM-005 | 兼作测试点的焊盘：`{net, pad}` |
| `silk[]` | WL-SILK-001～004 | 丝印计划，供人工评审和以后重放 `add-pcb-text.js`；lint 目前不读取 |

`keepouts` 和 `pours` 都只是**记录**：客户端里的禁布区和铺铜要在构建后用 `add-region.js`、`eda.js pour` 按这里的参数画出，
`build.js --force` 重建后要重放。重放工具在任务 03 实现，目前要手工执行。

### 4.3 没有声明时的退化

- 连接器角色未声明按对外处理；朝向未声明时按封装外框推断，推断不出为“无法判断”。
- 没有 `powerPaths` 时**按整板电流推断**（lint 证据和 `wish trace-width` 输出中都会标明）：电流取 `meta.current_mA`；
  电源网络取 `powers` 中的 up 网络、名字含 BAT 的网络和锂电保护 MOSFET 的 B−、公共漏极网络。这是保守算法，小电流支路也按干线要求。
  WL-PWR-003 需要起止焊盘，没有声明时为“无法判断”。声明 `powerPaths` 是 SKILL.md 第 6 步的必做项。
- 没有 `classes`、`sensitiveNets` 时按位号、型号和网络名推断，证据中注明“推断”。
- 没有 `mounting` 时按默认规格（短边 ≥ 30 mm 用 M3，否则 M2.5，接地孔）在四角试放。

## 5. 官方限制与应对

| 限制 | 影响 | 本 Skill 的应对 |
|---|---|---|
| `pcb.place` 只能放顶层；本地 DRC 不镜像底层焊盘 | 不能双面贴装 | 小板按单面设计；必须双面时交给客户端，并以客户端 DRC 为准 |
| 走线只能是折线，没有圆弧和泪滴 | 无法做圆弧走线和泪滴加固 | 拐角用 45° 或更大的角；焊盘出线按 WL-RTE-009 |
| `board` 只能是矩形 | 圆角、异形板要在客户端改 | WL-OUT-001 标为只能人工检查；改板框在铺铜前做 |
| 没有安装孔字段 | 只能作为器件放入；NPTH 暂时无法在 design.json 中表达 | 见 board-outline.md 第 3.3 节；做法未验证 |
| 铺铜、丝印、位号、板框修改、禁布区都在构建之后 | `build.js --force` 后全部丢失 | 铺铜写进 `meta.layout.pours`，禁布区写进 `meta.layout.keepouts`，丝印写进 `meta.layout.silk`，重建后重放（重放工具在任务 03 实现）；地缝合过孔、安装孔过孔环直接写进 `pcb.vias`，不会丢 |
| D013、D014 用封装 bbox 的旋转外接矩形 | 不是真实 courtyard；有的 bbox 只包住焊盘 | 间距规则沿用 bbox；看不出本体时查规格书 |
| `nets` 中的线宽对整个网络生效 | 不能只约束主干 | 网络下限取所有分支都能做到的值，主干要求放进 `meta.layout.powerPaths` |
| 本地 DRC 只是预检 | 与客户端结果可能不同 | 最终以客户端 DRC 为准 |

## 6. 官方检查与本 Skill 规则的关系

本 Skill 不重复官方检查，只在官方下限之上补充“好不好”的要求：

| 官方检查 | 查什么 | 本 Skill 补充什么 |
|---|---|---|
| D002 | 线宽不低于下限（声明了 `nets` 时按网络） | WL-PWR-002 负责声明，WL-RTE-001、002 负责算出该声明多宽 |
| D003 | 铜到板边 ≥ `edgeClearance` | WL-RTE-003：长线离板边更远 |
| D006 | 地网络有没有铺铜 | WL-RTE-006：孤岛、覆盖范围；WL-RTE-012：空白区地缝合过孔 |
| D012 | 拐角不小于 `minAngle`（默认 45°，查锐角） | WL-RTE-010：90° 直角也改成 45° 倒角（版面习惯，P7） |
| D008～D010 | 过孔尺寸、钻孔、环宽 | WL-RTE-008：大电流换层的过孔数量 |
| D011 | 丝印压焊盘 | WL-SILK-005：位号朝向、归属；WL-SILK-001～004：标识是否齐全 |
| D013 | 器件外框重叠 | WL-DFM-001：外框之间的间隙 |
| D014 | 器件本体出板框 | WL-OUT-003：离板边多远；WL-MECH-001：插座外伸与 D014 的取舍 |
| W002、I002 | 有没有去耦电容 | WL-PWR-001：去耦电容离引脚多近 |
| I001 | 极性引脚接地方向错误 | WL-DFM-003、WL-SILK-001：板上的方向和标识 |
| I003、I006 | 差分对配对 | WL-SIG-003：差分对的走线质量 |
