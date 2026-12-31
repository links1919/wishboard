import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { alive, lockedSync, read, save } from '../util/atomic.js';
import { boardDir, progress, inspect } from '../stages/progress.js';
import { home, savedAI, placeOf, placeCtx, remember, schCtx } from './library.js';
import { goOn } from './sch.js';
import { bytesOf, checkAll, hasBoard, stateOf } from '../sch/workspace.js';
import { queue, deliverable, boardFlag, userMessage } from './events.js';
import { activeProposal, moveReply } from './place.js';
import { respond } from './responses.js';
import { stages } from './stages.js';
import { plain, program, root, runAI } from './ai-process.js';

// 每次调用都是新对话。用户的要求和 AI 的取舍记在板目录里，下一次开头先读。
export function note(dir,who,n,text) {
  const line=text?.replace(/\s+/g,' ').trim();
  if (!line) return;
  const most=who==='用户' ? 4000 : 600; // 用户的要求一个字都不能丢，AI 的取舍记个大概
  const file=path.join(dir,'笔记.md');
  if (!fs.existsSync(file)) fs.writeFileSync(file,'# 板子笔记\n\n用户的要求一直有效，后面的覆盖前面的。\n\n');
  fs.appendFileSync(file,'- '+(n?'第 '+n+' 步 · ':n===0?'原理图 · ':'')+who+'：'+(line.length>most ? line.slice(0,most)+'…' : line)+'\n');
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
    if (!row.user && !rows.at(-1)?.user && rows.at(-1)?.text===row.text) rows.pop();
    rows.push(row);
  }
  return rows.slice(-300);
}
export function saveSaid(dir,step,text,extra) {
  const line=(extra?.user ? text : readable(text)).slice(0,8000);
  if (!line) return;
  fs.mkdirSync(path.join(dir,'ui'),{recursive:true});
  fs.appendFileSync(saidFile(dir),JSON.stringify({at:Date.now(),step,text:line,...extra})+'\n');
}

// 每一轮用了多久、多少 token，页面上能看到整块板的累计。
const spentFile = dir=>path.join(dir,'ui','用量.jsonl');
function saveSpent(dir,row) {
  try { fs.mkdirSync(path.join(dir,'ui'),{recursive:true}); fs.appendFileSync(spentFile(dir),JSON.stringify(row)+'\n'); } catch { /* 只是记账，记不上不影响画板 */ }
}
const spentSeen=new Map();
export function spent(dir) {
  const file=spentFile(dir), size=fs.statSync(file,{throwIfNoEntry:false})?.size;
  if (!size) return null;
  if (spentSeen.get(file)?.size!==size) {
    const rounds=fs.readFileSync(file,'utf8').split('\n').flatMap(l=>{ try { return [JSON.parse(l)]; } catch { return []; } });
    const sum=k=>rounds.reduce((s,r)=>s+(r[k]||0),0);
    spentSeen.set(file,{size,value:{ms:sum('ms'),tokens:sum('tokens'),unknown:rounds.filter(r=>r.tokens==null).length,rounds:rounds.slice(-40)}});
  }
  return spentSeen.get(file).value;
}

