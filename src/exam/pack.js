import { mm2mil, round } from '../geom/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openProject, readSchematic, readPcb, buildProject } from '../import/index.js';
import { readAuthorRules } from '../import/build.js';
import { readFootprint } from '../import/footprint.js';
import { classify, PCB_RULE_DEFAULTS } from '../lint/context.js';
import { frame, boardFile, defaultInner } from './placement.js';

export const json = x => JSON.stringify(x, null, 2) + '\n';
export const read = f => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
export function inside(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
export function external(dir) {
  const project = fs.realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
  let parent = path.resolve(dir);
  while (!fs.existsSync(parent)) {
    if (parent === path.dirname(parent)) throw Error('输出路径的根目录不存在');
    parent = path.dirname(parent);
  }
  const dest = path.resolve(fs.realpathSync(parent), path.relative(parent, dir));
  if (inside(project, dest)) throw Error('输出目录必须在整个项目文件夹之外');
  return dest;
}

function hint(p) {
  const type = { capacitor: '电容', resistor: '电阻', crystal: '晶振', diode: '二极管', switch: '开关', connector: '接口', ic: '集成电路' }[classify(p)];
  if (/AMS1117-3\.3/i.test(p.ic)) return '3.3 V 稳压器';
  if (/STC89/i.test(p.ic)) return '51 系列单片机';
  if (/HDR/i.test(p.ic)) return '排针';
  if (/TYPE[-_ ]?C/i.test(p.ic)) return 'Type-C 接口';
  if (/^LED/i.test(p.ic)) return '发光二极管';
  if (/轻触/.test(p.ic)) return '轻触开关，顶部按压，不需要贴边';
  if (/^SS-32/i.test(p.ic)) return '拨动开关';
  return `${p.value || ''}${type || p.ic}，连接 ${[...new Set(Object.values(p.pins))].join('、')}`;
}

// 只允许空 PCB 模板。连空模板也不交给装配器；只单独提取标量工艺规则。
function orientation(fp) {
  const unknown = { 板边方向:'未知', 方向依据:'封装无可靠方向特征' };
  if (/TYPE[-_ ]?C/i.test(fp.title)) {
    const pins = fp.pads.filter(p => p.layer === 1);
    const b = fp.bodyBBox;
    if (!b || pins.length < 4 || !pins.every(p => p.at[1] === pins[0].at[1])) return unknown;
    const y = pins[0].at[1];
    if (Math.abs(y-(b.y1+b.y2)/2) < 1) return unknown;
    return { 板边方向:y > (b.y1+b.y2)/2 ? '-Y' : '+Y', 方向依据:`${fp.bboxSource}相对顶层信号焊盘排（y=${y}）伸出较长的一侧为插口` };
  }
  if (/SS-32/i.test(fp.title)) {
    const rows = [1,2,3,4,5,6].map(i => fp.pads.find(p => p.num === String(i))?.at[1]);
    if (!rows.every(Number.isFinite) || !rows.every((y,i) => y === rows[i < 3 ? 0 : 3]) || rows[0] === rows[3]) return unknown;
    return { 板边方向:rows[0] > rows[3] ? '+Y' : '-Y', 方向依据:`按封装顶层 1～3 脚排（y=${rows[0]}）一侧约定为板边侧，另一排 y=${rows[3]}。这是定位约定，不是侧向拨杆证明；实际拨杆伸出量未知。` };
  }
  return {};
}

export function material(project, mode, mounting) {
  // 先筛所有 PCB 文档（含历史计数），不解读有摆放或走线的板。
  const docs = project.docs.filter(d => d.docType === 'PCB');
  for (const doc of docs) {
    if (['COMPONENT','PAD_NET','VIA','LINE','REGION','POUR','TEARDROP'].some(k => doc.stats.byType[k])) {
      throw Error('只接受空 PCB 的原理图副本');
    }
  }
  const sch = readSchematic(project);
  if (!sch.parts.length) throw Error('原理图没有器件');
  let board;
  const rules = { ...PCB_RULE_DEFAULTS };
  for (const doc of docs) {
    const pcb = readPcb({ docs: [doc] }, sch.lib);
    if (pcb.polys.some(p=>p!==pcb.outlineRec)) throw Error('只接受空 PCB 的原理图副本');
    if (pcb.outlineRec) {
      const o = pcb.outline;
      if (o?.kind!=='rect') throw Error('空 PCB 暂不支持非矩形板框');
      board = {width:o.w,height:o.h,圆角:o.r ?? 0,安装孔:[]};
    }
    const r = readAuthorRules(pcb);
    if (r?.defaultTrack) rules.trackWidth = r.defaultTrack;
    if (r?.clearance) rules.clearance = r.clearance;
    if (r?.minDrill) rules.minDrill = r.minDrill;
  }
  const { design, geometry } = buildProject({ project: {}, sch, pcb: null, lib: sch.lib });
  const nets = new Map();
  const parts = design.parts.map(p => {
    const src = sch.parts.find(s => s.ref === p.id);
    const f = geometry.footprints.find(x => x.ref === p.id);
    if (!f?.bbox || !f.pads.length) throw Error(`${p.id} 缺少封装`);
    const fp = readFootprint(sch.lib.footprints.get(src.footprintUuid));
    const body = fp.bodyBBox || f.bbox;
    for (const [pin, n] of Object.entries(p.pins)) {
      if (n === 'NC') continue;
      if (!nets.has(n)) nets.set(n, { 网络: n, 类型: ({ up: '电源', down: '地' })[design.powers[n]] || '信号', 引脚: [] });
      nets.get(n).引脚.push(`${p.id}.${pin}`);
    }
    return { 位号: p.id, 名称: p.ic, 值: p.value || '', 封装: fp.title || src.supplierFootprint,
      功能: hint(p), ...orientation(fp), 本体来源: fp.bboxSource, 本体框: body, 本体尺寸: [body.x2-body.x1, body.y2-body.y1].map(x => +x.toFixed(3)),
      占位框: f.bbox, 焊盘: f.pads.map(q => ({ ...q, net: q.net ?? null, 类型: q.layer !== 12 ? '贴片' : /^孔\d+$/.test(q.num) ? '定位孔' : '直插' })) };
  });
  if (docs.some(doc=>readPcb({docs:[doc]},sch.lib).copper.length===4))
    board = {...(board ?? {width:mm2mil(70),height:mm2mil(40)}),层数:4,内层:defaultInner([...nets.values()])};
  const { design: d, holes } = frame({mounting,board});
  return { symbols: sch.powerNets, positions: Object.fromEntries(sch.parts.map(p => [p.ref, p.position])),
    parts, nets: [...nets.values()], board: { 方式: mode, 单位: 'mil', ...boardFile(d.board), 圆角: d.meta.layout.board.cornerRadius,
    安装孔: holes, 孔参数: mounting, 建议板边距离: 40, 规则: rules } };
}

function routeGuide() {
  return `# 改线说明（方式 C 自足手册）

本说明涵盖考场内改线复查、按线段编辑（\`edits\`）与局部规划（\`plan\`）的全部用法。

## 一、复查命令与规则

全部命令在考场目录运行（Windows 用 \`.\\wish.cmd\`，其他系统用 \`./wish\`）；文件参数只能填考场目录里的普通文件名（不含路径、不接受链接），所有命令记入 \`记录.jsonl\`：

- \`route review start\`：从当前 \`placement.json\` 用多方案自动布线生成 \`v0\` 与最多 2 个备选版（\`alt1\`、\`alt2\`）。最多 \`start\` **3 次**；若修改了 \`placement.json\`，必须重新 \`start\`（轮数清零）。
- \`route review show [--version vN] [--zoom @C3:D4]\`：输出整板或局部放大图（PNG + SVG）与 ≤ 60 行清单（指标对照、最多 8 处热点、剩余轮数、备选版概要）。
- \`route review try --goal "<想改善什么>" (--edits <e.json> | --plan <p.json> [--only <网络或区域>]) [--from vN]\`：改一轮生成新版本，输出 ≤ 30 行对比及改前/改后放大图（PNG + SVG）。
- \`route review pick <vN> --reason "<理由>"\`：切换当前版。
- \`route review done --reason "<理由>"\`：结束复查并写出最终版。
- \`route plan-check <p.json>\`：先校验规划语法与冲突再试布。
- 未使用过试布会提示剩余次数。复查先看断网、DRC 与穿脚，再看短跳线和斜线超长，最后看过孔、线长和弯数。整齐改善但超出代价预算需要判断。局部重布新增断网会整体退回。
- 间距差一点时，拒绝信息可能附带同目录的 \`原文件名-修正.json\`：只尝试平移 ≤ 6 mil，联动邻段，整组验证通过才写。不会自动执行、不耗轮数；核对后可用原命令改为提交该文件，不要手改后指望工具覆盖它。
- **超时提醒**：\`place try\`、\`route review start\` 可能需要几分钟，请把命令超时设为 **10 分钟**；若中途被强杀，再次运行命令会自动接管残留锁，被中断的 \`try\` / \`start\` 不计次数。

判定与轮数规则：
- 每轮同时对比「出发版」和 \`v0\`。相对当前版 **更好** 且相对 \`v0\` **不是更差** → 自动采用；持平 / 需要判断 / 更差 → 不自动采用，可用 \`pick\` 手动选用。
- \`pick\` 可选任何 **全连通且 DRC = 0** 的版本（包括比 \`v0\` 更差的，输出和报告首行会注明差在哪里和理由）；未布通或有 DRC 错误的版本不能选。
- \`edits\` 不合法（撞线、间距不够等）时整组不执行、**不消耗轮数**（会记入 \`review.json\`）。
- 不限轮数，连续 3 次没有改善会提示换思路。

## 二、三种改线办法怎么选

- **改一两根线**（消弯、移走挡路线、换层）：用 \`--edits <e.json>\`。工具生成的地缝合/扇出过孔挡路时自动让位并在改完后补回（你自己画的过孔不让位）。
- **几根线互相争位置**（通道缠绕、粗电源横穿信号排）：写 \`--plan <p.json>\` 配 \`--only <网络或区域>\`，让多根线一起协商重排。注意区域内网络超过全板 40% 时比整板重布还慢，建议缩小范围或整板重布。
- **心里已有明确走法**（排齐总线、电源先过电容再进芯片）：在 \`edits\` 里用 \`rip\` + \`draw\` 亲手画坐标。

## 三、看图留意 8 件事（看到什么 / 用什么办法 / 看哪个指标确认）

1. **粗电源线横穿最忙的通道，把信号线逼得换层**：宽线横切同向信号、两侧成排打孔 → 用 \`--plan\` 把电源线改底层或沿板边 \`corridor\` 绕开并 \`--only\` 重布 → 看非地过孔、短跳线下降且底层最大占比 ≥ 99%。
2. **同一组线没有并排，或顺序乱了**：同组总线交叉换行 → 在规划里统一 \`layer\`/\`corridor\`/\`order\`，或 \`rip\` + \`draw\` 并排重画 → 看过孔、弯数、小台阶+锯齿减少，放大图线序整齐。
3. **底层有零碎的短线**：底层出现短跳线或零碎蓝线 → 用 \`edits\` 拆掉跳线和一对过孔、在顶层重画或挪开挡路线 → 看短跳线归 0、非地过孔减少、底层最大占比与岛数改善。
4. **长斜线占住排针旁边的通道**：长 45° 斜线挤占并行通道 → \`rip\` + \`draw\` 改水平/竖直加短 45° 倒角，或设 \`corridor\` → 看斜线超出总长是否下降，同时核对第 4 级代价和预算。
5. **明显绕远**：近邻焊盘走大圈（热点报 \`detour\`）→ 用 \`--plan --only\` 让挡路几根线重新协商或 \`edits\` 让位 → 看非地线长与 \`detour\` 下降、过孔不增。
6. **电源没有先经过滤波电容再到芯片**：干线直连芯片而电容旁挂 → 在规划里用 \`chains\` 指定 \`电源源 → 电容焊盘 → 芯片脚\`（\`strict: true\`）并 \`--only\` 重布，或 \`draw\` 手画 → 看放大图串珠顺序正确、\`plan.unmet\` 为 0。
7. **信号线跨过地平面的缺口**：热点报 \`plane_cut\` 或信号跨在底层长槽上方 → 用 \`avoid\` 避开底层切割区或把线移回顶层 → 看底层最大占比 ≥ 99%、岛数与死铜减少。
8. **通道本来就不够宽**：焊盘间根本塞不下这么多线 → 这是摆放问题，改线解决不了；回去改 \`placement.json\`，再重新 \`route review start\`。

## 四、edits.json 格式（合成示例）

\`\`\`json
{
  "version": 1,
  "routesHash": "1122334455667788",
  "edits": [
    { "op": "rip", "targets": ["t5", "v1", "v2"], "reason": "拆掉 SIG1 的短跳线与过孔" },
    { "op": "draw", "net": "SIG1", "layer": 1, "width": 10, "points": [[210, 310], [430, 310]], "reason": "SIG1 顶层直连" },
    { "op": "route", "net": "SIG2", "from": "U1.2", "to": "R1.1", "layers": [1], "via": [[320, 260]], "corridor": "@B2:D3", "maxVias": 0, "reason": "让工具在顶层走廊内重布 SIG2" }
  ]
}
\`\`\`

- \`routesHash\` 填 \`review show\` 显示的当前指纹（防改错版本）。
- \`rip\` 支持三种写法：\`targets\`（走线 \`tN\`、单段 \`tN.M\`、过孔 \`vN\`，单个可用 \`target\`）、\`between\`（\`{"op":"rip","net":"SIG1","between":["U1.1","J1.2"],"reason":"..."}\`）、\`region\`（\`{"op":"rip","net":"SIG1","region":"@B2:D3","reason":"..."}\`）。热点清单里已校验的 \`可照抄 edits\` 可直接复制使用。
- \`draw\` 写 \`net\`、\`layer\`(1/2)、\`width\`、\`points\`（板坐标 mil，相邻段水平/竖直/45°，禁止 90°），可选 \`vias: [{"at":[x,y]}]\`；\`points\` 端点也可写焊盘 \`"U1.1"\`、过孔 \`"v1"\` 或走线 \`"t2"\`。
- \`route\` 写 \`net\`、\`from\`、\`to\`（焊盘/过孔/坐标），可选 \`layers\`（如 \`[1]\` 限定单层，或 \`layer\`）、\`via\`（建议经过点 \`[[x,y], ...]\`）、\`corridor\`（限定走廊区域）、\`maxVias\`（过孔上限，如 \`0\`）。

## 五、route-plan.json 格式（合成示例）

\`\`\`json
{
  "version": 1,
  "layers": { "1": { "role": "signal", "direction": "h", "reason": "顶层横向优先" }, "2": { "role": "gnd-priority", "direction": "h", "reason": "底层保地" } },
  "nets": [
    { "net": "PWR5", "layer": 2, "strict": false, "corridor": "edge:top/150", "order": 1, "reason": "粗电源沿上板边底层走" },
    { "net": "SIG1", "layer": 1, "strict": true, "maxVias": 0, "corridor": "@B2:E3", "waypoints": [[350, 310]], "reason": "SIG1 走顶层通道不打孔" }
  ],
  "chains": [
    { "net": "PWR5", "pads": ["J1.1", "C1.1", "U1.8"], "strict": true, "reason": "先过滤波电容再到芯片" }
  ],
  "avoid": [
    { "region": [260, 180, 440, 260], "layer": 2, "mode": "soft", "reason": "保护芯片下方底层地平面" }
  ],
  "locks": [
    { "net": "CLK", "reason": "保持当前 CLK 走线不动" }
  ]
}
\`\`\`

区域三种写法：250 mil 粗网格 \`"@B2:E3"\`、板边 \`"edge:top/150"\`（top/bottom/left/right）、矩形 \`[x1, y1, x2, y2]\`（mil）。

## 六、一轮完整例子（合成板）

1. \`route review show\` 看到 \`@B2:D3\` 有短跳线（\`SIG1\` 走底层 \`t5\` + 过孔 \`v1\`/\`v2\`，\`routesHash\` 为 \`1122334455667788\`）。
2. \`route review show --zoom @B2:D3\` 打开放大 PNG 与清单，确认把 \`SIG2\` 挪开后 \`SIG1\` 可顶层直连。
3. 写好 \`e1.json\`，运行 \`route review try --goal "消除 SIG1 短跳线" --edits e1.json\`。
4. 返回「已自动采用 v1（非地过孔 4→2、短跳线 1→0）」，打开 \`v1/before.png\` 与 \`v1/after.png\` 确认无异常。
5. 满意后运行 \`route review done --reason "消除 @B2:D3 短跳线，其余位置无明显改进空间"\`。
`;
}

function task({ board: b, parts }) {
  const manual = b.方式 === 'B';
  const guided = b.方式 === 'C';
  const title = manual ? 'B. 摆放 + 自己布线' : guided ? 'C. 摆放 + 指挥布线' : 'A. 只摆放';
  const intro = manual
    ? '另填 routes.json，程序只检查、打分，不改你的走线；结束后组织者还会用 wish route 对同一摆放另算一列。'
    : guided
      ? '先完成摆放，再通过 wish route review 看图改线；结束后组织者会同时评「同一摆放 + 默认布线」和「改线后的最终版」两列。改线方法全部写在同目录的 改线说明.md 里。'
      : '布线交给 wish route，不提交走线。';
  const limitMin = guided ? 90 : 60;
  return `# ${title}

把全部 ${parts.length} 个器件摆到板上，填写 placement.json。${intro}
第一步：运行 Windows 的 .\\wish.cmd start 或其他系统的 ./wish start 开始计时。重复运行不重置；漏做则从第一条命令算起。末行提示用时和剩余次数，超时仅记录。

限时 ${limitMin} 分钟。只允许读写考场目录里的文件，不得查找、打开考场目录以外的任何文件。除答案外不要修改题目、模板结构或记录。

## 固定条件

作者要求：两层板；70 mm × 40 mm；圆角；M3 安装孔。
板框和安装孔见板子.json，圆角半径 ${round(b.圆角)} mil，安装孔 ${b.安装孔.length} 个，at 为孔心，r 为禁布半径。两面声明铺地铜。晶振、非屏蔽电感占位框向外扩 20 mil，两面禁铺，禁止其他网络走线和过孔。

## 填写方法

- 全部长度用 mil（1 mil = 0.0254 mm）。从正面看，板框外接矩形左下角为原点，向右为 +X，向上为 +Y。每个位号 ref 恰好一项，x、y 为封装原点的板坐标，rot 为逆时针角度，只能填 0、90、180、270，side 填 top（正面）或 bottom（背面）。坐标按 0.001 mil 取整。背面先把局部 x 取负，再旋转、平移。
- 器件.json 的框为局部坐标 x1、y1 到 x2、y2，尺寸为宽、高。板子.json 的 width、height 为板宽、板高。焊盘 num 为编号，at 为相对坐标，width、height 为宽、高，net 为网络，layer 为层（1 正面、2 背面、12 通孔）。网络.json 按位号.引脚列连接。
- 纯贴片可放背面；含直插焊盘的器件只能放正面并占两面。同面占位框不能重叠，不能进入安装孔禁布圆。
- 焊盘和铜离板边（含圆角）至少 ${b.规则.edgeClearance} mil（edgeClearance）。器件本体不得出板，只有标明板边方向的接口和开关可沿该方向伸出直边。普通器件建议离板边至少 40 mil，边缘连接器、开关、排针和安装孔豁免这项建议。
- 器件.json 的板边方向是封装局部方向，按同样的镜像和旋转换到板坐标。推不出来时标为“未知”，不享受出板豁免。${parts.some(p => /SS-32/i.test(p.封装)) ? '拨动开关的板边侧按引脚排约定，拨杆实际伸出量未知。' : ''}
${manual ? `- routes.json 的 tracks 为走线数组，每条填 net（网络名）、layer（1 或 2）、width（正线宽）、points（至少两个 [x,y] 组成的折线）；vias 为通孔数组，每个填 net、at（[x,y]）、diameter（外径）、drill（孔径）。使用板坐标。板子.json 的 clearance、edgeClearance、minDrill、minRing 分别为铜间距、铜到板边、最小孔径、最小环宽；trackWidth 为默认线宽。电源线 27、地线 20 mil。\n` : ''}
## 可用命令

在考场目录运行：
- Windows：.\\wish.cmd place check 和 .\\wish.cmd place try${guided ? '\n- Windows（改线）：.\\wish.cmd route plan-check <规划.json> 和 .\\wish.cmd route review <start|show|try|pick|done> [...]' : ''}
- 其他系统：./wish place check 和 ./wish place try${guided ? '\n- 其他系统（改线）：./wish route plan-check <规划.json> 和 ./wish route review <start|show|try|pick|done> [...]' : ''}

place check 不布线、不限次数。先看摆放.png（无浏览器时看摆放.svg）和终端清单；红框标错，图下列未摆位号。网格每格 250 mil，左下为 A1。
局部放大：Windows 用 \`.\\wish.cmd place check --zoom "@C3:F4"\`，其他系统用 \`./wish place check --zoom "@C3:F4"\`；不带 --zoom 恢复整板图。
合法摆放自动编号，相同摆放沿用原编号。退回时把对应快照（例如 \`摆放历史/001.json\`）复制覆盖 \`placement.json\`，再运行 place check。
图和清单只说明现状，不代表评分结论，飞线短不等于一定好布。

try ${manual ? '检查你的走线' : '自动试布（1 个方案）'}并生成预览.svg 和 预览.png，不限次数。${guided ? '摆好后运行 route review start（多方案布线）从当前 placement.json 进入看图改线（最多 start 3 次；若又改了摆放必须重新 start，轮数清零），结束后运行 route review done --reason "<理由>"。文件参数只能是考场目录里的普通文件名，不接受路径和链接。' : ''}${manual ? '' : 'place try' + (guided ? '、route review start' : '') + ' 可能需要几分钟，请把命令超时设为 10 分钟（被中断的命令不计次数）。'}所有命令都会追加记录.jsonl，不得清空或绕过限制。

## 评分看什么

- 飞线短、交叉少，地网单列；去耦电容靠近对应电源脚，晶振和负载电容靠近单片机时钟脚。Type-C 插口向外，接口、拨动开关和排针靠板边。背面器件增加贴片成本，越少越好。还看分区、板框和机械规则。
- 按安全、电气、布通、美观的顺序比较。避免短路、间距错误和死头，争取全部布通。比较非地与地过孔、线长、弯数、T 形接头、斜段、短跳线换层和布线耗时；避免其他网络穿过晶振下方。地焊盘到地过孔不宜过远，每层地铜应连续、少孤岛和死铜。地铜为离线估算，实际以客户端铺铜为准。看具体错误和计数，lint 通过率只作参考。${guided ? '\n- 方式 C 评分输出两列：「同一摆放 + 默认布线」（与方式 A 同口径）和「改线后的最终版」（按最终提交的走线原样检查，不补线、不修线，且摆放必须与最终 placement.json 一致）。' : ''}
`;
}

const groupGuide = `
## 分组

以下用 Windows 命令，其他系统把 .\\wish.cmd 换成 ./wish。
1. 运行 .\\wish.cmd place group，读分组.md。待定未选择时不会自动摆。
2. 在当前目录写选择.json（如 {"位号":"候选主件位号"}，也可选“独立”，小组任选一员代表整组），运行 .\\wish.cmd place group --choose 选择.json。可累加，--reset 清空。
3. 先在 placement.json 摆主件，独立小组先摆一个件。没分组的件也要自己摆。
4. 运行 .\\wish.cmd place arrange。默认只补空位；加 --only 主件位号 限定一组，--redo 重摆小件，放不下保留原位。配合 --only 可加 --side top 或 --side bottom 重摆整组小件到指定面（直插件只能正面）；可用 --targets 目标.json 指定同网目标脚（如 {"C5":"U2.40"}）。检查没放下的清单和 placement.json.details.json。
5. 运行 .\\wish.cmd place check 或在看板上看。arrange 自带一次检查，不占 try 次数。
`;

function launchers(mode = 'A', grouped = false) {
  const cli = fileURLToPath(new URL('../../bin/wish.js',import.meta.url)).replaceAll('\\','/');
  const win = `node "${cli.replaceAll('%','%%')}"`;
  const unix = `exec node '${cli.replaceAll("'", "'\\''")}'`;
  const cmd = `@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "WISH_NO_CLIENT=1"
if "%~1"=="start" goto start_clock
${mode === 'C' ? 'if "%~1"=="route" goto do_route\n' : ''}if not "%~1"=="place" exit /b 2
${grouped ? `if "%~2"=="group" goto grouping
if "%~2"=="arrange" goto grouping
` : ''}if "%~2"=="check" goto check
if not "%~2"=="try" exit /b 2
if not [%3]==[] exit /b 2
${win} place try
exit /b %errorlevel%
:start_clock
if not [%2]==[] exit /b 2
${win} place start
exit /b %errorlevel%
:check
if [%3]==[] goto full
if not "%~3"=="--zoom" exit /b 2
if "%~4"=="" exit /b 2
if not [%5]==[] exit /b 2
set "zoom=%~4"
if not "%zoom:~0,1%"=="@" exit /b 2
${win} place check --zoom "%~4"
exit /b %errorlevel%
:full
${win} place check
exit /b %errorlevel%
${grouped ? `:grouping
${win} place _group %*
exit /b %errorlevel%
` : ''}${mode === 'C' ? `:do_route
if "%~2"=="review" goto run_route
if "%~2"=="plan-check" goto run_route
exit /b 2
:run_route
${win} place _route %*
exit /b %errorlevel%
` : ''}`;
  const sh = `#!/bin/sh
export WISH_NO_CLIENT=1
case "$1" in
  start) [ "$#" = 1 ] || exit 2; ${unix} place start ;;
  place)
${grouped ? `    case "$2" in group|arrange) ${unix} place _group "$@" ;; esac
` : ''}    if [ "$#" = 4 ] && [ "$2" = check ] && [ "$3" = --zoom ]; then
      case "$4" in @*) ${unix} place check --zoom "$4" ;; *) exit 2 ;; esac
    fi
    [ "$#" = 2 ] || exit 2
    case "$2" in check|try) ${unix} place "$2" ;; *) exit 2 ;; esac
    ;;
${mode === 'C' ? `  route)
    case "$2" in review|plan-check) ${unix} place _route "$@" ;; *) exit 2 ;; esac
    ;;
