import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { previewSvg } from '../../tools/preview-svg.js';
import { routeDesign } from '../route/router.js';
import { formatFailure } from '../route/report.js';
import { buildContext } from '../lint/context.js';
import { load, read } from './pack.js';
import { check, frame } from './placement.js';
import { measure, wires } from './metrics.js';

export function assemble(data, rows) {
  const errors = check(data, rows);
  if (errors.length) throw Error(errors.join('\n'));
  return frame(data, rows);
}

export function evaluate({ design, geometry }, data, routes = undefined) {
  let report;
  if (routes === undefined) {
    ({ design, report } = routeDesign(design, geometry, { stripTracks: true, stitch: true, context: 'standalone', explainFailures: true }));
  } else {
    const nets = new Set(data.nets.map(n => n.网络));
    const xy = a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite);
    const positive = v => Number.isFinite(v) && v > 0;
    if (!Array.isArray(routes?.tracks) || !Array.isArray(routes.vias)) throw Error('需要 tracks、vias 数组');
    routes.tracks.forEach((t,i) => {
      if (!nets.has(t?.net) || ![1,2].includes(t.layer) || !positive(t.width) || !Array.isArray(t.points) || t.points.length < 2 || !t.points.every(xy)) throw Error(`tracks[${i}] 走线格式错误`);
    });
    routes.vias.forEach((v,i) => {
      if (!nets.has(v?.net) || !xy(v.at) || !positive(v.diameter) || !positive(v.drill)) throw Error(`vias[${i}] 过孔格式错误`);
    });
    design = { ...design, pcb: { ...design.pcb, mode: 'routed', tracks: routes.tracks, vias: routes.vias } };
  }
  return { design, geometry, report, ...measure({design,geometry},data.parts) };
}

export function summary({ stats: s, report, dead, drc, opens, failures }) {
  const lines = [`布通 ${s.布通}，非地过孔 ${s.非地过孔}，非地线长 ${s.非地线长} mil，DRC 错误 ${s.DRC错误}，死头 ${s.死头}，lint ${s.lint}`];
  for (const n of opens) lines.push(`${n.net} 断开：${n.islands.map(a => a.join('、')).join(' / ')}`);
  for (const f of report?.failures || []) {
    lines.push(...formatFailure(f).filter(l => !l.includes('可选的修改') && !/^    /.test(l)));
    if (f.explain) lines.push(`  --explain：实际线长 ${f.explain.actual.length_mil} mil`);
  }
  for (const e of drc) lines.push(`${/^DL-0[1-4]$/.test(e.code) ? e.distance <= 0 ? '短路' : '间距不足' : e.code} ${e.text} @ ${e.at || ''}`);
  for (const d of dead) lines.push(`死头 ${d.net} 第 ${d.layer} 层 @ ${d.at}`);
  for (const x of failures) lines.push(`${x.id} ${x.title}`);
  return lines.join('\n');
}

export function attempt(dir, cmd) {
  const file = path.join(dir,'placement.json'), log = path.join(dir,'记录.jsonl');
  const entry = { 时间: new Date().toISOString(), 命令: cmd, SHA256: null };
  // 不通过考生创建的链接向考场外写文件。
  for (const f of [file,log,...['器件.json','板子.json','网络.json','routes.json','预览.svg'].map(n => path.join(dir,n))]) {
    const stat = fs.lstatSync(f,{ throwIfNoEntry:false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('考场只接受独立普通文件');
  }
  const lock = log+'.lock';
  fs.closeSync(fs.openSync(lock,'wx'));
  try {
    const raw = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (raw) entry.SHA256 = createHash('sha256').update(raw).digest('hex');
    if (cmd === 'try' && fs.existsSync(log)) {
      const used = fs.readFileSync(log,'utf8').split('\n').filter(l => l && JSON.parse(l).命令 === 'try').length;
      if (used >= 8) throw Error('try 最多 8 次，已用完');
    }
    if (!raw) throw Error('缺少 placement.json');
    const data = load(dir), ex = assemble(data, JSON.parse(raw.toString().replace(/^\uFEFF/,'')));
    if (cmd === 'check') {
      const s = entry.指标 = wires(buildContext(ex));
      return `合法，飞线总长 ${(s.非地飞线+s.地飞线).toFixed(2)} mil（非地 ${s.非地飞线}，地 ${s.地飞线}），背面器件 ${s.背面器件}`;
    }
    const result = evaluate(ex,data,data.board.方式 === 'B' ? read(path.join(dir,'routes.json')) : undefined);
    entry.指标 = result.stats;
    fs.writeFileSync(path.join(dir,'预览.svg'),previewSvg(result));
    return summary(result);
  } catch (e) {
    entry.错误 = e.message;
    throw e;
  } finally {
    try { fs.appendFileSync(log,JSON.stringify(entry)+'\n'); } finally { fs.unlinkSync(lock); }
  }
}