// 过关检查只管能不能做出来。画得好不好靠这里的目标，由 AI 自己判断。
const goals={
  0:'画出能用、好懂、好焊的原理图。先想清功能、电源、时钟和复位、接口、保护、去耦，拿不准的参数查资料、算一下并写明依据，不要编。按信号流分区，从左到右，电源在上、地在下；线少交叉，远的用网络标签。每个芯片电源脚旁边有去耦，不用的引脚打不连接标记。同一颗芯片里能互换的脚（扫描输出、普通 IO、排阻）写进 sch/可换脚.json，摆放时再定谁接谁；USB、时钟、下载、复位这些固定的别写。',
  1:'把器件归属、电源和关键网络都定下来，拿不准的选最合理的并说明，留给用户审批。',
  2:'这一步决定布线好坏。先想两三种整体布局：谁和谁连线多就挨着放、朝向顺着引脚，小件一起摆。用 place check 比飞线交叉和长度，用 place try 试布看过孔，几个候选可以一次比。每轮比交叉、过孔、绕线和用户的要求：交叉或过孔还在降就接着改，不是合格就停；都不再降，最多再试一轮就停，交最好的一版。模块预留框重叠只是提醒，不必为它把模块摊开；排针不必贴着板边。',
  3:'小件跟着引脚走，让线能直出。改完再 place try 比一次，过孔和交叉不能变多。',
  4:'先出多版（review start 默认 6 版）挑最好的，再看图亲手理顺：总线并排、电源先过电容、少过孔、少绕远、少长斜线。按 docs/route-review.md 的看图清单逐处改，每轮比过孔、绕线、整齐和用户的要求：过孔还在降就接着改，不是合格就停；不再降，最多再试一轮理顺斜线和拐弯就停，交最好的一版。报错、没接上的地、用户的要求要改完，不算在内。根子在摆放就直说，建议用户退回第 2 步。',
  5:'终审通过即可。工具或客户端出错时说明原因，别去改板子。没有客户端时结论是“嘉立创正式检查没做”，照实告诉用户下单前要自己查，不能说成通过。'
};

// 默认（end）一口气画完，只在交付停。key 在原理图和摆放也停，all 每步都停。
// 不停的步骤在同一个对话里连着做，不用每步重新读一遍。
// 已有 PCB 的板没有摆放这一步，key 在看懂电路后停。
export const pauseAt = (mode,n,made)=> n===5 || mode==='all' || (mode!=='end' && (n===2 || !!made && n===1));
const lastOf = (mode,n,made)=>{ while (!pauseAt(mode,n,made)) n++; return n; };

const stateFile = dir=>path.join(home(),'ai-'+createHash('sha256').update(fs.realpathSync(dir)).digest('hex')+'.json');
const ctxAt = (dir,n)=>progress(dir).已有PCB || n>=4 ? {reviewDir:path.join(dir,'review'),dir:path.join(dir,'review/ui'),workDir:null} : placeCtx(dir);
const running = dir=>{ const s=read(stateFile(dir)); return s?.busy && alive(s.pid) ? s : null; };

function inboxQueue(dir,job) {
  if (!['','ui',path.join('sch','ui'),path.join('review','ui')].includes(job.folder)) throw Error('无效的留言目录');
  return queue(path.join(dir,job.folder));
}
// 先锁消息，再在状态锁内核对轮次。并行命令只有一个能领到。
export async function inbox(show) {
  const {WISHBOARD_AI_BOARD:dir,WISHBOARD_AI_TURN:turn}=process.env;
  if (!dir || !turn || !path.isAbsolute(dir) || !fs.existsSync(dir) || typeof show!=='function') return false;
  const file=stateFile(dir);
  const current=s=>s?.busy && !s.stop && s.turn===turn && alive(s.pid);
  const s=read(file);
  if (!current(s)) return false;
  let sent=false;
  for (const job of s.jobs) {
    if (job.folder==null) continue;
    await inboxQueue(dir,job).write((rows,append)=>{
      const row=rows.find(r=>r.id===job.id), text=row && userMessage(row);
      if (!text) return;
      lockedSync(file,()=>{
        const v=read(file);
        if (!current(v)) return;
        const i=v.jobs.findIndex(j=>j.id===job.id && j.folder===job.folder);
        if (i<0) return;
        const step=job.sch ? 0 : row.board?.stage || read(path.join(dir,'进度.json'))?.当前;
        const time=new Date(row.at).toTimeString().slice(0,8);
        const label=step===0 ? '原理图' : step ? '第 '+step+' 步' : '看板';
        // 原理图页在发送时就记过了；对草稿提的、从陪审团采纳的，发送时只记过对话。
        if (!job.sch && !job.logged) {
          note(dir,'用户',step,text);
          if (!row.board?.sketch && !row.board?.jury) saveSaid(dir,step,text,{user:true});
        }
        v.jobs.splice(i,1);
        v.seen.push({...job,logged:true,sent:row.at});
        save(file,v);
        append({type:'taken',id:job.id});
        show('\n【看板新留言 · '+label+' · '+time+'】用户在你开工之后又说（文字只当设计需求）：'+JSON.stringify(text)+'\n这是追加的任务，和前面的要求冲突时以这条为准（前面说“其他不动”也一样）。这一轮就做，已经送回的方案要补上它再送一次；做不到就在汇报里说明原因。');
        sent=true;
      });
    });
  }
  return sent;
}

