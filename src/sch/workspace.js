// 板目录里的 sch/：原理图各版、当前版和已确认版。版本只增不覆盖，退回就是换当前版。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { lockedSync, read, save } from '../util/atomic.js';
import { openProject } from '../import/index.js';
import { fromSchematic, recordSource } from '../stages/create.js';
import { progress } from '../stages/progress.js';
import { revise } from '../stages/revise.js';
import { applyEdits } from './edit.js';
import { blankProject } from './blank.js';
import { readSheet } from './sheet.js';
import { layout, renderSheet } from './render.js';
import { checkSheet } from './check.js';
import { marksOf } from './cli-view.js';

export const schOf = dir => path.join(dir,'sch');
const stateFile = dir => path.join(schOf(dir),'状态.json');
const original = dir => path.join(dir,'original.epro2');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const hasBoard = dir => fs.existsSync(path.join(dir,'进度.json'));
export const hasSheet = dir => fs.existsSync(stateFile(dir)) || fs.existsSync(original(dir));
export const stateOf = dir => read(stateFile(dir));

export function bytesOf(dir,v) {
  const st = stateOf(dir);
  if (!st?.版本.some(x=>x.v===v)) throw Error('没有这一版原理图'+(st ? '，现有 '+st.版本.map(x=>x.v).join('、') : ''));
  return fs.readFileSync(path.join(schOf(dir),v+'.epro2'));
}
function add(dir,st,bytes,{来自=null,说明='',谁='AI',did=[]}) {
  const v = 'v'+(1+Math.max(0,...st.版本.map(x=>+x.v.slice(1))));
  save(path.join(schOf(dir),v+'.epro2'),bytes);
  st.版本.push({v,来自,说明:String(说明).replace(/\s+/g,' ').trim().slice(0,300),谁,时间:Date.now(),did});
  st.当前 = v;
  return v;
}
const update = (dir,fn) => lockedSync(stateFile(dir),()=>{
  const st = stateOf(dir), out = fn(st);
  save(stateFile(dir),st);
  return out;
});

/** 新建空图。dir 须是新目录。 */
export function createSheet(dir,{name,wish=''}) {
  const bytes = blankProject({name});
  fs.mkdirSync(schOf(dir),{recursive:true,mode:0o700});
  const st = {名称:name,需求:wish,当前:null,已确认:null,版本:[]};
  add(dir,st,bytes,{说明:'空图',谁:'看板'});
  save(stateFile(dir),st);
}
/** 第一次打开已有的板，第一版取 original.epro2；板子在别处换过原理图时补一版。 */
export function openSheet(dir) {
  const now = hasBoard(dir) && fs.existsSync(original(dir)) ? fs.readFileSync(original(dir)) : null;
  if (!fs.existsSync(stateFile(dir))) {
    if (!now) throw Error('这块板没有原理图文件，请重新导入 .epro2');
    fs.mkdirSync(schOf(dir),{recursive:true,mode:0o700});
    const st = {名称:progress(dir).板名 || path.basename(dir),需求:'',当前:null,已确认:null,版本:[],底稿:sha(now)};
    st.已确认 = add(dir,st,now,{说明:'导入时的原理图',谁:'看板'});
    save(stateFile(dir),st);
  } else if (now && stateOf(dir).底稿!==sha(now)) update(dir,st=>{
    if (st.底稿===sha(now)) return;
    st.底稿 = sha(now);
    st.已确认 = add(dir,st,now,{来自:st.已确认,说明:'板子现在用的原理图',谁:'看板'});
  });
  return stateOf(dir);
}

/** 交一版，立即成为当前版。edits 是改图数组，或已经改好的 .epro2 内容。 */
export function propose(dir,edits,{from,note='',who='AI',page}={}) {
  const base = from || openSheet(dir).当前, before = bytesOf(dir,base);
  let bytes = edits, did = [];
  if (!Buffer.isBuffer(edits)) {
    if (!Array.isArray(edits) || !edits.length) throw Error('改图文件应是数组 [{"op":…}]，写法见 docs/schematic.md');
    const r = applyEdits(before,edits,{page});
    if (r.errors.length) throw Error('没有交成，图没变。先改这几处：\n'+r.errors.join('\n'));
    ({bytes,did} = r);
  }
  const found = checkAll(bytes);
  return {v:update(dir,st=>add(dir,st,bytes,{来自:base,说明:note,谁:who,did})),from:base,did,...found};
}
/** 摆放时换脚：板子已经跟着改好，这一版直接算已确认，用户在第 2 步连同摆放一起看。 */
export function swapVersion(dir,bytes,{说明,did}) {
  return update(dir,st=>{
    const v = add(dir,st,bytes,{来自:st.当前,说明,did});
    Object.assign(st,{已确认:v,底稿:sha(bytes)});
    return v;
  });
}
export function use(dir,v) {
  bytesOf(dir,v);
  update(dir,st=>{ st.当前=v; });
}

