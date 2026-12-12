import { mm2mil, round } from '../geom/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openProject, readSchematic, readPcb, buildProject } from '../import/index.js';
import { readAuthorRules } from '../import/build.js';
import { readFootprint } from '../import/footprint.js';
import { classify, PCB_RULE_DEFAULTS } from '../lint/context.js';
import { frame } from './placement.js';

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

function material(source, mode, mounting) {
  const project = openProject(source);
  // 先筛所有 PCB 文档（含历史计数），不解读有摆放或走线的板。
  const docs = project.docs.filter(d => d.docType === 'PCB');
  for (const doc of docs) {
    if (['COMPONENT','PAD_NET','VIA','LINE','POLY','REGION','POUR','TEARDROP'].some(k => doc.stats.byType[k])) {
      throw Error('只接受空 PCB 的原理图副本');
    }
  }
  const sch = readSchematic(project);
  if (!sch.parts.length) throw Error('原理图没有器件');
  const rules = { ...PCB_RULE_DEFAULTS };
  for (const doc of docs) {
    const pcb = readPcb({ docs: [doc] }, sch.lib);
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
      占位框: f.bbox, 焊盘: f.pads.map(q => ({ ...q, net: q.net ?? null, 类型: q.layer === 12 ? '直插' : '贴片' })) };
  });
  const { design: d, holes } = frame({mounting});
  return { parts, nets: [...nets.values()], board: { 方式: mode, 单位: 'mil', ...d.board, 圆角: d.meta.layout.board.cornerRadius,
    安装孔: holes, 孔参数: mounting, 建议板边距离: 40, 规则: rules } };
}

function task({ board: b, parts }) {
  const manual = b.方式 === 'B';
  return `# ${manual ? 'B. 摆放 + 自己布线' : 'A. 只摆放'}

把全部 ${parts.length} 个器件摆到板上，填写 placement.json。${manual ? '另填 routes.json，程序只检查、打分，不改你的走线；结束后组织者还会用 wish route 对同一摆放另算一列。' : '布线交给 wish route，不提交走线。'}
限时 60 分钟。只允许读写考场目录里的文件，不得查找、打开考场目录以外的任何文件。除答案外不要修改题目、模板结构或记录。

## 固定条件

作者要求：两层板；70 mm × 40 mm；圆角；M3 安装孔。
板框和四个安装孔不能动。圆角半径 3 mm。孔心（mil）：${b.安装孔.map(h => `(${h.at.join(', ')})`).join('、')}；钻孔直径 ${round(b.安装孔[0].drill)}，焊盘直径 ${round(b.安装孔[0].pad)}，两面禁布半径 ${round(b.安装孔[0].r)}（M3 螺丝加铜柱，不加垫片）。板子.json 中 at 为孔心，r 为禁布半径。两面声明铺地铜。晶振、非屏蔽电感占位框向外扩 20 mil，两面禁铺，禁止其他网络走线和过孔。

## 填写方法

- 全部长度用 mil（1 mil = 0.0254 mm）。从正面看，板框外接矩形左下角为原点，向右为 +X，向上为 +Y。每个位号 ref 恰好一项，x、y 为封装原点的板坐标，rot 为逆时针角度，只能填 0、90、180、270，side 填 top（正面）或 bottom（背面）。坐标按 0.001 mil 取整。背面先把局部 x 取负，再旋转、平移。
- 器件.json 的框为局部坐标 x1、y1 到 x2、y2，尺寸为宽、高。板子.json 的 width、height 为板宽、板高。焊盘 num 为编号，at 为相对坐标，width、height 为宽、高，net 为网络，layer 为层（1 正面、2 背面、12 通孔）。网络.json 按位号.引脚列连接。
- 纯贴片可放背面；含直插焊盘的器件只能放正面并占两面。同面占位框不能重叠，不能进入安装孔禁布圆。
- 焊盘和铜离板边（含圆角）至少 ${b.规则.edgeClearance} mil（edgeClearance）。器件本体不得出板，只有标明板边方向的接口和开关可沿该方向伸出直边。普通器件建议离板边至少 40 mil，边缘连接器、开关、排针和安装孔豁免这项建议。
- 器件.json 的板边方向是封装局部方向，按同样的镜像和旋转换到板坐标。推不出来时标为“未知”，不享受出板豁免。${parts.some(p => /SS-32/i.test(p.封装)) ? '拨动开关的板边侧按引脚排约定，拨杆实际伸出量未知。' : ''}
${manual ? `- routes.json 的 tracks 为走线数组，每条填 net（网络名）、layer（1 或 2）、width（正线宽）、points（至少两个 [x,y] 组成的折线）；vias 为通孔数组，每个填 net、at（[x,y]）、diameter（外径）、drill（孔径）。使用板坐标。板子.json 的 clearance、edgeClearance、minDrill、minRing 分别为铜间距、铜到板边、最小孔径、最小环宽；trackWidth 为默认线宽。电源线 27、地线 20 mil。\n` : ''}
## 可用命令

在考场目录运行：
- Windows：.\\wish.cmd place check 和 .\\wish.cmd place try
- 其他系统：./wish place check 和 ./wish place try

check 检查摆放，不限次数。try ${manual ? '检查你的走线' : '自动试布'}并生成预览.svg，最多 8 次，摆放不合法也计次。两条命令都会追加记录.jsonl，不得清空或绕过限制。

## 评分看什么

- 飞线短、交叉少，地网单列；去耦电容靠近对应电源脚，晶振和负载电容靠近单片机时钟脚。Type-C 插口向外，接口、拨动开关和排针靠板边。背面器件增加贴片成本，越少越好。还看分区、板框和机械规则。
- 按安全、电气、布通、美观的顺序比较。避免短路、间距错误和死头，争取全部布通。比较非地与地过孔、线长、弯数、T 形接头、斜段、短跳线换层和布线耗时；避免其他网络穿过晶振下方。地焊盘到地过孔不宜过远，每层地铜应连续、少孤岛和死铜。地铜为离线估算，实际以客户端铺铜为准。看具体错误和计数，lint 通过率只作参考。
`;
}