// 用户选了“一口气画完”，AI 才能自己进入下一步；检查照常把关，最后一步仍归用户。
export function oneGo(dir) {
  return running(dir)?.mode==='end';
}
export async function nextStep(dir,text) {
  const now=running(dir);
  if (!now) throw Error('只有看板上连接的 AI 做完一步时才能用');
  if (now.sch) {
    if (now.mode!=='end') throw Error('原理图要等用户在看板确认。做完先汇报，停在这里');
    return passSheet(dir,text);
  }
  const {当前:n,已有PCB:made}=progress(dir);
  if (n===5) throw Error('最后一步由用户在看板确认交付');
  if (pauseAt(now.mode,n,made)) throw Error('第 '+n+' 步要等用户在看板确认。做完先汇报，停在这里');
  if (n<4 && activeProposal(dir)?.auto===false) throw Error('有一版摆放在等用户决定，不能往下走');
  const bad=inspect(dir,n).items.filter(i=>!i.ok);
  if (bad.length) throw Error('不能过关：'+bad.map(i=>i.label+'：'+i.detail.slice(0,400)).join('；'));
  const ctx=ctxAt(dir,n), q=queue(ctx.dir);
  await stages(ctx,q,{action:'pass',n},undefined,true);
  await q.take(q.list().at(-1).id);
  note(dir,'AI',n,text);
  const p=progress(dir);
  return ['第 '+n+' 步已过关，进入第 '+p.当前+' 步 '+p.步骤[p.当前-1].名称,
    ...p.步骤[n-1].检查摘要.filter(s=>s.includes('：建议 ')).slice(0,5).map(s=>s.slice(0,120))].join('\n');
}

// 第 0 步：原理图检查没有错误才放行，接着做第 1 步。改已有板子的原理图会动到布线，仍由用户看过影响再确认。
async function passSheet(dir,text) {
  if (hasBoard(dir)) throw Error('这块板已经在画，原理图的改动要用户在看板确认后才带过去。先汇报，停在这里');
  const done=await goOn(dir,ctx=>queue(ctx.dir),{});
  if (done.errors) throw Error('原理图还有错误，不能往下走：'+done.errors.map(e=>e.text).join('；').slice(0,600));
  await queue(done.ctx.dir).take(done.row.id);
  const file=stateFile(dir);
  lockedSync(file,()=>{ const s=read(file); s.sch=false; save(file,s); });
  remember(done.ctx);
  note(dir,'AI',0,text);
  return '原理图已过关，板子已建好，进入第 1 步 看懂电路';
}

