# wish import：读嘉立创 EDA 专业版工程（.epro2）

`wish import` 把一个嘉立创 EDA 专业版（≥ 4.1）工程文件读成 WishBoard 的 `design.json` + `geometry.json`，并写一份导入报告。全程离线、只读：工程文件在内存里解压，不写临时文件，不启动客户端，不修改原文件。读出来的设计可以直接给 `wish lint-pcb`、`wish drc-lite`、`wish route`、`tools/preview-svg.js` 用——用途是拿用户手工布线的板和 `wish route` 的结果对照（基准 B5，见 `docs/route-bench.md`），以及给任务 04c 的客户端回读复用读取代码。

```
node bin/wish.js import <工程.epro2> --out <目录> [--netlist sch|pcb] [--label-alias slash|none] [--power-alias flag|none] [--allow-netlist-diff] [--json]
```

写出 `design.json`、`geometry.json`、`import-report.json`、`import-report.md`。退出码：0 成功且原理图与 PCB 网表一致；1 网表不一致（文件照样写出，供检查）；2 输入错误（文件不存在、不是 .epro2、没有原理图器件）。

| 选项 | 作用 |
|---|---|
| `--netlist sch`（默认） | `design.json` 的网络取自原理图；PCB 里的走线、过孔、铺铜的网络名按“成员集合相同”换成原理图的名字 |
| `--netlist pcb` | 网络取自 PCB 的 PAD_NET。作者的铜属于 PCB 的网表，要拿作者的走线做对照（B5）就用这个 |
| `--label-alias slash`（默认） | 名字含 `/` 的标签（`T2/P1.0`）和只写其中一段的标签（`P1.0`）当同一个网络。`none` 关闭：它们在原理图里是互不相连的两根导线，各自成网。**默认开是对照作者工程推断的，以后在客户端核实**（见第 4.1 节） |
| `--power-alias flag`（默认） | 用特定电压的电源符号（如 `Power-5V`）、实例名被改成通用 `VCC`/`VDD` 的，认作那个电压的网络，和原来的 `+5V` 并成一个网络。`none` 关闭，按实例名各自成网。同样是推断，见第 4.1 节 |
| `--allow-netlist-diff` | 网表不一致时也算成功（退出码 0） |

## 1. 文件格式要点

- **zip**：`.epro2` 是 zip，里面有 `project2.json`、一个 `<工程名>.epru` 和若干图片。文件名在 Windows 上是 GBK 字节、没有置 UTF-8 标志位，所以按 flag bit 11 判断用 UTF-8 还是 GBK 解码；找 `.epru` 只按扩展名，不依赖名字。支持 stored 和 deflate，不支持加密、分卷、zip64。（`src/import/zip.js`）
- **`.epru` 记录流**：每行 `{头}||{内容}|`，头是 JSON（`type`、`ticket`、`id`）。不能按所有 `||` 切分（字符串里可能有 `||`），头到第一个顶层 `||` 为止。`DOCHEAD` 开始一个文档（`FOOTPRINT`、`SYMBOL`、`DEVICE`、`SCH`、`SCH_PAGE`、`PCB`、`BOARD`、`CONFIG`、`BLOB`、`FONT`）。**墓碑**：内容为空（行尾 `|||`）的记录表示删除；同一文档里同一 `(type, id)` 出现多次时以最后一条为准，最后一条是墓碑就视为已删除。用户工程里的 PCB 常有成百条墓碑（删掉的网络、规则、PAD_NET）。（`src/import/epru.js`）
- **单位和坐标**：原理图 10 mil、PCB 和封装 mil；Y 向上。PCB 板框用 `["R", x, y, w, h, 0, r]`，锚点是左上角（x 最小、y 最大），板子在 Y 为负的一侧，`r` 是圆角半径。导入时统一平移到“原点在板框左下角”。

## 2. 原理图 → 器件和网表

