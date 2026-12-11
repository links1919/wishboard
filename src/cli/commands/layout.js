// 第 4～7 步的单独命令（调试、评审用；流水线里由 wish check 调用同样的函数）：
//   wish compose               spec.json + blocks.json → design.json、geometry.json、bom.json
//   wish expand                再加 floorplan.json（或板模板）→ 展开后的 design.json、geometry.json
//   wish drc-lite              离线铜间距预检
import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, readJson, displayPath } from '../../lint/load.js';
import { loadLibrary } from '../../blocks/load.js';
import { loadBoard } from '../../boards/index.js';
import { compose } from '../../compose/index.js';
import { expand } from '../../floorplan/expand.js';
import { checkFloorplan } from '../../floorplan/check.js';
import { runDrcLite, connectivity, DISCLAIMER } from '../../drc-lite/check.js';
import { formatIssues } from '../../pipeline/issues.js';
import { formatJson } from '../../util/json.js';

const writeJson = (dir, name, data) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), formatJson(data), 'utf8'); };

// ---------------------------------------------------------------- compose / expand
function composeInputs(a) {
  if (!a.spec || !a.blocks) throw new InputError('需要 --spec <spec.json> 和 --blocks <blocks.json>');
  const spec = readJson(a.spec, 'spec.json');
  const blocksDoc = readJson(a.blocks, 'blocks.json');
  const prev = a.design ? readJson(a.design, 'design.json') : null;
  const prevRefMap = prev && prev.meta && prev.meta.wishboard ? prev.meta.wishboard.refMap || null : null;
  const library = loadLibrary();
  const composed = compose({ spec, blocksDoc, library, prevRefMap });
  return { spec, blocksDoc, library, composed };
}

function composeCmd(argv, io) {
  const a = parseArgs(argv, { values: ['spec', 'blocks', 'design', 'out'], flags: [] });
  const { composed } = composeInputs(a);
  if (composed.issues.length) io.stdout(formatIssues(composed.issues));
  if (!composed.design) return 1;
  const out = a.out || '.';
  writeJson(out, 'design.json', composed.design);
  writeJson(out, 'geometry.json', composed.geometry);
  writeJson(out, 'bom.json', composed.bom);
  io.stdout([...composed.notes, `BOM：${composed.bom.compare.text}`, `已写入 ${displayPath(out)}/design.json、geometry.json、bom.json`].join('\n'));
  return 0;
}

function expandCmd(argv, io) {
  const a = parseArgs(argv, { values: ['spec', 'blocks', 'design', 'floorplan', 'routes', 'board', 'out', 'date'], flags: [] });
  const { spec, library, composed } = composeInputs(a);
  if (!composed.design) { io.stdout(formatIssues(composed.issues)); return 1; }
  let floorplan; let routes = null; let intent = null;
  if (a.board) {
    const b = loadBoard(a.board);
    ({ floorplan } = b); routes = b.routes; intent = b.intent;
  } else {
    if (!a.floorplan) throw new InputError('需要 --floorplan <floorplan.json>，或 --board <板 id>（L1 板模板）');
    floorplan = readJson(a.floorplan, 'floorplan.json');
  }
  if (a.routes) routes = readJson(a.routes, 'routes.json');
  const fp = checkFloorplan({ floorplan, composed, library, spec, boardId: a.board || null, routeBeauty: intent });
  if (fp.issues.length) io.stdout(formatIssues(fp.issues));
  if (fp.issues.some((i) => i.level === 'error')) return 1;
  const now = a.date ? new Date(`${a.date}T00:00:00Z`) : new Date();
  if (Number.isNaN(now.getTime())) throw new InputError(`--date 的格式是 YYYY-MM-DD，收到 ${a.date}`);
  const ex = expand({ composed, floorplan, routes, intent, library, spec, now });
  if (ex.issues.length) io.stdout(formatIssues(ex.issues));
  if (!ex.ok) return 1;
  const out = a.out || '.';
  writeJson(out, 'design.json', ex.design);
  writeJson(out, 'geometry.json', ex.geometry);
  const L = [...ex.notes];
  L.push(`块锚点：${Object.entries(ex.design.meta.wishboard.anchors).map(([k, v]) => `${k} (${v.join(', ')})`).join('；')}`);
  if (ex.pending.length) L.push(`待布线（块间未连通）：${ex.pending.map((n) => `${n.net}（${n.blocks.join(' ↔ ')}）`).join('、')}`);
  if (ex.broken.length) L.push(`块内断开（模板有错）：${ex.broken.map((n) => n.net).join('、')}`);
  L.push(`已写入 ${displayPath(out)}/design.json、geometry.json`);
  io.stdout(L.join('\n'));
  return ex.broken.length ? 1 : 0;
}

