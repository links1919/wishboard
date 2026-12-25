// wish sch propose / status：AI 在看板的原理图页上交一版、看各版和用户要求。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../cli/args.js';
import { InputError } from '../lint/load.js';
import { parseJson } from '../util/json.js';
import { queue } from '../ui/events.js';
import { writePreviewFiles } from '../route/preview.js';
import { renderSheet } from './render.js';
import { bytesOf, checkAll, hasBoard, openSheet, propose, schOf } from './workspace.js';

const checks = r=>['错误 '+r.errors.length+' 条，提醒 '+r.advice.length+' 条',...r.errors.map(e=>'[错] '+e.text),...r.advice.map(e=>'[提醒] '+e.text)];
const time = at=>new Date(at).toLocaleString('sv-SE').slice(5,16);

export async function run(op,args,io) {
  const a = parseArgs(args,{values:op==='propose' ? ['board','file','from','note','page'] : ['board']});
  if (!a.board) throw new InputError('需要 --board <板目录>');
  const dir = path.resolve(a.board), st = openSheet(dir), file = v=>path.join(schOf(dir),v+'.epro2');
  if (op==='propose') {
    if (!a.file) throw new InputError('需要 --file 改图.json，写法见 docs/schematic.md');
    if (!fs.existsSync(a.file)) throw new InputError('找不到改图文件：'+a.file);
    const edits = /\.epro2$/i.test(a.file) ? fs.readFileSync(a.file) : parseJson(fs.readFileSync(a.file,'utf8'));
    const r = propose(dir,edits,{from:a.from,note:a.note,page:a.page});
    const image = writePreviewFiles(renderSheet(bytesOf(dir,r.v),{page:a.page}),path.join(schOf(dir),r.v));
    io.stdout(['已交 '+r.v+'（从 '+r.from+' 改），现在是当前版，页面会自动更新',...r.did.map(s=>'· '+s),...checks(r),
      '图：'+(image.pngPath || image.svgPath)+(image.pngPath ? '' : '（'+image.pngNote+'）'),
      '打开图看一遍，再决定要不要接着改。只看改动：sch view "'+file(r.v)+'" --before "'+file(r.from)+'" --out 对比'].join('\n'));
    return 0;
  }
  const asks = queue(path.join(schOf(dir),'ui')).list().filter(r=>r.status!=='withdraw'), r = checkAll(bytesOf(dir,st.当前));
  io.stdout([st.名称+' · '+(hasBoard(dir) ? '已有板子' : '还没有板子')+' · 当前 '+st.当前+' · 已确认 '+(st.已确认 || '无'),
    ...(st.需求 ? ['需求：'+st.需求] : []),'',
    ...st.版本.map(x=>[x.v+(x.v===st.当前 ? '（当前）' : ''),x.来自 && '从 '+x.来自,x.谁,time(x.时间),x.说明].filter(Boolean).join(' · ')),
    ...(asks.length ? ['','用户要求：',...asks.map(x=>(x.status==='request' ? '未处理 ' : '已领取 ')+x.summary)] : []),'',
    '当前版 '+r.parts+' 个器件，'+checks(r).join('\n'),'文件：'+file(st.当前)].join('\n'));
  return 0;
}