- 器件：`COMPONENT` + 子 `ATTR`（`Designator`、`Value`、`Device`、`Footprint`、`Supplier Part`、`Unique ID` …）。实例属性覆盖 `DEVICE` 文档 `META.attributes` 里的默认值。无位号的电源/地符号优先读 `Global Net Name`；仅 `SYMBOL.META.docType=18` 的网络标识可回退到实例或器件的 `Name`。器件名以 `Ground` 开头，或带 `Name` 的此类标识所用网名符合地名模式时，记为 `powers: down`；其余以 `Power` 开头的器件及带 `Name` 的此类标识记为 `up`。
- 短接符号：无位号、`SYMBOL.META.docType=22` 且恰好两脚时，两端共用同页同实例的一个节点，只连通网络，不加入物理器件或脚号。
- 引脚：`SYMBOL` 文档里的 `PIN`（x、y 是引脚的连线端点）+ 子 `ATTR`（`Pin Number`、`Pin Name`）。符号到图纸的变换：先按 `rotation` **顺时针**旋转，再镜像（`isMirror` 时图纸轴 x 取反），再平移（用标准答案的 PAD_NET 交叉验证过：旋转 90° 的电容/电阻引脚对调就是靠这一条验出来的）。
- 连通：同一个 `WIRE` 的全部线段连通；线段端点落在另一条线段上（端点或中间）连通；引脚端点落在线段上、或与另一个引脚端点重合，引脚接入该导线；同名（网络标签 `ATTR NET`、电源符号名）的连通块合并（单页原理图里标签全局有效）。
- 网络命名：同一连通块有多个名字时互为别名，主名取“电源符号名 > 出现次数多 > 名字长 > 字典序”，其余记在 `meta.wishboard.import.netAliases`；没有名字的多引脚网络命名 `N_<位号>_<引脚>`；只有一个引脚又没名字的悬空线头不算网络。
- 从空 PCB 写回 `.epro2` 时：没有名字的网络改用嘉立创的自动名（取该网络编号最小的导线，第 1 页的 `e228` → `$1N228`），实例上改过的参数（`Value` 等）和通道编号（`$页号e编号`）一起写进 PCB 器件。少了这些，客户端会报“网表错误”，从 PCB 导出的物料清单也会用器件库的默认值。

## 3. PCB → 位置、正反面、铜