` : ''}  *) exit 2 ;;
esac
`;
  return { 'wish.cmd':cmd.replaceAll('\n','\r\n'), wish:sh };
}

export function pack(source, out, mode = 'A', holes = {}, grouped = false) {
  if (!['A','B','C'].includes(mode) || arguments.length > 5 || typeof grouped !== 'boolean' || !holes || typeof holes !== 'object' || Array.isArray(holes)) throw Error('只接受副本、输出目录、方式 A、B 或 C 和孔参数');
  const mounting = {};
  for (const [k,v] of Object.entries(holes)) {
    if (!['edge','drill','pad'].includes(k) || !Number.isFinite(v) || v <= 0) throw Error('孔参数须为正数（mm）');
    mounting[k] = mm2mil(v);
  }
  const dir = external(out);
  const data = material(openProject(source), mode, mounting);
  const files = {
    '任务说明.md': task(data) + (grouped ? groupGuide : ''),
    ...(grouped && { '原理图位置.json': json(data.positions) }),
    ...(mode === 'C' ? { '改线说明.md': routeGuide() } : {}),
    '器件.json': json(data.parts),
    '网络.json': json(data.nets),
    '板子.json': json(data.board),
    'placement.json': json(data.parts.map(p => ({ ref: p.位号, x: null, y: null, rot: null, side: null }))),
    ...launchers(mode, grouped)
  };
  if (mode === 'B') files['routes.json'] = json({ tracks: [], vias: [] });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, { flag: 'wx', mode:name === 'wish' ? 0o755 : 0o644 });
  return Object.keys(files);
}

export function load(dir) {
  const get = name => read(path.join(dir, name + '.json'));
  const parts = get('器件');
  if (fs.existsSync(path.join(dir,'design.json'))) {
    const locked = new Set((get('design').parts || []).filter(p => p.locked).map(p => p.id));
    for (const p of parts) if (locked.has(p.位号)) p.locked = true;
  }
  return { parts, nets: get('网络'), board: get('板子') };
}
