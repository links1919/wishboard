import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { program, runAI } from '../src/ui/ai-process.js';
import { live, pauseAt } from '../src/ui/live.js';
import { queue } from '../src/ui/events.js';
import { alive } from '../src/util/atomic.js';
import { lintIssues } from '../src/stages/final-report.js';

const config={provider:'claude',executable:process.execPath,model:'example',effort:'high'};
const input='用户原话 " & echo 你好';
function fake(js,provider='claude',report=()=>{}) {
  return runAI(program({...config,provider}),os.tmpdir(),input,report,new AbortController().signal,(file,args,opts)=>{
    assert.ok(!args.join(' ').includes(input));
    assert.ok(args.includes('--model') && args.includes('example'));
    if (args[0]==='exec') assert.ok(args.includes('--ephemeral') && args.includes('--json') && args.includes('danger-full-access'));
    else assert.ok(args.includes('-p') && args.includes('stream-json') && args.includes('--effort'));
    return spawn(file,['-e',js],opts);
  });
}
test('两种 CLI 从标准输入接收文字，解析进度、回答与用量',async()=>{
  const events=[];
  const result=await fake("const text=require('fs').readFileSync(0,'utf8').trim();"+
    "console.log(JSON.stringify({type:'assistant',message:{content:[{name:'Edit',type:'tool_use'}]}}));"+
    "console.log(JSON.stringify({type:'result',result:text,usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:4}}))",
    'claude',s=>events.push(s));
  assert.match(events[0],/修改/);
  const said=[];
  await fake("for (const item of [{type:'command_execution',command:'node bin/wish.js place check --place B'},{type:'command_execution',command:'node bin/wish.js ui reply --place B'},{type:'agent_message',text:'**C5** 放到 U2 右侧更近\\n| 表 |'},{type:'agent_message',text:'sk-private'}])"+
    "console.log(JSON.stringify({type:'item.started',item}));console.log(JSON.stringify({type:'turn.completed'}))",'codex',s=>said.push(s));
  assert.deepEqual(said,['正在检查摆放','正在把方案送回看板','C5 放到 U2 右侧更近','正在分析板子和要求']);
  assert.deepEqual(result,{answer:input,tokens:19});
  assert.deepEqual(await fake("console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));"+
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:6,output_tokens:2}}))",'codex'),{answer:'OK',tokens:8});
});
test('说完却不退出的程序会被收尾，仍算成功',async()=>{
  const start=Date.now();
  assert.equal((await fake("console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));"+
    "console.log(JSON.stringify({type:'turn.completed'}));setInterval(()=>{},1000)",'codex')).answer,'OK');
  assert.ok(Date.now()-start<15000);
});
test('未安装、登录、额度：仅返回提示，不显示原始输出',async()=>{
  assert.throws(()=>program({...config,executable:'missing'}),/找不到/);
  assert.throws(()=>program({...config,access:'root'}),/权限/);
  await assert.rejects(fake("console.error('login required');process.exitCode=1"),/登录/);
  await assert.rejects(fake("console.log(JSON.stringify({type:'result',is_error:true,result:'quota exceeded sk-private'}))"),
    e=>/额度/.test(e.message) && !e.message.includes('private'));
});
test('停止时同时终止子进程，第一次失败会重试',async()=>{
  const c=new AbortController();
  let child,grandchild;
  const timer=setTimeout(()=>c.abort(),10000);
  try {
    await assert.rejects(runAI(program(config),os.tmpdir(),input,()=>c.abort(),c.signal,(file,args,opts)=>{
      child=spawn(file,['-e',"const sub=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']);"+
        "console.log(JSON.stringify({type:'assistant',pid:sub.pid}));setInterval(()=>{},1000)"],opts);
      child.stdout.once('data',data=>{ grandchild=JSON.parse(data).pid; });
      // 前两次读到不存在的进程号，模拟第一次结束失败，必须自动重试。
      const pid=child.pid;
      let reads=0;
      Object.defineProperty(child,'pid',{get:()=>reads++<2 ? 2**30 : pid});
      return child;
    }),/停止/);
    assert.ok(grandchild);
    await sleep(200);
    assert.ok(!alive(child.pid) && !alive(grandchild));
  } finally { clearTimeout(timer); }
});
test('一板两个视图串行，断开后留给 ui wait，三种暂停模式',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-live-')), old=process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME=path.join(dir,'home');
  for (const name of ['器件','网络','板子','placement']) fs.writeFileSync(path.join(dir,name+'.json'),'[]');
  const reviewDir=path.join(dir,'review');
  const a={placeDir:dir,dir:path.join(dir,'ui'),reviewDir}, b={reviewDir,dir:path.join(reviewDir,'ui')};
  const seen=[];
  let running=0,peak=0;
  const runner=async(config,root,text)=>{
    peak=Math.max(peak,++running);
    seen.push(text);
    await sleep(120);
    running--;
    return {answer:'收到',tokens:20};
  };
  const first=live(a,runner), second=live(b,runner);
  t.after(()=>{
    first.close(); second.close();
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const send=async(ctx,ai,str)=>{
    const q=queue(ctx.dir);
    const row=await q.notify(str,{});
    ai.enqueue(q,row.id);
  };
  first.control({...config,action:'connect'});
  await send(a,first,'第一条');
  await send(b,second,'第二条');
  assert.equal(second.status().queued,1);
  for (let i=0;i<50 && (first.status().busy || first.status().queued);i++) await sleep(50);
  assert.equal(peak,1);
  assert.equal(seen.length,2);
  assert.match(seen[0],/第一条/);
  assert.match(seen[1],/第二条/);
  assert.equal(first.status().tokens,20);
  second.control({action:'disconnect'});
  await send(a,first,'离线');
  assert.equal(queue(a.dir).list().at(-1).status,'request');
  for (const [mode,steps] of Object.entries({end:[5],key:[1,2,4,5],all:[1,2,3,4,5]}))
    assert.deepEqual([1,2,3,4,5].filter(n=>pauseAt(mode,n)),steps);
  fs.writeFileSync(path.join(dir,'板子.json'),JSON.stringify({无需安装孔:true}));
  assert.deepEqual(lintIssues([{id:'WL-MECH-002'},{id:'WL-MECH-003'}],dir),[]);
});