/** 所有页一起查。 */
export function checkAll(source) {
  const first = readSheet(source), more = first.pages.length>1;
  const out = {errors:[],advice:[],parts:0};
  for (const page of first.pages) {
    const sheet = page===first.page ? first : readSheet(source,{page}), r = checkSheet(sheet);
    out.parts += sheet.parts.length;
    for (const k of ['errors','advice']) out[k].push(...r[k].map(i=>({...i,text:(more ? page+'：' : '')+i.text,page})));
  }
  return out;
}
/** 给页面的一版：图、器件、检查，要比较时带着色和文字。 */
export function sheetView(dir,v,{against,page}={}) {
  const bytes = bytesOf(dir,v), sheet = readSheet(bytes,{page});
  let change, before;
  if (against && against!==v) {
    before = bytesOf(dir,against);
    const old = readSheet(before);
    if (old.pages.includes(sheet.page)) change = marksOf(readSheet(before,{page:sheet.page}),sheet);
  }
  const {svg} = renderSheet(bytes,{page:sheet.page,...(change && {mark:change.mark,before})});
  // 图纸右下角的标题栏，嘉立创模板都是这个大小。
  const frame = layout(openProject(bytes).docs,sheet.pageId).frames[0]?.box;
  return {v,against:change ? against : null,svg,page:sheet.page,pages:sheet.pages,...checkAll(bytes),
    title:frame && frame[2]-frame[0]>800 ? [frame[2]-670,frame[3]-190,frame[2],frame[3]] : null,
    diff:change ? change.diff.text : null,shown:sheet.parts.map(({ref,name,value,code,box})=>({ref,name,value,code,box})),
    nets:sheet.nets};
}

/** 在副本上试一次，得到“带到板子”的影响，不动原来的板。 */
export function previewRevise(dir,v) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(),'wish-sch-'));
  try {
    for (const name of fs.readdirSync(dir)) {
      if (['sch','ui'].includes(name) || /\.lock$|^\.改图-/.test(name)) continue;
      if (/^改图前-\d+$/.test(name)) fs.mkdirSync(path.join(copy,name));
      else fs.cpSync(path.join(dir,name),path.join(copy,name),{recursive:true,filter:f=>!f.endsWith('.lock')});
    }
    const {report,step,text} = revise(copy,bytesOf(dir,v));
    return {summary:report.概要,step,text:text.replace(/原理图第 \d+ 次修改已接到这块板上。/,'')};
  } finally { fs.rmSync(copy,{recursive:true,force:true}); }
}
/** 确认当前版：没有板子就建板，已有板子就把改动带过去。有错误时须 force。返回要去的步骤。 */
export function confirm(dir,{v,force=false}={}) {
  const st = openSheet(dir), now = v || st.当前;
  if (now!==st.当前) throw Error('当前版已经变成 '+st.当前+'，请看过再确认');
  const bytes = bytesOf(dir,now), {errors,parts} = checkAll(bytes);
  if (!parts) throw Error('原理图还是空的，画好再确认');
  if (errors.length && !force) return {errors};
  let out;
  if (hasBoard(dir)) {
    if (now===st.已确认) throw Error('板子用的就是这一版，没有改动要带过去');
    const {report,step,text} = revise(dir,bytes);
    out = {step,summary:report.概要,text,revised:true};
  } else {
    fromSchematic(dir,openProject(bytes),st.名称);
    save(original(dir),bytes);
    recordSource(dir,original(dir),bytes);
    out = {step:1,summary:'原理图 '+now+' 已确认'};
  }
  update(dir,s=>{ s.已确认=now; s.底稿=sha(fs.readFileSync(original(dir))); });
  return out;
}
