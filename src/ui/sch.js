// 原理图页（画板五步前的第 0 步）：看各版、比较、提要求、确认。
import { deliverable } from './events.js';
import { boardCtx } from './library.js';
import { progress } from '../stages/progress.js';
import { bytesOf, confirm, hasBoard, previewRevise, sheetView, stateOf, use } from '../sch/workspace.js';
import { handoff, note, saveSaid } from './live.js';

const list = (value,max)=>{
  if (value===undefined) return [];
  if (!Array.isArray(value) || value.length>max || value.some(s=>typeof s!=='string' || !s || s.length>100)) throw Error('选中的内容无效');
  return value;
};
export const picked = ({refs=[],nets=[]})=>[...refs,...nets.map(n=>'网络 '+n)].join('、');

/** 确认当前版后，把接下来的步骤交给 AI。返回 {ctx,row} 或 {errors}。 */
export async function goOn(dir,messagesOf,options) {
  const done=confirm(dir,options);
  if (done.errors) return done;
  const ctx=boardCtx(dir,done.step);
  const row=await messagesOf(ctx).notify(done.revised ? '用户改了原理图，已带到这块板上。'+done.summary : '用户确认了原理图，请整理第 1 步，做完由用户审批。',{stage:done.step});
  return {...done,ctx,row};
}

export function createSchSession(ctx,messages,ai,startService,messagesOf) {
  const dir=ctx.schDir;
  function state() {
    const st=stateOf(dir), p=hasBoard(dir) && progress(dir);
    return {name:st.名称,wish:st.需求,current:st.当前,confirmed:st.已确认,
      versions:st.版本.map(({v,来自,说明,谁,时间,did})=>({v,from:来自,note:说明,who:谁,at:时间,did})),
      board:p ? {step:p.当前,steps:p.步骤.map(s=>({name:s.名称,state:s.状态}))} : null,
      waiting:messages.list().filter(deliverable).map(r=>({id:r.id,text:r.summary}))};
  }
  const idle=()=>{ const s=ai.status(); if (s.busy || s.queued) throw Error('AI 正在做，等它做完或先点「停止」'); };
  async function post(route,body) {
    if (route==='sheet') return sheetView(dir,body.v,{against:body.against,page:body.page});
    if (route==='export') return {bytes:bytesOf(dir,body.v),name:stateOf(dir).名称+'-'+body.v+'.epro2'};
    if (route==='send') {
      const text=typeof body.text==='string' ? body.text.trim() : '', refs=list(body.refs,60), nets=list(body.nets,60);
      if (!text || text.length>1000) throw Error('请写下要求，不超过 1000 字');
      const at=picked({refs,nets}), v=stateOf(dir).当前;
      const row=await messages.notify((at ? '针对 '+at+'，' : '')+'用户要求：'+text,{stage:0,version:v,refs,nets});
      saveSaid(dir,0,(at ? '（'+at+'）' : '')+text,{user:true});
      note(dir,'用户',0,(at ? at+' ' : '')+text);
      ai.enqueue(messages,row.id);
      return state();
    }
    if (route==='withdraw') { await messages.withdraw(body.id); return state(); }
    if (route==='copy') {
      const row=messages.list().findLast(deliverable);
      return {text:handoff(dir,ctx,row || {summary:'请继续画原理图',kind:'confirm',issues:[]})};
    }
    if (route==='use') { idle(); use(dir,body.v); return state(); }
    if (route==='preview') { idle(); return previewRevise(dir,body.v); }
    if (route==='confirm') {
      idle();
      const done=await goOn(dir,messagesOf,{v:body.v,force:body.force===true});
      if (done.errors) return {errors:done.errors.length};
      note(dir,'用户',0,'确认了 '+body.v+(body.force ? '（还有检查错误）' : ''));
      ai.enqueue(messagesOf(done.ctx),done.row.id,done.ctx);
      return {url:await startService(done.ctx),step:done.step};
    }
    if (route==='goto') {
      if (!hasBoard(dir)) throw Error('先确认原理图');
      return {url:await startService(boardCtx(dir,body.n)),step:body.n};
    }
    return null;
  }
  return {state,post};
}