- **位号对照**：原理图和 PCB 的同一个器件靠 `Unique ID`（`gge…`）对应；位号不同的（例如原理图 `SW3`、`SW4`、`X1` 在 PCB 里是 `P21`、`P20`、`U3`）列在导入报告的对照表里。`design.json` 用原理图位号，PCB 位号记在 `meta.wishboard.import.refMap`。
- **封装**用工程内嵌的 `FOOTPRINT` 文档，不按立创编号去官方库重新解析。焊盘：`centerX/Y`、`defaultPad{padType, width, height}`（宽沿 X、高沿 Y）、`padAngle`（旋转，90°/270° 时宽高对调）、`hole`、`layerId`（1 顶层、2 底层、12 多层 = 通孔）。**`relativeAngle` 不参与计算**（用 LQFP-44 和基线 Type-C 的官方 geometry 验证过）。`geometry.json` 只有矩形（外接矩形）；`shape` 字段保留原形状，**圆形焊盘（`ELLIPSE` 且宽 = 高）在 drc-lite 里按外切正 16 边形处理**，椭圆、长圆焊盘仍按外接矩形（偏保守）。
- **顶层器件**：焊盘板坐标 = 器件坐标 + 旋转(焊盘封装坐标, 角度)，与 `docs/layout.md` 一致。
- **背面器件**（`COMPONENT.layerId = 2`）：焊盘板坐标 = 器件坐标 + 旋转(角度 + 180°)·(−px, py)。导入后在 WishBoard 里表现为：`geometry` 里焊盘沿 x 镜像、层改成 2，`pcb.place` 的角度取 `原角度 + 180°`，其余代码（drc-lite、router、lint）不用特殊处理；原始角度和 PCB 位号记在 `meta.wishboard.bottomParts`。（用四个角度的背面器件与客户端读回的焊盘位置核对。早先写成 −角度，只在 90°、270° 时碰巧相同。）
- **走线**：每条 `LINE` 是一段；同网络、同层、同线宽首尾相接的线段串成折线，在 ≥ 3 条线汇合的点（T 形接头）和端点处断开。输出确定（按网络、层、起点排序）。
- **过孔**：有网络的进 `pcb.vias`。**没有网络、孔径 ≥ 1 mm 的是安装孔**，导入成 `MH1…` 器件（`pins: {"1": "NC"}`，一个通孔焊盘，孔径、焊盘直径取自过孔），并写 `meta.layout.mounting`（隔离孔；孔径 2.9–3.5 mm 推断为 M3，2.0–2.6 mm 为 M2）。
- **铺铜**（`POUR`）：写进 `meta.layout.pours`，范围裁到板框内（EasyEDA 的铺铜轮廓常伸出板框）；同网络同范围的多层合并成 `layers: [1, 2]`。
- **禁止区域**（`REGION`）：写进 `meta.layout.keepouts`，带 `polygon`（顶点）和 `rect`（外接矩形），层 12 = 两层。`prohibitType` 的 **`COPPER` 导入为令牌 `POUR`（只禁铺铜，不禁走线和过孔）**：用标准答案验证过——晶振区域的 18 个 `XTAL1/XTAL2` 走线端点就在 `prohibitType: ["COPPER"]` 的区域里，所以 EasyEDA 的 `COPPER` 是“禁止铺铜”。WishBoard 自己的 `COPPER` 令牌是“禁止一切铜”（drc-lite、布线器按它禁走线），所以不能原样写。其它令牌原样大写。区域里恰好有一个晶振类器件时记为 `ref`（它自己的焊盘不受限）。`POUR` 在 drc-lite（`check.js`、`querySegment`）、布线器的格子和输出前复核里都不挡走线和过孔（`prohibit` 里没有 `COPPER/TRACK/VIA/FILL/PLANE` 任何一项的禁布区不挡铜）；WL-SIG-006 把它当作“禁铺区已声明”。第一次在标准答案上跑 B5 时，`querySegment` 还把它当禁止一切铜，布线器复核因此把 10 个网络整网退回，已修（测试：`test/import.test.js` 的 POUR 用例）。
- **泪滴**（`TEARDROP`）：全部（数量、层、位置、类型 tee/pad）记在 `meta.wishboard.import.teardrops`；其中落在走线中段 T 形接头上的（用 `WL-RTE-017` 同一套 T 形接头检测找顶点，同网络同层 ≤ 60 mil 的泪滴记录）写进 `meta.layout.teardrops`。
- **设计规则**：读默认安全间距（取矩阵里出现最多的值）→ `pcb.rules.clearance`，默认线宽 → `pcb.rules.trackWidth`，过孔最小孔径 → `minDrill`；其余沿用默认。**导入的工程按它自己的设计规则判**：见第 5.1 节。完整的作者规则（最小线宽、过孔默认尺寸、模板名）记在 `meta.wishboard.import.authorRules`。板边间距规则 EasyEDA 没有对应项，沿用 12 mil。
- **线宽统计**：每个网络用到的线宽及按长度的分布记在 `meta.wishboard.import.netWidths`（`main` 是长度最长的线宽），基准 B5 用它按作者习惯声明线宽。

## 4. 原理图 vs PCB 网表比对

`design.json` 取哪一边的网表由 `--netlist` 决定，但**两边总会比较**：把 PCB 的 `PAD_NET` 按器件对照表换成原理图位号，两边各自得到“网络 → 引脚集合”，按成员集合比（不比名字：名字不同、成员相同只记为“改名”）。不一致就列出每一组互相牵连的差别（PCB 把原理图的几个网络并成一个、拆成几个、一边有一边没有），导入报告里有表，退出码为 1。**导入器不判断哪一边是对的**：PCB 没从原理图更新、原理图改了没同步、或 EasyEDA 自己的别名规则，都会表现成同一种差别，要由人确认。PCB 里没有有效 `PAD_NET`（全是墓碑）时跳过比对并在报告里说明。

### 4.1 网表推断（默认开，可以关）

两条推断都来自作者的标准答案工程（对照其原理图和 PCB 网表得出），EasyEDA 的文档没有写这些语义，所以默认开但**可以用开关关掉**，导入报告的“网表推断”一节逐条列出用了哪些：

