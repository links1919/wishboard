import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { importProject } from '../import/index.js';
import { prepB5 } from '../../tools/bench-route.js';
import { previewSvg } from '../../tools/preview-svg.js';
import { external, inside, load, json, read } from './pack.js';
import { baseline } from './placement.js';
import { assemble, evaluate, summary, resolveExamVariants } from './run.js';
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
  return lines.join('\n')+'\n\n长度单位 mil。地平面按 10 mil 格心四连通估算，忽略不足 400 mil² 的岛，以客户端为准。按能不能用（DRC 与布通）→ 电气（含电源穿脚 WL-RTE-019）→ 整齐（短跳线、斜线超出总长）→ 代价（非地过孔、非地线长和弯折）逐级比较，不加权；lint 仅供参考。实测耗时另见耗时.json。\n';
}

function loadModeCFinal(placementFile, ex) {
  const examDir = path.dirname(path.resolve(placementFile));
  const reviewDir = path.join(examDir, 'review');
  const revFile = path.join(reviewDir, 'review.json');
  const finalFile = path.join(reviewDir, 'final.json');
  if (!fs.existsSync(revFile)) throw Error('方式 C 缺少 review/review.json：请先运行 route review start 与 route review done');
  const rev = read(revFile);
  if (!rev.done) throw Error('方式 C 尚未执行 route review done，无法评分');
  if (!fs.existsSync(finalFile)) throw Error('方式 C 缺少 review/final.json');
  const placeSha = createHash('sha256').update(fs.readFileSync(placementFile)).digest('hex');
  if (!rev.exam || rev.exam.placementSha256 !== placeSha) {
    throw Error('方式 C 最终版与当前 placement.json 的摆放不一致：改了摆放后必须重新运行 route review start');
  }
  const finalDesign = read(finalFile);
  const placeMatches = isDeepStrictEqual(finalDesign.pcb?.place || {}, ex.design.pcb?.place || {})
    && isDeepStrictEqual(finalDesign.meta?.wishboard?.bottomParts || {}, ex.design.meta?.wishboard?.bottomParts || {});
  if (!placeMatches) {
    throw Error('方式 C final.json 内的器件摆放与 placement.json 不一致，评分拒绝');
  }
  return {
    routes: {
      tracks: finalDesign.pcb?.tracks || [],
      vias: finalDesign.pcb?.vias || [],
      teardrops: finalDesign.meta?.layout?.teardrops
    },
    worseNotice: rev.finalWorseNotice || null,
    finalVersion: rev.finalVersion || rev.current
  };
}

// 只在考后加载。先验证所有答卷，再读参照板；报告绝不写回任何考场。
export function score(file, { pack, ref, out, name, others, variants }) {
  const dir = external(out || path.resolve(pack)+'-评分');
  if (fs.existsSync(dir)) throw Error('评分需要新目录');
  const examVariants = resolveExamVariants(variants);
  const vTag = `${examVariants}方案`;
  const data = load(pack), base = baseline(data);
  const entries = [{ pack, placement:file, name }, ...(others ? read(others) : [])];
  const candidates = [];
  for (const e of entries) {
    if (inside(fs.realpathSync(e.pack),dir)) throw Error('报告不能写进考场');
    const d = load(e.pack), rows = read(e.placement);
    if (!['A','B','C'].includes(d.board.方式)) throw Error('未知作答方式');
    if (!isDeepStrictEqual(data,{ ...d, board: { ...d.board, 方式:data.board.方式 } })) throw Error('不是同一套题');
    const mode = d.board.方式;
    if (mode === 'A' && !e.name && isDeepStrictEqual(rows,base)) continue;
    const ex = assemble(d,rows), label = e.name || `模型${candidates.length+1}`;
    if (mode === 'B') {
      candidates.push({ mode, ex, label, routes: read(path.join(path.dirname(e.placement),'routes.json')) });
    } else if (mode === 'C') {
      const cFinal = loadModeCFinal(e.placement, ex);
      candidates.push({ mode, ex, label, routes: cFinal.routes, worseNotice: cFinal.worseNotice });
    } else {
      candidates.push({ mode, ex, label, routes: undefined });
    }
  }
  const columns = [], timings = [];
  fs.mkdirSync(path.dirname(dir),{ recursive:true });
  fs.mkdirSync(dir);
  const write = (file,text) => fs.writeFileSync(path.join(dir,file),text,{flag:'wx'});
  function add(colName, result, extraHead = null) {
    const id = String(columns.length+1).padStart(2,'0');
    const svg = id+'.svg';
    write(svg,previewSvg({ ...result,title:colName }));
    const body = summary(result);
    write(id+'.txt',(extraHead ? extraHead+'\n' : '')+body+'\n');
    columns.push({ name:colName, svg, stats:result.stats });
    timings.push({ name:colName, 布线毫秒:result.report?.elapsed_ms ?? null });
  }
  if (ref) {
    const imp = importProject(ref,{ netlist:'pcb',allowNetlistDiff:true });
    const author = { design:prepB5(imp.design),geometry:imp.geometry };
    add('作者手工',{ ...author,...measure(author,data.parts) });
    add(`作者摆放 + wish route（${vTag}）`,evaluate(author,data,undefined,{ variants: examVariants }));
  }
  add(`程序笨摆放（${vTag}）`,evaluate(assemble(data,base),data,undefined,{ variants: examVariants }));
  for (const { mode,ex,label,routes,worseNotice } of candidates) {
    if (mode === 'B') {
      add(`${label} B 自布`,evaluate(ex,data,routes));
      add(`${label} B + wish route（${vTag}）`,evaluate(ex,data,undefined,{ variants: examVariants }));
    } else if (mode === 'C') {
      // 方式 C 两列：1. 同一摆放 + 默认布线（= 方式 A 成绩）；2. 改线后的最终版（原样检查）
      add(`${label} 同一摆放 + 默认布线（${vTag}）`,evaluate(ex,data,undefined,{ variants: examVariants }));
      add(`${label} 改线后的最终版`,evaluate(ex,data,routes),worseNotice);
    } else {
      add(`${label} A + wish route（${vTag}）`,evaluate(ex,data,undefined,{ variants: examVariants }));
    }
  }
  const md = table(columns,timings);
  write('对比.md',md); write('评分.json',json(columns)); write('耗时.json',json(timings));
  return md+'\n'+timings.map(t => `${t.name}：${t.布线毫秒 == null ? '—' : t.布线毫秒+' ms'}`).join('\n')+`\n输出：${dir}`;
}