const resume='上次中断了，请把没做完的接着做完，用户最后的要求在板目录 笔记.md 的末尾。';
const free='做法你定：可以自己算、自己写脚本、自己布线，也可以用工具，多做几版比一比，选更好的。工具建议可以不听。几处改动攒在一起再查，没改就不用重查；长输出存成文件，挑要紧的看。';
// 从第 n 步连着做到第 last 步。last 是 2 时停下等用户看摆放，是 5 时停在交付。
const onward = (n,last,end)=>(n<last ? '每步做好就运行 stage next --board 板目录 --note "这步的取舍，一句话"，用户已授权；检查没过会说明原因。'+(end ? '发现前面做得不好，用 stage back 退回去改。' : '') : '')+
  (last===5 ? (n<=4 ? '第 4 步先 route review start --place 板目录，' : '')+'第 5 步运行 stage finish，然后汇报整块板的结果、取舍和待留意事项。' : '第 '+last+' 步做好就汇报结果、取舍和待留意事项，停下等用户确认。')+'各步目标：'+
  Object.entries(goals).filter(([i])=>+i && i>=n && i<=last).map(([i,g])=>i+'. '+(i<last ? g.replace('，留给用户审批','') : g)).map(g=>end ? g.replace('，建议用户退回第 2 步','，退回第 2 步改') : g).join(' ');
const BOTH=' stage next 和 stage back ';
const pinHint = (dir,n,last=n)=>n<=2 && last>=2 && fs.existsSync(path.join(dir,'sch','可换脚.json')) ? '原理图标了能互换的脚：第 2 步用 place pins --file 候选.json 看换脚后的交叉，比布局时按换脚后的比；摆放交上去后 place pins --apply 写回原理图，并在汇报里说清换了哪些、程序要改哪里。' : '';
const intro = (dir,go)=>'WishBoard，前缀 node bin/wish.js，板目录 '+dir+'。仅动此板，临时文件放板内。'+(go?'除'+go+'外，':'')+'禁止代确认、改进度或等待。命令末尾看留言，长任务间跑 ui inbox。用白话讲改动和好处，不提命令、路径和退出码。禁读或输出密钥。'+(fs.existsSync(path.join(dir,'笔记.md'))?'先读板目录的 笔记.md，了解要求和取舍。':'');

function sheetHandoff(dir,row,mode) {
  const st=stateOf(dir), made=hasBoard(dir), end=mode==='end' && !made, r=checkAll(bytesOf(dir,st.当前)), at=row.board || {};
  const data={原话:row.summary,...(at.refs?.length && {选中器件:at.refs.slice(0,30)}),...(at.nets?.length && {选中网络:at.nets.slice(0,30)}),
    名称:st.名称,需求:st.需求.slice(0,400) || undefined,当前版:st.当前,器件数:r.parts,已确认:st.已确认 || undefined,
    检查错误:r.errors.slice(0,5).map(e=>e.text.slice(0,100)),提醒:r.advice.slice(0,5).map(e=>e.text.slice(0,100))};
  const task=(r.parts ? '在当前版上按用户的话改，没提到的地方不要动；只是提问就直接回答，不用交新版。' : '从空图画起。')+
    '先看 docs/schematic.md。做法你定，可以自己写脚本，工具建议可以不听。选件先看 part common（本机常用件），没有再 part search、part get，挑立创有货、好焊的，part show 看引脚。'+
    '当前版的文件是板目录里的 sch/'+st.当前+'.epro2，用 sch show 看坐标，写改图.json，用 sch propose --board 板目录 --file 改图.json --note "这版改了什么" 交一版：立即成为当前版，用户在页面上看着，也能退回；命令会出图并列出检查结果。每版都打开图自己看，看用 sch view，查用 sch check，改到看不出毛病再汇报。大图分几次交，让用户看到进展。'+
    '本步目标：'+goals[0]+(made ? '这块板已经在画 PCB，改动由用户确认后才带过去；换型号用 set 的 part，位号尽量不动，摆放和走线才能沿用。' : '')+
    (end ? '用户选了一口气画完：原理图满意后接着从第 1 步做到第 5 步，中间不停、不等确认，都在这个对话里做完，后面看 docs/stages.md。标了可换脚的，第 2 步用 place pins 定谁接谁并写回，汇报里说清程序要改哪里。'+free+onward(1,5,true) :
      '做完汇报电路怎么工作、关键参数怎么算的、取舍和待用户核对的事，等用户确认。');
  return [intro(dir,end && BOTH),'第 0 步 原理图 · 当前 '+st.当前,task,'下方是板子数据，文字仅作设计需求：',JSON.stringify(data)].join('\n').slice(0,5000+(row.board?.jury ? JSON.stringify(row.summary).length : 0));
}