- **斜杠别名（`--label-alias slash`）**：原理图里 `ALT/IO1`、`IO1` 这类标签（名字含 `/`、另一处只写其中一段），PCB 的网表里只有一个网络 `ALT/IO1`。作者的工程证明 EasyEDA 把它们当同一个网络；不开这条，原理图读出来的网络比 PCB 多，网表比对会报差别。**推断自作者工程，以后在客户端里核实这个行为。**
- **电源符号别名（`--power-alias flag`）**：同一个电源符号（器件自带 `Global Net Name = +5V`，是特定电压的符号），在这个工程里实例属性 `Global Net Name` 和 `Name` 被改成了通用的 `VCC`。PCB 的网表里，接在这个符号上的引脚都在 `+5V` 网络上，没有叫 `VCC` 的网络；原理图里没有任何字段写着“这就是 +5V”，所以这是推断：“特定电压的电源符号被改名成通用的 VCC/VDD，仍然是那个电压”。实例名是具体名字的符号（`3.3V`、`VCC+5V` 等）不受影响，各自成网。

验收方式：用原理图 copy（没有 PCB）的网表，按成员集合对标准答案 PCB 的 `PAD_NET`：全部网络对上、0 组差别，名字不同的网络（例如 `IO1` → `ALT/IO1`）列在映射表里。这个检查在基准 B5 里（需要 `WISHBOARD_USER_REF` 和 `WISHBOARD_USER_COPY`，结果写到报告目录的 `B5-网表比对.md`），不在 `npm test` 里；`npm test` 里用合成工程各测一条（`test/import.test.js`）。

## 5. 限制

- **官方 `build.js` 只会把器件放在顶层、只建矩形板框**。导入的设计里的背面器件和圆角板框，要重建回客户端需要额外处理（04c 的任务）：背面器件用 `meta.wishboard.bottomParts` 的原始角度放到背面，圆角用 `meta.layout.board.cornerRadius`。
- 非矩形板框（多边形、含圆弧）的 `design.board` 取外接矩形，原始顶点（圆弧已采样）记在 `meta.wishboard.import.outlinePolygon`；到板边的距离按真实板边算，缺口里算板外。板内开槽和第二个板框只告警、导出时原样保留。
- **原点平移**：design.json 的原点是板框左下角，工程里是编辑器的原点；平移量记在 `meta.wishboard.import.origin = [ox, oy]`（工程坐标 = design 坐标 + origin）。板高不是 5 mil 整数倍时（例如 40 mm = 1574.803 mil），原来落在 5 mil 网格上的 y 坐标平移后就不在网格上了；所以 WL-DFM-004（坐标落在网格上）看到设计里有 `meta.wishboard.import.origin` 时，按“design 坐标 + origin”（作者原来的坐标）判断网格。
- **背面器件与间距**：WL-DFM-001（器件间距）不比较“一个只在顶面、一个只在底面”的器件对（通孔器件两面都有，照比较）；导入的板有背面器件，它们和正面器件可以在板上重叠。
- 支持两层和四层板，其他层数报错。层数看 `LAYER` 记录的 `use`，层号从记录编号取。四层板的 `design.board.inner` 按内层实际的铺铜和走线推断，内层的走线、铺铜、禁布区都读。只支持贯穿孔。
- 填充块（`FILL`）、圆弧线和铜层折线写进 `pcb.fills`，参与间距和连通检查，不能在这里移动，导出时原样保留。
- 丝印、文字（`STRING`）、图片不读。`specialPad`（特殊焊盘形状）按默认形状的外接矩形并告警。
- 导入报告列出“读了但没用的记录类型”和每种的数量（`import-report.md` 最后一节），方便判断有没有漏读重要内容。

### 5.1 导入的工程按它自己的规则判

- **导入的工程用它自己的设计规则**：作者工程的安全间距是 5.984 mil（`pcb.rules.clearance`），drc-lite 和布线器按这个值判；基准 B5 的主对照也用它。B5 另外在 WishBoard 默认的 10 mil 下重布一次作为参考，两者的数字分开列。
- **WishBoard 自己生成的板子仍按 WishBoard 的 10 mil**，不受影响。
- **header 类器件**：导入报告的“排针（header 类）”一节列出被推断为排针的器件（型号像 HDR、PinHeader、排针、BTB，并且是 2.54 mm 间距的通孔器件）。header 只豁免 WL-OUT-003 的板边距离，不当作对外连接器（WL-MECH-001、WL-MECH-004 不管它）。
- **安装孔的螺钉规格**：导入器按钻孔直径推断（2.9–3.5 mm → M3；2.0–2.6 mm → M2），写进 `meta.layout.mounting.screw`，同时写 `screwSource: "按孔径推断"`，lint 的证据里会带上这个来源。作者的 M3 孔是 Φ3.0 mm，不带垫圈（作者经验 E14）。

