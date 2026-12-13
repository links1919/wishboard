import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { importProject } from '../import/index.js';
import { prepB5 } from '../../tools/bench-route.js';
import { previewSvg } from '../../tools/preview-svg.js';
import { external, inside, load, json, read } from './pack.js';
import { baseline } from './placement.js';
import { assemble, evaluate, summary } from './run.js';
import { measure } from './metrics.js';

function table(columns, timings) {
  const line = cells => '| '+cells.map(v => String(v ?? '—').replaceAll('|','\\|').replaceAll('\n',' ')).join(' | ')+' |';
  const lines = [line(['指标',...columns.map(c => c.name)]),line(Array(columns.length+1).fill('---'))];
  function row(key, values) {
    const first = values.find(v => v != null);
    if (typeof first === 'object' && key !== '未通') {
      for (const k of new Set(values.flatMap(v => Object.keys(v || {})))) {
        row(key+' '+(key === '地平面' ? `第${Number(k)+1}层` : k),values.map(v => v?.[k]));
      }
    } else lines.push(line([key,...values.map(v => Array.isArray(v) ? v.join('、') || '无' : v)]));
  }
  for (const k of Object.keys(columns[0].stats)) row(k,columns.map(c => c.stats[k]));
  lines.push(line(['布线耗时 (ms)',...timings.map((t,i) => t.布线毫秒 == null ? '—' : '见耗时.json 第'+(i+1)+'项')]));
  return lines.join('\n')+'\n\n长度单位 mil。地平面按 10 mil 格心四连通估算，忽略不足 400 mil² 的岛，以客户端为准。按能不能用（DRC 与布通）→ 电气 → 美观和代价逐级比较，不加权；lint 仅供参考。实测耗时另见耗时.json。\n';
}

// 只在考后加载。先验证所有答卷，再读参照板；报告绝不写回任何考场。
export function score(file, { pack, ref, out, name, others }) {
  const dir = external(out || path.resolve(pack)+'-评分');
  if (fs.existsSync(dir)) throw Error('评分需要新目录');
  const data = load(pack), base = baseline(data);
  const entries = [{ pack, placement:file, name }, ...(others ? read(others) : [])];
  const candidates = [];
  for (const e of entries) {
    if (inside(fs.realpathSync(e.pack),dir)) throw Error('报告不能写进考场');
    const d = load(e.pack), rows = read(e.placement);
    if (!['A','B'].includes(d.board.方式)) throw Error('未知作答方式');
    if (!isDeepStrictEqual(data,{ ...d, board: { ...d.board, 方式:data.board.方式 } })) throw Error('不是同一套题');
    const manual = d.board.方式 === 'B';
    if (!manual && !e.name && isDeepStrictEqual(rows,base)) continue;
    const ex = assemble(d,rows), label = e.name || `模型${candidates.length+1}`;
    candidates.push({ ex, label, routes: manual ? read(path.join(path.dirname(e.placement),'routes.json')) : undefined });
  }
  const columns = [], timings = [];
  fs.mkdirSync(path.dirname(dir),{ recursive:true });
  fs.mkdirSync(dir);
  const write = (file,text) => fs.writeFileSync(path.join(dir,file),text,{flag:'wx'});
  function add(name, result) {
    const id = String(columns.length+1).padStart(2,'0');
    const svg = id+'.svg';
    write(svg,previewSvg({ ...result,title:name }));
    write(id+'.txt',summary(result)+'\n');
    columns.push({ name, svg, stats:result.stats });
    timings.push({ name, 布线毫秒:result.report?.elapsed_ms ?? null });
  }
  if (ref) {
    const imp = importProject(ref,{ netlist:'pcb',allowNetlistDiff:true });
    const author = { design:prepB5(imp.design),geometry:imp.geometry };
    add('作者手工',{ ...author,...measure(author,data.parts) });
    add('作者摆放 + wish route',evaluate(author,data));
  }
  add('程序笨摆放',evaluate(assemble(data,base),data));
  for (const { ex,label,routes } of candidates) {
    if (routes !== undefined) add(label+' B 自布',evaluate(ex,data,routes));
    add(label+(routes === undefined ? ' A' : ' B')+' + wish route',evaluate(ex,data));
  }
  const md = table(columns,timings);
  write('对比.md',md); write('评分.json',json(columns)); write('耗时.json',json(timings));
  return md+'\n'+timings.map(t => `${t.name}：${t.布线毫秒 == null ? '—' : t.布线毫秒+' ms'}`).join('\n')+`\n输出：${dir}`;
}