function launchers() {
  const cli = fileURLToPath(new URL('../../bin/wish.js',import.meta.url)).replaceAll('\\','/');
  const cmd = `@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "WISH_NO_CLIENT=1"
if not "%~1"=="place" exit /b 2
if not "%~3"=="" exit /b 2
if "%~2"=="check" goto check
if not "%~2"=="try" exit /b 2
node "${cli.replaceAll('%','%%')}" place try
exit /b %errorlevel%
:check
node "${cli.replaceAll('%','%%')}" place check
exit /b %errorlevel%
`;
  const sh = `#!/bin/sh
export WISH_NO_CLIENT=1
[ "$#" = 2 ] && [ "$1" = place ] || exit 2
case "$2" in check|try) exec node '${cli.replaceAll("'", "'\\''")}' place "$2" ;; *) exit 2 ;; esac
`;
  return { 'wish.cmd':cmd.replaceAll('\n','\r\n'), wish:sh };
}

export function pack(source, out, mode = 'A', holes = {}) {
  if (!['A','B'].includes(mode) || arguments.length > 4 || !holes || typeof holes !== 'object' || Array.isArray(holes)) throw Error('只接受副本、输出目录、方式 A 或 B 和孔参数');
  const mounting = {};
  for (const [k,v] of Object.entries(holes)) {
    if (!['edge','drill','pad'].includes(k) || !Number.isFinite(v) || v <= 0) throw Error('孔参数须为正数（mm）');
    mounting[k] = mm2mil(v);
  }
  const dir = external(out);
  const data = material(source, mode, mounting);
  const files = { '任务说明.md': task(data), '器件.json': json(data.parts), '网络.json': json(data.nets), '板子.json': json(data.board),
    'placement.json': json(data.parts.map(p => ({ ref: p.位号, x: null, y: null, rot: null, side: null }))), ...launchers() };
  if (mode === 'B') files['routes.json'] = json({ tracks: [], vias: [] });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, { flag: 'wx', mode:name === 'wish' ? 0o755 : 0o644 });
  return Object.keys(files);
}

export function load(dir) {
  const get = name => read(path.join(dir, name + '.json'));
  return { parts: get('器件'), nets: get('网络'), board: get('板子') };
}
