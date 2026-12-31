import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { plain, program, runAI } from '../src/ui/ai-process.js';
import { handoff, live, nextStep, note, pauseAt, saidLog, saveSaid, spent } from '../src/ui/live.js';
import { queue } from '../src/ui/events.js';
import { alive } from '../src/util/atomic.js';
import { lintIssues } from '../src/stages/final-report.js';
import { initialize } from '../src/stages/create.js';
import { choose, updateNets } from '../src/stages/nets.js';
import { progress } from '../src/stages/progress.js';
import { stages } from '../src/ui/stages.js';
import { load } from '../src/exam/pack.js';

const config={provider:'claude',executable:process.execPath,model:'example',effort:'high'};
const input='用户原话 " & echo 你好';
function fake(js,provider='claude',report=()=>{}) {
  return runAI(program({...config,provider}),os.tmpdir(),input,report,new AbortController().signal,(file,args,opts)=>{
    assert.equal(opts.env.WISHBOARD_AI_BOARD,path.resolve(os.tmpdir()));
    assert.ok(!args.join(' ').includes(input));
    assert.ok(args.includes('--model') && args.includes('example'));
    if (args[0]==='exec') assert.ok(args.includes('--ephemeral') && args.includes('--skip-git-repo-check') && args.includes('--json') && args.includes('danger-full-access'));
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
test('断网重连要告诉用户；汇报里的长编号只打码，疑似密钥整段不显示',async()=>{
  const said=[], id='dc3d2cc3-f880-470c-af43-e9dcd5b448c6';
  const say=text=>"for (const e of [{type:'error',message:'Reconnecting... 1/5'},{type:'item.completed',item:{type:'command_execution'}},{type:'item.completed',item:{type:'agent_message',text:'"+text+"'}},{type:'turn.completed'}]) console.log(JSON.stringify(e))";
  assert.equal((await fake(say('摆好了，图在 '+id+'/摆放.png'),'codex',s=>said.push(s))).answer,'摆好了，图在 …/摆放.png');
  assert.equal((await fake(say('板子好了。[终审报告](<C:/a b/'+id+'/终审报告.md>) · [图](x/y.png)，见 [官网](https://example.com)'),'codex')).answer,'板子好了。终审报告 · 图，见 [官网](https://example.com)');
  assert.match(said[0],/重连/);
  assert.equal(said[1],'正在想下一步');
  assert.match((await fake(say('sk-private'),'codex')).answer,/没有显示/);
});
test('AI 说的话和在跑命令分开报；跑完命令就不再算在跑',async()=>{
  const seen=[];
  await fake("for (const e of [{type:'assistant',message:{content:[{type:'text',text:'先试三种布局'}]}},{type:'assistant',message:{content:[{type:'tool_use',name:'Bash',input:{command:'node x.mjs'}}]}},{type:'user',message:{content:[{type:'tool_result'}]}},{type:'result',result:'好了'}]) console.log(JSON.stringify(e))",
    'claude',(s,i={})=>seen.push([s,i.said || '',!!i.tool]));
  assert.deepEqual(seen,[['先试三种布局','先试三种布局',false],['正在运行本机工具','',true],['正在想下一步','',false]]);
});
test('AI 说过的话逐条存下来：去掉表格和标记，重复的只留一条，汇报有标记',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-said-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.deepEqual(saidLog(dir),[]);
  const report='**摆好了**\n\n| 小件 | 怎么动 |\n|---|---|\n| C6 | 上移 |';
  const ai=live({dir,reviewDir:dir,workDir:dir},async(c,d,p,update)=>{
    update('先试三种布局',{said:'先试三种布局'}); update('先试三种布局',{said:'先试三种布局'});
    update('正在布线',{tool:true}); assert.equal(ai.status().tool,true);
    update('摆好了',{said:report});
    return {answer:report,tokens:1};
  });
  t.after(()=>ai.close());
  const q=queue(dir), row=await q.notify('开始',{});
  ai.control({action:'connect',...config}); ai.enqueue(q,row.id);
  for (let i=0;i<100 && (ai.status().busy || ai.status().elapsed==null);i++) await sleep(50);
  assert.deepEqual(saidLog(dir).map(r=>[r.text,!!r.done]),[['先试三种布局',false],['摆好了\n小件 · 怎么动\nC6 · 上移',true]]);
  assert.ok(ai.status().said>0);
});
test('长汇报和长要求都存全文，进展那行截短要带省略号',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-said-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  saveSaid(dir,1,'汇'.repeat(4000)+'完');
  assert.equal(saidLog(dir)[0].text,'汇'.repeat(4000)+'完');
  note(dir,'用户',1,'求'.repeat(1500)+'完'); note(dir,'AI',1,'取'.repeat(700));
  const notes=fs.readFileSync(path.join(dir,'笔记.md'),'utf8');
  assert.match(notes,/求{1500}完\n/);
  assert.match(notes,/取{600}…\n/);
  assert.equal(plain('好'.repeat(90)),'好'.repeat(90));
  assert.equal(plain('好'.repeat(91)),'好'.repeat(89)+'…');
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
  for (const [mode,steps] of Object.entries({end:[5],key:[2,5],all:[1,2,3,4,5]}))
    assert.deepEqual([1,2,3,4,5].filter(n=>pauseAt(mode,n)),steps);
  assert.equal(pauseAt('key',1,true),true,'已有 PCB 的板没有摆放这一步，看懂电路后停');
  fs.writeFileSync(path.join(dir,'板子.json'),JSON.stringify({无需安装孔:true}));
  assert.deepEqual(lintIssues([{id:'WL-MECH-002'},{id:'WL-MECH-003'}],dir),[]);
});
test('每次新开对话，要求和取舍靠板子笔记传下去；空文字不写',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-note-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ctx={dir:path.join(dir,'ui'),reviewDir:dir}, row={id:'r1',kind:'confirm',summary:'继续',issues:[]};
  assert.doesNotMatch(handoff(dir,ctx,row),/笔记/);
  note(dir,'用户',2,' ');
  assert.ok(!fs.existsSync(path.join(dir,'笔记.md')));
  note(dir,'用户',2,'排针都放\n上边');
  note(dir,'AI',2,'好');
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/第 2 步 · 用户：排针都放 上边\n- 第 2 步 · AI：好/);
  assert.match(handoff(dir,ctx,row),/先读板目录的 笔记\.md/);
});
test('连上 AI 就自动从第 1 步开始，只发一次；选了在摆放停就做到摆放',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-begin-')), old=process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME=path.join(dir,'home');
  const board=path.join(dir,'board');
  fs.mkdirSync(board);
  initialize(board,load('test/fixtures/adc-module'));
  const ctx={placeDir:board,dir:path.join(board,'ui')}, seen=[];
  const ai=live(ctx,async(c,d,text)=>{ seen.push(text); await sleep(80); return {answer:'整理好了',tokens:1}; });
  t.after(()=>{
    ai.close();
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const q=queue(ctx.dir);
  await ai.begin(q);
  assert.equal(q.list().length,0,'没连接时不启动');
  ai.control({...config,action:'connect',mode:'key'});
  await ai.begin(q);
  await ai.begin(q);
  for (let i=0;i<50 && (ai.status().busy || ai.status().queued);i++) await sleep(50);
  assert.equal(seen.length,1);
  assert.match(seen[0],/从第 1 步连续做到第 2 步[^]*1\. 把器件归属[^]*2\. 这一步决定布线/);
  assert.doesNotMatch(seen[0],/3\. 小件跟着|stage back/);
  assert.match(fs.readFileSync(path.join(board,'笔记.md'),'utf8'),/第 1 步 · AI：整理好了/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(board,'进度.json'),'utf8')).当前,1);
});
test('一口气画完：AI 自己过关往下走，话和取舍记在走到的那一步；没选就不能自己过关',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-onego-')), old=process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME=path.join(dir,'home');
  const board=path.join(dir,'board'), fixture='test/fixtures/adc-module', errors=[];
  fs.mkdirSync(board);
  initialize(board,load(fixture));
  let prompt, mode, step=async()=>{};
  const ai=live({placeDir:board,dir:path.join(board,'ui')},async(c,d,text,report)=>{
    prompt=text; mode=ai.status().mode;
    try { await step(report); } catch (e) { errors.push(e); }
    return {answer:'先停在这里',tokens:1};
  });
  t.after(()=>{
    ai.close();
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const q=queue(path.join(board,'ui')), stage=()=>progress(board).当前;
  const go=async pause=>{
    ai.control({...config,action:'connect',mode:pause});
    ai.enqueue(q,(await q.notify('继续',{stage:stage()})).id);
    for (let i=0;i<200 && (ai.status().busy || ai.status().queued);i++) await sleep(50);
    assert.deepEqual(errors,[]);
    ai.control({action:'disconnect'});
  };
  await assert.rejects(nextStep(board),/看板上连接的 AI/);
  step=()=>assert.rejects(nextStep(board),/第 1 步要等用户/);
  await go('all');
  assert.doesNotMatch(prompt,/stage next/);
  assert.equal(stage(),1);
  step=async report=>{
    await assert.rejects(nextStep(board),/不能过关/);
    updateNets(board,{...Object.fromEntries(['$2N42','$2N43','$2N45','$2N46','$2N49','$2N52'].map(n=>[n,{角色:'局部电源'}])),MCLK:{角色:'时钟'}});
    choose(board,{R13:'U1',R14:'U1',R21:'U1',R22:'U1',C90:'U1'});
    assert.match(await nextStep(board,'小电阻都归 U1'),/第 1 步已过关，进入第 2 步 模块落位/);
    fs.copyFileSync(path.join(fixture,'起点.json'),path.join(board,'placement.json'));
    assert.match(await nextStep(board,'芯片放中间'),/进入第 3 步[^]*建议/);
    report('正在说话',{said:'开始摆小件'});
    await assert.rejects(nextStep(board),/成员/);
  };
  fs.mkdirSync(path.join(board,'sch'));
  fs.writeFileSync(path.join(board,'sch/可换脚.json'),'[{"ref":"U1","pins":["1","2"]}]');
  await go(); // 不选就是一口气画完
  assert.equal(mode,'end');
  assert.match(prompt,/第 2 步用 place pins/);
  assert.match(prompt,/连续做到第 5 步[^]*stage next[^]*1\. 把器件归属[^]*5\. 终审通过即可/);
  assert.equal(typeof JSON.parse(prompt.split('\n').at(-1)),'object','板子数据没有被截断');
  assert.equal(stage(),3);
  assert.deepEqual(saidLog(board).slice(-2).map(r=>[r.step,r.text]),[[3,'开始摆小件'],[3,'先停在这里']]);
  assert.match(fs.readFileSync(path.join(board,'笔记.md'),'utf8'),/第 1 步 · AI：小电阻都归 U1\n- 第 2 步 · AI：芯片放中间\n- 第 3 步 · AI：先停在这里/);
  await assert.rejects(nextStep(board),/看板上连接的 AI/);
  // 每一段都记了用时和用量，页面显示累计。
  const total=spent(board);
  assert.deepEqual(total.rounds.map(r=>[r.from,r.to,r.tokens]),[[1,1,1],[1,3,1]]);
  assert.equal(total.tokens,2);
  assert.ok(total.ms>=0);
});
test('摆放好也停一次：给用户看，确认后小件、布线、检查在同一个对话里做完',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wish-key-')), old=process.env.WISHBOARD_HOME;
  process.env.WISHBOARD_HOME=path.join(dir,'home');
  const board=path.join(dir,'board'), fixture='test/fixtures/adc-module', errors=[];
  fs.mkdirSync(board);
  initialize(board,load(fixture));
  let prompt, step;
  const ai=live({placeDir:board,dir:path.join(board,'ui')},async(c,d,text)=>{
    prompt=text;
    try { await step(); } catch (e) { errors.push(e); }
    return {answer:'停在这里',tokens:1};
  });
  t.after(()=>{
    ai.close();
    if (old==null) delete process.env.WISHBOARD_HOME; else process.env.WISHBOARD_HOME=old;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const q=queue(path.join(board,'ui')), stage=()=>progress(board).当前;
  const go=async()=>{
    ai.control({...config,action:'connect',mode:'key'});
    ai.enqueue(q,(await q.notify('继续',{stage:stage()})).id);
    for (let i=0;i<200 && (ai.status().busy || ai.status().queued);i++) await sleep(50);
    assert.deepEqual(errors,[]);
    ai.control({action:'disconnect'});
  };
  fs.mkdirSync(path.join(board,'sch'));
  fs.writeFileSync(path.join(board,'sch/可换脚.json'),'[{"ref":"U1","pins":["1","2"]}]');
  step=async()=>{
    updateNets(board,{...Object.fromEntries(['$2N42','$2N43','$2N45','$2N46','$2N49','$2N52'].map(n=>[n,{角色:'局部电源'}])),MCLK:{角色:'时钟'}});
    choose(board,{R13:'U1',R14:'U1',R21:'U1',R22:'U1',C90:'U1'});
    assert.match(await nextStep(board,'归属定了'),/进入第 2 步/);
    fs.copyFileSync(path.join(fixture,'起点.json'),path.join(board,'placement.json'));
    await assert.rejects(nextStep(board),/第 2 步要等用户在看板确认/);
  };
  await go();
  assert.match(prompt,/place pins/);
  assert.equal(stage(),2,'摆好了也停着，等用户看');
  await stages({placeDir:board},q,{action:'pass',n:2});
  await q.take(q.list().at(-1).id);
  step=async()=>assert.rejects(nextStep(board),/不能过关/);
  await go();
  assert.match(prompt,/从第 3 步连续做到第 5 步[^]*3\. 小件跟着[^]*建议用户退回第 2 步[^]*5\. 终审通过即可/);
  assert.doesNotMatch(prompt,/place pins|stage back/);
  assert.equal(typeof JSON.parse(prompt.split('\n').at(-1)),'object','板子数据没有被截断');
});