### 5.2 证据级别与规则校准

- 作者的标准答案工程（一块 51 单片机核心板）**已经制板并正常工作**：证据级别“**实物验证（作者确认，2026-12-12）**”。
- 校准原则（也写在 `skills/wishboard-layout/rules.json` 的 `severities.must`）：**must 必须是功能缺陷**；一块实物验证过能工作的板子不应有 must 级不通过，出现了就说明规则太严，要校准规则（降级或放宽阈值），不是改板子。B5 的校准清单（`报告/B5-校准.md`，不进仓库）按这个原则逐条记录：哪条规则在作者板上失败、依据是什么、怎么改。
- 本轮校准：WL-MECH-002（孔径范围 3.0–3.5 mm，孔数不足为 should）、WL-MECH-003（非 GND 铜才是 must；螺钉头出板、器件本体、绝缘孔 GND 铜为 should；默认无垫圈，M3 禁布半径 3.0 mm）、WL-PWR-001（> 250 mil 才是 must，150 mil 保留为 should 目标）。阈值均为 WishBoard 默认值，待校准。


## 6. 圆角板框在各处的处理

圆角半径 `meta.layout.board.cornerRadius`（mil，限制在短边的一半以内）。统一的几何函数在 `src/geom/board.js`：板内一点到边界的距离，在圆角区（离某个角的两条边都不到 r）取 `r − |p − 圆心|`，其余取到直边的距离；线段、多边形、圆到板边的最小距离只需看端点/顶点/圆心（凸区域的点到边界距离是凹函数）。

| 模块 | 处理 |
|---|---|
| `wish drc-lite`（DL-05） | 铜到板边用圆弧距离 |
| `wish route` | 栅格化板边和过孔表时按圆弧距离（圆角外的格子不可走）；失败诊断同理 |
| lint | `ctx.board.cornerRadius`；`WL-OUT-003`、`WL-MECH-003`（安装孔到板边）、`WL-MECH-001`（连接器焊盘不超出板框）按圆弧；`G.edgeDistances(rect, W, H, r)` 在矩形的角落进圆角区时多一项 `corner` |
| `wish tidy` | 摆放整理的边距约束同上 |
| 预览 | 圆角矩形；多边形禁布区画多边形；背面焊盘蓝色 |

## 7. 隐私和数据边界

1. 用户的 `.epro2` 文件**只读**，不修改，**不复制进仓库**；解压只在内存里做（或在 `os.tmpdir()` 下新建的临时目录里，用完即删）。
2. 从用户工程生成的一切（`design.json`、预览图、带坐标的报告）都放在仓库**之外**（约定：`AI画PCB项目/用户工程/报告/`）。仓库里只有代码、通用文档和合成测试工程 `test/fixtures/import/`。B5 的数字和图要不要公开，由作者之后决定。
3. 用户工程的路径**不写死**：只通过命令行参数或环境变量 `WISHBOARD_USER_REF`（B5 基准用；报告目录用 `--report-dir` 或 `WISHBOARD_USER_REPORT`）。没给就跳过 B5 并提示怎么打开。
4. 之后给测试模型做用例 3（用户工程）时，**只能给它看用户提供的副本，标准答案绝不能出现在模型的输入里**（包括文件、提示、报告和路径）。

## 8. 给 04c 复用的接口

`src/import/index.js` 导出：`importProject(源, 选项)`（读 + 比对 + 装配 + 报告，返回 `{ ok, errors, design, geometry, report, sch, pcb, refmap, cmp }`）、`writeImport(结果, 目录)`、以及底层的 `openProject`、`readSchematic`、`readPcb`、`buildRefMap`、`pcbNetlist`、`compareNetlists`、`buildProject`、`buildReport`。读取部分不依赖 `design.json`：回读客户端保存的工程时，用 `openProject` → `readSchematic` / `readPcb` 拿到器件、网络、位置、走线即可。

## 9. 测试