// ---------------------------------------------------------------- drc-lite
export function formatDrc(r, conn) {
  const L = [`drc-lite：${r.errors.length} 个错误，${r.warnings.length} 个警告（检查 ${r.counts.pads} 个焊盘、${r.counts.tracks} 段走线、${r.counts.vias} 个过孔；外接矩形相距小于间距、做了精确计算的 ${r.counts.pairsChecked} 对；间距 ${r.rules.clearance} mil，铜到板边 ${r.rules.edgeClearance} mil）`];
  L.push(`说明：${DISCLAIMER}`);
  for (const [code, n] of Object.entries(r.byCode)) L.push(`  ${code}：${n} 个`);
  for (const e of r.errors.slice(0, 40)) L.push(`  ✗ ${e.code} ${e.text}　@(${e.at.join(', ')})`);
  if (r.errors.length > 40) L.push(`  ……另有 ${r.errors.length - 40} 个，用 --json 查看全部`);
  for (const n of r.notes) L.push(`注：${n}`);
  if (conn) {
    L.push(`连通性：${conn.nets.length} 个网络，未连通 ${conn.unconnected.length} 个${conn.unconnected.length ? `：${conn.unconnected.join('、')}` : ''}`);
    for (const n of conn.notes) L.push(`注：${n}`);
  }
  return L.join('\n');
}

function drcCmd(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'geometry', 'work'], flags: ['json', 'no-connectivity'] });
  const dFile = a.design || (a.work && path.join(a.work, 'design.json'));
  const gFile = a.geometry || (a.work && path.join(a.work, 'geometry.json'));
  if (!dFile) throw new InputError('需要 --design <design.json>（建议同时给 --geometry），或 --work <工作目录>');
  const design = loadDesign(dFile);
  const geometry = gFile && fs.existsSync(gFile) ? loadGeometry(gFile) : null;
  const r = runDrcLite(design, geometry);
  const conn = a['no-connectivity'] ? null : connectivity(design, geometry);
  if (!geometry) r.notes.unshift('没有 geometry：焊盘无从得知，只检查走线和过孔');
  if (a.json) io.stdout(JSON.stringify({ ...r, connectivity: conn }, null, 2));
  else io.stdout(formatDrc(r, conn));
  return r.errors.length ? 1 : 0;
}

export const commands = [
  {
    name: 'compose', order: 8,
    summary: '工程合成（第 4 步的单独版）：spec.json + blocks.json → design.json（无布局）、geometry.json、bom.json',
    usage: ['node bin/wish.js compose --spec <spec.json> --blocks <blocks.json> [--design 旧 design.json] [--out 目录]'],
    options: ['--design 文件       沿用它的 meta.wishboard.refMap（位号不变）', '--out 目录          输出目录，默认当前目录'],
    examples: ['node bin/wish.js compose --spec cases/01-555-breathing-typec/golden/spec.json --blocks boards/555-breathing-typec/blocks.json --out work/compose-demo'],
    exit: '0；1 合成失败（第 3 步不通过、参数越界等）；2 输入错误',
    run: composeCmd
  },
  {
    name: 'expand', order: 8,
    summary: '平面布局展开（第 6 步的单独版）：合成后按 floorplan.json 或板模板展开成器件坐标、走线、过孔和安装孔',
    usage: ['node bin/wish.js expand --spec <spec.json> --blocks <blocks.json> (--floorplan <floorplan.json> | --board <板 id>) [--routes routes.json] [--out 目录]'],
    options: ['--board 板 id        用整板模板（L1）：floorplan、routes、layout-intent 都取自模板', '--routes 文件       合并块间走线（L3）', '--date YYYY-MM-DD   写进板丝印的日期（默认今天）', '--out 目录          输出目录，默认当前目录'],
    examples: ['node bin/wish.js expand --spec cases/01-555-breathing-typec/golden/spec.json --blocks boards/555-breathing-typec/blocks.json --floorplan boards/555-breathing-typec/floorplan.json --out work/expand-demo'],
    exit: '0；1 平面布局检查不通过或块内断开；2 输入错误',
    run: expandCmd
  },
  {
    name: 'drc-lite', order: 8,
    summary: '离线铜间距预检（几何近似，不替代官方 DRC 和客户端 DRC）+ 网络连通性',
    usage: ['node bin/wish.js drc-lite (--design <design.json> --geometry <geometry.json> | --work <工作目录>) [--json]'],
    options: ['--no-connectivity   不检查连通性', '--json              输出 JSON'],
    examples: ['node bin/wish.js drc-lite --design runs/2026-12-06_opus-5.5_555/design/design.json --geometry runs/2026-12-06_opus-5.5_555/design/geometry-v2.json'],
    notes: ['阈值取 design.json 的 pcb.rules（缺省用官方默认值）；最终以官方 DRC（D001～D014）和客户端 DRC 为准。'],
    exit: '0 没有间距错误；1 有间距错误；2 输入错误',
    run: drcCmd
  }
];
