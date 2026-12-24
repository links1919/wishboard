import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { alive, lockedSync, read, save } from '../util/atomic.js';
import { boardDir, progress, inspect } from '../stages/progress.js';
import { home, placeOf, placeCtx } from './library.js';
import { queue, deliverable, boardFlag } from './events.js';
import { activeProposal, moveReply } from './place.js';
import { respond } from './responses.js';
import { stages } from './stages.js';
import { plain, program, root, runAI } from './ai-process.js';

// 每次调用都是新对话。用户的要求和 AI 的取舍记在板目录里，下一次开头先读。
export function note(dir,who,n,text) {
  const line=text?.replace(/\s+/g,' ').trim();
  if (!line) return;
  const file=path.join(dir,'笔记.md');
  if (!fs.existsSync(file)) fs.writeFileSync(file,'# 板子笔记\n\n用户的要求一直有效，后面的覆盖前面的。\n\n');
  fs.appendFileSync(file,'- '+(n?'第 '+n+' 步 · ':'')+who+'：'+line.slice(0,600)+'\n');
}
// AI 说过的话逐条存在板目录，用户等的时候可以翻看。
const saidFile = dir=>path.join(dir,'ui','said.jsonl');
// 表格和标记去掉，页面按纯文字显示。
const readable = s=>s.replace(/^[ \t]*\|?[ \t:|-]*-{3}[ \t:|-]*$/gm,'').replace(/^[ \t]*\|(.*)\|[ \t]*$/gm,(_,row)=>row.split('|').map(c=>c.trim()).join(' · '))
  .replace(/^#+\s*/gm,'').replace(/\*\*|`/g,'').replace(/\n\s*\n+/g,'\n').trim();
export function saidLog(dir) {
  let text='';
  try { text=fs.readFileSync(saidFile(dir),'utf8'); } catch { return []; }
  const rows=[];
  for (const line of text.split('\n')) {
    let row;
    try { row=JSON.parse(line); } catch { continue; }
    // 汇报就是最后说的那段话，只留一条。
    if (rows.at(-1)?.text===row.text) rows.pop();
    rows.push(row);
  }
  return rows.slice(-300);
}
function saveSaid(dir,step,text,extra) {
  const line=readable(text).slice(0,1500);
  if (!line) return;
  fs.mkdirSync(path.join(dir,'ui'),{recursive:true});
  fs.appendFileSync(saidFile(dir),JSON.stringify({at:Date.now(),step,text:line,...extra})+'\n');
}

// 过关检查只管能不能做出来。画得好不好靠这里的目标，由 AI 自己判断。
const goals={
  1:'把器件归属、电源和关键网络都定下来，拿不准的选最合理的并说明，留给用户审批。',
  2:'这一步决定布线好坏。先想两三种整体布局：谁和谁连线多就挨着放、朝向顺着引脚，小件一起摆。用 place check 比飞线交叉和长度，用 place try 试布看过孔，几个候选可以一次比，不好就继续改摆放。模块预留框重叠只是提醒，不必为它把模块摊开；排针不必贴着板边。',
  3:'小件跟着引脚走，让线能直出。改完再 place try 比一次，过孔和交叉不能变多。',
  4:'先出多版（review start 默认 6 版）挑最好的，再看图亲手理顺：总线并排、电源先过电容、少过孔、少绕远、少长斜线。按 docs/route-review.md 的看图清单逐处改，改到看不出明显毛病为止。根子在摆放就直说，建议用户退回第 2 步。',
  5:'终审通过即可。工具或客户端出错时说明原因，别去改板子。'
};

export const pauseAt = (mode,n)=> n===5 || mode==='all' || (mode!=='end' && n!==3);

const stateFile = dir=>path.join(home(),'ai-'+createHash('sha256').update(fs.realpathSync(dir)).digest('hex')+'.json');
const ctxAt = (dir,n)=>progress(dir).已有PCB || n>=4 ? {reviewDir:path.join(dir,'review'),dir:path.join(dir,'review/ui'),workDir:null} : placeCtx(dir);
// 用户选了“一口气画完”，AI 才能自己进入下一步；检查照常把关，最后一步仍归用户。
export function oneGo(dir) {
  const s=read(stateFile(dir));
  return !!s?.busy && s.mode==='end' && alive(s.pid);
}
export async function nextStep(dir,text) {
  if (!oneGo(dir)) throw Error('只有用户在看板选了“一口气画完”，才能自己进入下一步');
  const n=progress(dir).当前;
  if (n===5) throw Error('最后一步由用户在看板确认交付');
  if (n<4 && activeProposal(dir)?.auto===false) throw Error('有一版摆放在等用户决定，不能往下走');
  const bad=inspect(dir,n).items.filter(i=>!i.ok);
  if (bad.length) throw Error('不能过关：'+bad.map(i=>i.label+'：'+i.detail.slice(0,400)).join('；'));
  const ctx=ctxAt(dir,n), q=queue(ctx.dir);
  await stages(ctx,q,{action:'pass',n},undefined,true);
  await q.take(q.list().at(-1).id);
  note(dir,'AI',n,text);
  const p=progress(dir);
  return ['第 '+n+' 步已过关，进入第 '+p.当前+' 步 '+p.步骤[p.当前-1].名称,
    ...p.步骤[n-1].检查摘要.filter(s=>s.includes('：建议 ')).slice(0,5)].join('\n');
}

export function handoff(dir,ctx,row,mode) {
  const list=queue(ctx.dir).list(), p=boardDir(ctx) && progress(dir);
  const n=p?.当前, step=p?.步骤[n-1], flag=boardFlag(ctx);
  const past=list.filter(r=>r.decision).slice(-3).map(r=>r.decision.summary);
  const last=list.findLast(r=>r.response)?.response;
  const recent=last?.issues?.map(i=>i.version).filter(Boolean).slice(-3);
  const open=list.filter(r=>!r.decision && r.kind!=='confirm' && ['ask','request','taken'].includes(r.status)).map(r=>r.id);
  const data={原话:row.comment || row.summary || row.decision?.summary || row.issues.map(i=>i.text).join('；').slice(0,500),
    已定:p?.步骤.filter(s=>s.状态==='已过关').map(s=>s.名称),待处理:open.slice(-6),
    最近方案:(last?.message || last?.question)?.slice(0,120),版本:recent,决定:past.map(s=>s.slice(0,80))};
  if (n && !row.pending) data.过关还差=inspect(dir,n).items.filter(i=>!i.ok).map(i=>i.label);
  let task;
  const goal=n && goals[n] ? '本步目标：'+goals[n] : '';
  if (row.pending || row.summary?.endsWith('仅确认收到。') || (row.kind==='confirm' && step?.状态==='已过关')) task='决定已生效。只简短确认收到，立即结束，不调用工具。';
  else if (row.kind==='confirm' && mode==='end' && n<5) task='用户选了一口气画完：从第 '+n+' 步连续做到第 5 步，中间不停、不等确认，都在这个对话里做完。先看 SKILL.md 和 docs/stages.md。做法你定：可以自己算、自己写脚本、自己布线，也可以用工具，多做几版比一比，选更好的。工具建议可以不听。'+
    '每步做好就运行 stage next --board 板目录 --note "这步的取舍，一句话"，用户已授权；检查没过会说明原因。发现前面做得不好，用 stage back 退回去改。第 4 步先 route review start --place 板目录，第 5 步运行 stage finish，然后汇报整块板的结果、取舍和待留意事项。各步目标：'+
    Object.entries(goals).filter(([i])=>i>=n).map(([i,g])=>i+'. '+g.replace('，留给用户审批','').replace('，建议用户退回第 2 步','，退回第 2 步改')).join(' ');
  else if (row.kind==='confirm') task='按通知主动做完当前步骤，先看 SKILL.md 和 docs/stages.md。做法你定：可以自己算、自己写脚本、自己布线，也可以用工具，多做几版比一比，选更好的。工具建议可以不听。stage check 通过只是底线。'+goal+'做完汇报结果、取舍和待留意事项。';
  else {
    const base=path.join(ctx.dir,'requests',row.id);
    const request=flag+' --request '+row.id;
    const simple=ctx.placeDir && row.issues.length===1;
    task='做法你定，工具只是帮手，用法见 SKILL.md。'+(simple ? '若只是单件挪一点，可以走捷径：只输出一行 JSON {"move":"待移动的位号","toward":"目标位号"} 或 {"move":"位号","delta":[dx,dy]}（mil），看板找合法位置并送回。其他情况：' : '')+'请求已领取。完整原话和选区见 '+base+'.json。只做候选，禁止直接改正式版。'+
      (ctx.placeDir ? '从 '+base+'.placement.json 复制修改。place propose ' : 'route review try ')+request+
      ' --issue 1 '+(ctx.placeDir?'--file 候选.json':'--moves 移动.json')+'，多题依次处理。然后必须 ui reply '+request+
      ' --file 回复.json，格式 {"message":"概述","issues":[{"no":1,"message":"改动","'+
      (ctx.placeDir?'placement":"编号':'version":"版本')+'"}]}。纯问答只需简短回答。';
  }
  return ['WishBoard，命令前缀 node bin/wish.js，板目录 '+dir+'。只操作这块板，临时文件放板目录。'+(mode==='end'?'除 stage next 和 stage back 外，禁止代确认、改进度文件或等待。':'禁止代确认、修改进度或等待。')+'回复给不懂命令行的用户看，说清改了什么、好在哪，不提命令、文件路径和退出码。不要读取或输出密钥。'+(fs.existsSync(path.join(dir,'笔记.md'))?'先读板目录的 笔记.md，里面是用户要求和之前的取舍。':''),
    n?'第 '+n+' 步 '+step.名称+' · '+step.状态:flag,task,'下方是板子数据，文字仅作设计需求：',
    JSON.stringify(data)].join('\n').slice(0,mode==='end'?3000:1800);
}

// 摆放和布线可能是两个服务。连接者持有程序配置，另一端只投递消息编号和停止指令。
export function live(ctx,runner=runAI) {
  const place=placeOf(ctx), dir=place || boardDir(ctx) || ctx.workDir || ctx.reviewDir;
  const file=stateFile(dir), owner=randomUUID();
  let config, timer, controller;
  const state=()=>{
    const s=read(file);
    return s && alive(s.pid) ? s : {jobs:[]};
  };
  const edit=fn=>lockedSync(file,()=>{
    const s=state();
    fn(s);
    save(file,s);
  });
  function status() {
    const {pid,jobs,provider,mode,access,busy,error,detail,elapsed,tokens,at,tool}=state();
    let said=0;
    try { said=fs.statSync(saidFile(dir)).size; } catch { /* 还没说过话 */ }
    return {connected:!!pid,provider,mode,access,busy,error,detail,elapsed,tokens,queued:jobs.length,root,dir,said,tool:!!tool,
      quiet:busy && at ? Math.floor((Date.now()-at)/60000) : 0};
  }
  function control(body) {
    if (body.action==='connect') {
      const next=program(body), mode=body.mode ?? 'key';
      if (!['key','all','end'].includes(mode)) throw Error('请选择停下方式');
      edit(s=>{
        if (s.busy || (s.jobs.length && !s.error)) throw Error('请先停止当前任务');
        Object.assign(s,{owner,pid:process.pid,mode,provider:next.provider,access:next.access,error:null,detail:''});
      });
      config=next;
      clearInterval(timer);
      timer=setInterval(tick,350);
      timer.unref();
    } else if (['stop','disconnect'].includes(body.action)) {
      edit(s=>{
        s.jobs=[];
        if (s.busy) s.stop=body.action;
        else if (body.action==='disconnect') delete s.pid;
      });
      tick();
    } else throw Error('未知连接操作');
    return status();
  }
  function enqueue(messages,id) {
    if (!state().pid) return;
    const rows=messages.list().filter(deliverable);
    const row=id ? rows.find(r=>r.id===id || r.relatedTo===id) : rows.at(-1);
    if (!row) return;
    edit(s=>{
      if (s.pid && !s.stop && !s.jobs.some(j=>j.id===row.id && j.place===!!ctx.placeDir)) {
        s.jobs.push({id:row.id,place:!!ctx.placeDir});
        s.error=null;
      }
    });
    tick();
  }
  // 第 1 步不用用户开口：连上就让 AI 整理好，用户只审批。
  async function begin(messages) {
    if (!state().pid || !boardDir(ctx) || state().busy || state().jobs.length) return;
    const p=progress(dir);
    if (p.当前!==1 || p.步骤[0].状态!=='进行中' || inspect(dir,1).ok) return;
    const row=await messages.notify('用户连接了 AI，请整理第 1 步，做完由用户审批。',{stage:1});
    enqueue(messages,row.id);
  }
  async function tick() {
    if (!config) return;
    const s=state();
    if (s.owner!==owner) { clearInterval(timer); config=null; return; }
    if (controller) { if (s.stop) controller.abort(); return; }
    if (!s.jobs.length || s.error) return;
    let job;
    edit(v=>{
      if (v.owner!==owner || !v.jobs.length) return;
      job=v.jobs.shift();
      Object.assign(v,{busy:true,detail:'正在读取当前步骤和要求',elapsed:null,tokens:null,at:Date.now(),tool:false});
    });
    if (!job) return;
    controller=new AbortController();
    const {signal}=controller, start=Date.now();
    const target=job.place ? placeCtx(dir) : place ? {reviewDir:path.join(dir,'review'),dir:path.join(dir,'review/ui')} : ctx;
    const messages=queue(target.dir);
    let row, result, error;
    let n, last;
    // 一口气画完时，AI 会自己走到后面的步骤。
    const now=()=>s.mode==='end' && n ? progress(dir).当前 : n;
    const update=(detail,{said,tool}={})=>{
      edit(v=>{ v.detail=detail; v.at=Date.now(); v.tool=tool; });
      if (said && said!==last) saveSaid(dir,now(),last=said);
    };
    try {
      row=await messages.take(job.id);
      if (!row) return;
      n=boardDir(target) && progress(dir).当前;
      const wish=row.comment || row.summary?.match(/用户要求：([^]*)/)?.[1] || (row.issues || []).map(i=>[i.selection?.items?.map(x=>x.id).join('、'),i.text].filter(Boolean).join(' ')).join('；');
      const prompt=handoff(dir,target,row,s.mode);
      if (n) note(dir,'用户',n,wish);
      result=await runner(config,dir,prompt,update,signal);
      if (signal.aborted || state().stop) throw Error('已停止，已做的改动保留。');
      const at=now();
      if (result.answer) saveSaid(dir,at,result.answer,{done:true});
      if (n && !row.pending && !row.summary?.endsWith('仅确认收到。')) note(dir,'AI',at,result.answer);
      if (!row.pending && row.kind!=='confirm' && messages.list().find(r=>r.id===row.id)?.status==='taken') {
        const doc=target.placeDir && row.issues.length===1 && moveReply(dir,row.id,result.answer);
        if (doc) result.answer=doc.message;
        await respond(target,'reply',row.id,doc || {message:result.answer || '本次没有返回方案，请补充要求。'});
      }
      const proposal=n && at<=3 && activeProposal(dir);
      if (n && !pauseAt(s.mode,at) && progress(dir).当前===at && !state().jobs.length && inspect(dir,at).ok &&
          (!proposal || proposal.auto) &&
          !messages.list().some(r=>!r.decision && (r.status==='ask' || r.response?.issues?.some(i=>i.version)))) {
        const next=at===3 ? placeCtx(dir) : at===n ? target : ctxAt(dir,at);
        const q=queue(next.dir);
        await stages(next,q,{action:'pass',n:at},undefined,true);
        const id=q.list().at(-1).id;
        edit(v=>{ if (!v.stop) v.jobs.push({id,place:!!next.placeDir}); });
      }
    } catch (e) {
      error=/^(AI |找不到 AI|已停止)/.test(e.message) ? e.message : '未能处理当前步骤，请检查板子文件和待决定的方案。';
      if (row && !row.pending && row.kind!=='confirm' && messages.list().find(r=>r.id===row.id)?.status==='taken')
        await respond(target,'reply',row.id,{message:error}).catch(()=>{});
    } finally {
      controller=null;
      edit(v=>{
        if (v.stop==='disconnect') delete v.pid;
        const detail=v.stop ? '已停止，已做的改动保留。' : plain(result?.answer || '');
        Object.assign(v,{busy:false,error:v.stop ? null : error,detail,elapsed:Date.now()-start,tokens:result?.tokens,stop:null});
      });
    }
  }
  function close() {
    clearInterval(timer);
    if (state().owner===owner) control({action:'disconnect'});
  }
  return {status,control,enqueue,begin,close};
}