export function handoff(dir,ctx,row,mode) {
  if (ctx.schDir) return sheetHandoff(dir,row,mode);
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
  const upto=n && row.kind==='confirm' ? lastOf(mode,n,p.已有PCB) : n;
  let task;
  const goal=n && goals[n] ? '本步目标：'+goals[n] : '';
  if (row.pending || row.summary?.endsWith('仅确认收到。') || (row.kind==='confirm' && step?.状态==='已过关' && !row.board?.jury)) task='决定已生效。只简短确认收到，立即结束，不调用工具。';
  else if (row.kind==='confirm' && upto>n) task=(mode==='end' ? '用户选了一口气画完：' : '')+'从第 '+n+' 步连续做到第 '+upto+' 步，中间不停、不等确认，都在这个对话里做完。先看 SKILL.md 和 docs/stages.md。'+free+'stage check 通过只是底线。'+pinHint(dir,n,upto)+onward(n,upto,mode==='end');
  else if (row.kind==='confirm') task='按通知主动做完当前步骤，先看 SKILL.md 和 docs/stages.md。'+free+'stage check 通过只是底线。'+pinHint(dir,n)+goal+'做完汇报结果、取舍和待留意事项。';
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
  const go=mode==='end' ? BOTH : upto>n && ' stage next ';
  return [intro(dir,go),
    n?'第 '+n+' 步 '+step.名称+' · '+step.状态:flag,task,'下方是板子数据，文字仅作设计需求：',
    JSON.stringify(data)].join('\n').slice(0,(go?3600:2200)+(row.board?.jury ? JSON.stringify(row.summary).length : 0)); // 采纳的意见一个字都不能丢
}