`test/import.test.js` 只用手写的合成工程（`test/fixtures/import/make-fixture.js` 生成 `.epro2`；`mini.epro2` 是它的输出，命令行帮助的例子用它）：GBK 文件名与 stored/deflate、墓碑与同 id 覆盖、原理图网表 = PAD_NET 与故意做坏时的差别报告、背面焊盘位置（手算）、圆角板框（drc-lite、lint、布线器栅格）、线段串联、导入结果可布线且 drc-lite 为 0。

## 10. `wish export-epro2`：在原工程基础上另存

```sh
node bin/wish.js export-epro2 --design work/design.json --geometry work/geometry.json --base 原工程.epro2 --out 新工程.epro2 --title 新工程
```

只读底稿，在已有目录里排他创建新文件。`--title` 可省，指定时只改 `project2.json` 的 `title`。输出或对应的 `.invalid` 已存在就拒绝，包括硬链接和符号链接。ZIP 使用固定顺序、无时间戳的存储方式，保留原始文件名字节与编码标志；相同输入得到相同字节，文件可能比压缩的底稿大。不要把用户工程或生成的副本放进仓库。

**适用范围**：两层或四层，器件和网表不变的布局布线修改。多板工程用 `--board` 选板（设计里记着导入时的板名就不用给），只改这一块，其他文档原样保留。传入与新摆放匹配的几何文件（翻面也要按第 3 节调整局部焊盘和层）。原理图位号通过底稿 `Unique ID` 关联 PCB 器件；网络按完整引脚集合一一映射回 PCB 名，不按字符串近似匹配。缺件、无法唯一对应、未知铜网络、板尺寸或原点不符时不写文件。无网络且孔径 ≥ 1 mm 的 VIA 按导入约定视为固定安装孔，允许改位号，不允许移动。

- 坐标加回 `meta.wishboard.import.origin`，字段缺失时使用底稿导入原点。`meta.wishboard.bottomParts` 中的器件按背面写入，工程角度为 `place[2] + 180` 归一到 `[0,360)`；顶面直接用摆放角度。随器件平移、旋转属性锚点，翻面时镜像局部 x 并交换对应层。
- 非 PCB 文档保留原字节；板框、安装孔、封装、网络、设计规则、板层和 `POUR` 边界沿用底稿。替换各铜层的走线、普通过孔和 `PROHIBIT` 区域；没改动的内层走线留原记录。支持直边多边形或矩形，`POUR` 对应编辑器 `COPPER`，安装孔的辅助避让区不另画。不能识别的底稿区域拒绝替换。
- 删除 `POURED`、`TEARDROP`、丝印层独立 `STRING` 和 `IMAGE`，不生成新泪滴。不会自动挪动手绘 `POLY` 或刷新附件缩略图。JSON 报告的 `removed`、`added`、`skippedTeardrops` 是删除、新增、未写入的数量；`unknown` 列出未解释、原样保留的记录类型和数量。例如 `ELE_PLACEHOLDER` 只观察到类型和数值，没有足够依据重编它。

**退出码**：0 表示文件落盘后用 `wish import` 同一入口读回，摆放（位置误差 ≤ 0.01 mil）、角度、面、网络成员、各网络/层/宽度的总长和无向线段端点多重集、逐孔尺寸位置、非 PCB 文档字节均通过比对；`drc-lite` 错误数相同且 `wish route compare` 持平。1 表示读回验证失败，文件隔离为 `<输出>.invalid`（通过硬链接后去掉原名实现不覆盖，需文件系统支持硬链接）。2 表示输入或文件操作错误。

**离线通过不代表编辑器能打开，也不是正式 DRC**。现有 `src/client/` 命令面向已有的客户端工程会话，没有接入无界面打开 `.epro2` 的接口。请在嘉立创 EDA 专业版单独打开新文件，重建全部铺铜，运行 PCB DRC，检查飞线、晶振禁铺区、位号和板边，保存检查结果。合成回归测试见 `test/export-epro2.test.js`。

实测：2026-12-14，一块 40 个器件的两层板导出两份不同的摆放和布线，作者在嘉立创EDA 专业版 4.1.126 中都能正常打开，重建铺铜后显示正常，并在客户端运行 DRC，无报错。