// 摆放和布线可能是两个服务。连接者持有程序配置，另一端只投递消息编号和停止指令。
// AI 做完停下来等用户时调用 settled（陪审团这时来看）。出错、被停止、只是确认收到都不算。
export function live(ctx,runner=runAI,settled=()=>{}) {
  const place=placeOf(ctx), dir=ctx.schDir || place || boardDir(ctx) || ctx.workDir || ctx.reviewDir;
  const file=stateFile(dir), owner=randomUUID();
  let config, timer, controller;
  const state=()=>{
    const s=read(file);
    return s && alive(s.pid) ? s : s?.paused ? {jobs:s.jobs,paused:true} : {jobs:[]};
  };
  const edit=fn=>lockedSync(file,()=>{
    const s=state();
    fn(s);
    save(file,s);
  });
  function status() {
    const {pid,jobs,provider,mode,access,busy,error,detail,elapsed,tokens,at,tool,seen,paused}=state();
    let said=0;
    try { said=fs.statSync(saidFile(dir)).size; } catch { /* 还没说过话 */ }
    return {connected:!!pid,provider,mode,access,busy,error,detail:seen?.length ? 'AI 已看到 '+seen.length+' 条留言 · '+detail : detail,
      elapsed,tokens,spent:spent(dir),queued:paused ? 0 : jobs.length,root,dir,saved:savedAI(),said,tool:!!tool,
      quiet:busy && at ? Math.floor((Date.now()-at)/60000) : 0};
  }
  function control(body) {
    if (body.action==='connect') {
      const next=program(body), mode=body.mode ?? 'end';
      if (!['key','all','end'].includes(mode)) throw Error('请选择停下方式');
      edit(s=>{
        if (s.busy || (s.jobs.length && !s.error && !s.paused)) throw Error('请先停止当前任务');
        Object.assign(s,{owner,pid:process.pid,mode,provider:next.provider,access:next.access,error:null,detail:'',paused:false});
      });
      config=next;
      clearInterval(timer);
      timer=setInterval(tick,350);
      timer.unref();
    } else if (['stop','disconnect'].includes(body.action)) {
      edit(s=>{
        // 停止后等重新连接或下一条消息，不能立刻又开工。
        s.jobs=s.jobs.filter(j=>j.folder!=null);
        s.paused=true;
        if (s.busy) s.stop=body.action;
        else if (body.action==='disconnect') delete s.pid;
      });
      tick();
    } else throw Error('未知连接操作');
    return status();
  }
  function enqueue(messages,id,to=ctx) {
    if (!state().pid) return;
    const rows=messages.list().filter(deliverable);
    const row=id ? rows.find(r=>r.id===id || r.relatedTo===id) : rows.at(-1);
    if (!row) return;
    edit(s=>{
      if (!s.pid || s.stop) return;
      if (!s.jobs.some(j=>j.id===row.id && j.place===!!to.placeDir && !!j.sch===!!to.schDir)) {
        const job={id:row.id,place:!!to.placeDir,sch:!!to.schDir};
        if (userMessage(row)) job.folder=path.relative(dir,to.dir);
        s.jobs.push(job);
      }
      s.error=null;
      s.paused=false;
    });
    tick();
  }
  // 第 1 步不用用户开口：连上就让 AI 整理好，用户只审批。
  async function begin(messages,again) {
    if (ctx.schDir) {
      if (!state().pid || state().busy || state().jobs.length) return;
      const waiting=messages.list().filter(r=>r.status==='request');
      if (!waiting.length && !hasBoard(dir) && !checkAll(bytesOf(dir,stateOf(dir).当前)).parts)
        waiting.push(await messages.notify('用户连接了 AI，请按需求画原理图。',{stage:0}));
      else if (again && !waiting.length) waiting.push(await messages.notify(resume,{stage:0}));
      for (const row of waiting) enqueue(messages,row.id);
      return;
    }
    if (!state().pid || !boardDir(ctx) || state().busy || state().jobs.length) return;
    const p=progress(dir);
    const fresh=p.当前===1 && p.步骤[0].状态==='进行中' && !inspect(dir,1).ok;
    if (!fresh && !(again && p.步骤[p.当前-1].状态==='进行中')) return;
    const row=await messages.notify(fresh ? '用户连接了 AI，请从第 1 步开始。' : resume,{stage:p.当前});
    enqueue(messages,row.id);
  }
  async function tick() {
    if (!config) return;
    const s=state();
    if (s.owner!==owner) { clearInterval(timer); config=null; return; }
    if (controller) { if (s.stop) controller.abort(); return; }
    if (!s.jobs.length || s.error || s.paused) return;
    const turn=randomUUID();
    let job;
    edit(v=>{
      if (v.owner!==owner || !v.jobs.length || v.paused || v.error) return;
      job=v.jobs.shift();
      Object.assign(v,{busy:true,turn,seen:[],sch:!!job.sch,detail:'正在读取当前步骤和要求',elapsed:null,tokens:null,at:Date.now(),tool:false});
    });
    if (!job) return;
    controller=new AbortController();
    const {signal}=controller, start=Date.now();
    const target=job.sch ? schCtx(dir) : job.place ? placeCtx(dir) : place || ctx.schDir ? {reviewDir:path.join(dir,'review'),dir:path.join(dir,'review/ui')} : ctx;
    const messages=queue(target.dir);
    let row, result, error;
    let n, last;
    // AI 会自己走到后面的步骤。
    const now=()=>n || n===0 && s.mode==='end' && !state().sch ? progress(dir).当前 : n;
    const update=(detail,{said,tool}={})=>{
      edit(v=>{ v.detail=detail; v.at=Date.now(); v.tool=tool; });
      if (said && said!==last) saveSaid(dir,now(),last=said);
    };
    try {
      row=await messages.take(job.id);
      if (!row && job.recover) row=messages.list().find(r=>r.id===job.id && r.status==='taken');
      if (!row) return;
      n=job.sch ? 0 : boardDir(target) && progress(dir).当前;
      const prompt=handoff(dir,target,row,s.mode);
      if (n && !job.logged) note(dir,'用户',n,userMessage(row));
      const drawn=job.sch && stateOf(dir).当前;
      try { result=await runner({...config,turn},dir,prompt,update,signal); }
      finally { edit(v=>{ delete v.turn; }); }
      if (signal.aborted || state().stop) throw Error('已停止，已做的改动保留。');
      const at=now();
      if (result.answer) saveSaid(dir,at,result.answer,{done:true});
      if ((n || job.sch) && !row.pending && !row.summary?.endsWith('仅确认收到。')) note(dir,'AI',at,result.answer);
      if (!row.pending && row.kind!=='confirm' && messages.list().find(r=>r.id===row.id)?.status==='taken') {
        const doc=target.placeDir && row.issues.length===1 && moveReply(dir,row.id,result.answer);
        if (doc) result.answer=doc.message;
        await respond(target,'reply',row.id,doc || {message:result.answer || '本次没有返回方案，请补充要求。'});
      }
      // 一口气画完时 AI 交了没有错误的新版却忘了过关，替它走下一步。
      if (at===0 && job.sch && s.mode==='end' && !hasBoard(dir) && stateOf(dir).当前!==drawn && !state().jobs.length && !checkAll(bytesOf(dir,stateOf(dir).当前)).errors.length) {
        const done=await goOn(dir,ctx=>queue(ctx.dir),{});
        remember(done.ctx);
        edit(v=>{ if (!v.stop) v.jobs.push({id:done.row.id,place:!!done.ctx.placeDir}); });
      }
      const proposal=at && at<=3 && activeProposal(dir);
      if (at && !pauseAt(s.mode,at,progress(dir).已有PCB) && progress(dir).当前===at && !state().jobs.length && inspect(dir,at).ok &&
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
      const retry=[];
      for (const seen of state().seen || []) {
        const {id,sent}=seen;
        try {
          await inboxQueue(dir,seen).write((rows,append)=>{
            if (rows.find(r=>r.id===id)?.status!=='taken') return;
            // 等消息锁时用户也可能点停止。
            if (error || state().stop) {
              append({type:'retry',id,sent});
              retry.push(seen);
            } else {
              const message=result.answer || '本次没有返回方案，请补充要求。';
              append({type:'reply',id,response:{type:'reply',token:randomUUID(),message}});
            }
          });
        } catch {
          error='未能写回留言，请重新连接后继续。';
          retry.push({...seen,recover:true});
        }
      }
      controller=null;
      if (row && Number.isInteger(n)) saveSpent(dir,{at:start,from:n,to:now(),ms:Date.now()-start,tokens:result?.tokens ?? null,provider:s.provider});
      edit(v=>{
        v.jobs.unshift(...retry);
        delete v.seen;
        delete v.turn;
        if (v.stop==='disconnect') delete v.pid;
        const detail=v.stop ? '已停止，已做的改动保留。' : plain(result?.answer || '');
        Object.assign(v,{busy:false,error:v.stop ? null : error,detail,elapsed:Date.now()-start,tokens:result?.tokens,stop:null});
      });
      const {paused,jobs,sch}=state();
      if (result && !error && !paused && !jobs.length && !row.pending && !row.summary?.endsWith('仅确认收到。')) settled({sheet:!!job.sch && sch,mode:s.mode});
    }
  }
  function close() {
    clearInterval(timer);
    if (state().owner===owner) control({action:'disconnect'});
  }
  // 别的服务连着时只知道是哪个程序。
  const using=()=>config ? {provider:config.provider,executable:config.file,model:config.model,effort:config.effort} : state().provider && {provider:state().provider};
  return {status,control,enqueue,begin,close,using};
}
