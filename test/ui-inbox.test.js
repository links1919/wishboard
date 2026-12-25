import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { locked } from '../src/util/atomic.js';
import { queue } from '../src/ui/events.js';
import { newSheet, placeCtx } from '../src/ui/library.js';
import { live, saidLog } from '../src/ui/live.js';
import { createSchSession } from '../src/ui/sch.js';
import { initialize } from '../src/stages/create.js';
import { load } from '../src/exam/pack.js';

const connect={action:'connect',provider:'claude',executable:process.execPath};
const answer='已按要求调整，接口朝左。';
function wish(env,...args) {
  return new Promise((resolve,reject)=>{
    execFile(process.execPath,['bin/wish.js',...args],{env:{...process.env,...env},windowsHide:true,timeout:15000},(e,out,err)=>{
      if (e && !Number.isInteger(e.code)) return reject(e);
      resolve({code:e?.code || 0,out,err});
    });
  });
}
async function until(done) {
  for (let i=0;i<200 && !done();i++) await sleep(20);
  assert.ok(done());
}

// 第一轮由测试控制何时结束，后续轮次直接汇报。
async function start(t,sch=false) {
  let ctx;
  if (sch) ctx=newSheet('测试板','一盏灯');
  else {
    const board=fs.mkdtempSync(path.join(os.tmpdir(),'wish-inbox-'));
    t.after(()=>fs.rmSync(board,{recursive:true,force:true}));
    initialize(board,load('test/fixtures/adc-module'));
    ctx=placeCtx(board);
  }
  const calls=[], q=queue(ctx.dir);
  let finish, env;
  const ai=live(ctx,async({turn},dir,prompt)=>{
    calls.push(prompt);
    if (calls.length===1) {
      env={WISHBOARD_AI_BOARD:dir,WISHBOARD_AI_TURN:turn};
      await new Promise((resolve,reject)=>{ finish=fail=>fail ? reject(Error('AI 中断')) : resolve(); });
    }
    return {answer};
  });
  t.after(()=>ai.close());
  ai.control(connect);
  ai.enqueue(q,(await q.notify('开始',{})).id);
  await until(()=>!!finish);
  assert.match(calls[0],/ui inbox/);
  return {ctx,dir:ctx.schDir || ctx.placeDir,q,ai,env,calls,finish};
}

test('并行命令只送一次，JSON 和退出码不变，跨视图同号消息各自收到本轮汇报',async t=>{
  const {ctx,dir,q,ai,env,calls,finish}=await start(t);
  const text='挪到左边 " & echo 你好\n第二行';
  const reviewDir=path.join(dir,'review'), review={reviewDir,dir:path.join(reviewDir,'ui')};
  const other=queue(review.dir);
  await other.notify('已过关',{stage:3});
  const row=await other.send({board:{version:'v1'},issues:[{text,selection:{items:[{id:'U1'}],parts:['J2'],nets:['VCC']}}]},Buffer.alloc(0));
  ai.enqueue(other,row.id,review);
  const job=await q.notify('重做第 1 步，用户要求：接口朝左',{stage:1});
  assert.equal(row.id,job.id);
  ai.enqueue(q,job.id);
  const cli=e=>wish(e,'boards','list','--json');
  const outside={WISHBOARD_AI_BOARD:'',WISHBOARD_AI_TURN:''};
  const plain=await cli(outside);
  assert.match((await wish(outside,'ui','inbox')).out,/没有新消息/);
  assert.equal(plain.code,0);
  assert.equal(plain.err,'');
  JSON.parse(plain.out);
  assert.deepEqual(await cli({...env,WISHBOARD_AI_TURN:'上一轮'}),plain);
  assert.deepEqual(await cli({...env,WISHBOARD_AI_BOARD:ctx.dir}),plain);
  assert.equal(ai.status().queued,2);
  const results=await Promise.all([cli(env),cli(env)]);
  for (const r of results) assert.deepEqual({...r,err:''},plain);
  const err=results.map(r=>r.err).join('');
  assert.equal(err.split('挪到左边').length,2);
  assert.equal(err.split('接口朝左').length,2);
  assert.match(err,/\d\d:\d\d:\d\d.*J2.*U1.*VCC/);
  assert.ok(err.includes(JSON.stringify(text).slice(1,-1)));
  assert.match(err,/冲突时以这条为准/);
  assert.match(ai.status().detail,/AI 已看到 2 条/);
  assert.equal(ai.status().queued,0);
  assert.equal(other.state().messages[0].status,'taken');
  assert.deepEqual(await cli(env),plain);
  assert.match((await wish(env,'ui','inbox')).out,/没有新消息/);
  assert.equal(saidLog(dir).filter(r=>r.user).length,2);
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/用户：.*J2.*U1.*挪到左边/);
  finish();
  await until(()=>!ai.status().busy);
  for (const messages of [q,other]) {
    const last=messages.list().at(-1);
    assert.equal(last.status,'reply');
    assert.equal(last.response.message,answer);
  }
  await sleep(400);
  assert.equal(calls.length,1);
});

test('原理图主动查收，保留选区和原话，不重复记笔记，不领取确认通知',async t=>{
  const {ctx,dir,q,ai,env,finish}=await start(t,true);
  const sch=createSchSession(ctx,q,ai);
  const pass=await q.notify('用户确认了原理图',{stage:0});
  ai.enqueue(q,pass.id);
  await sch.post('send',{text:'换成 2k',refs:['R1'],nets:['GND']});
  const got=await wish(env,'ui','inbox');
  assert.equal(got.code,0);
  assert.equal(got.err,'');
  assert.match(got.out,/原理图.*R1.*GND.*换成 2k/);
  assert.deepEqual(sch.state().waiting.map(r=>r.id),[pass.id]);
  assert.equal(saidLog(dir).filter(r=>r.user).length,1);
  assert.equal(fs.readFileSync(path.join(dir,'笔记.md'),'utf8').split('换成 2k').length,2);
  finish();
  await until(()=>!ai.status().busy);
  assert.equal(q.list().at(-1).response.message,answer);
});

for (const fail of [true,false]) test((fail?'失败':'停止')+'后留言恢复待处理，重连再做，命令报错也能收信',async t=>{
  const {q,ai,env,calls,finish}=await start(t);
  const row=await q.notify('重做第 1 步，用户要求：保留排针',{stage:1});
  ai.enqueue(q,row.id);
  const sent=q.list().at(-1).at;
  const got=await wish(env,'stage','status');
  assert.equal(got.code,2);
  assert.match(got.err,/错误：[^]*看板新留言[^]*保留排针/);
  if (!fail) ai.control({action:'stop'});
  finish(fail);
  await until(()=>!ai.status().busy);
  await sleep(400);
  assert.equal(calls.length,1);
  assert.equal(q.list().at(-1).status,'request');
  assert.equal(q.list().at(-1).at,sent);
  ai.control(connect);
  await until(()=>calls.length===2 && !ai.status().busy);
  assert.match(calls[1],/保留排针/);
});

test('汇报已到，等消息锁时停止也要还回留言',async t=>{
  const {q,ai,env,ctx,dir,finish}=await start(t);
  const row=await q.send({board:{key:'p'},issues:[{text:'不要移动插座'}]},Buffer.alloc(0));
  ai.enqueue(q,row.id);
  assert.match((await wish(env,'ui','inbox')).out,/不要移动插座/);
  await locked(path.join(ctx.dir,'events.jsonl'),async()=>{
    finish();
    await until(()=>saidLog(dir).some(r=>r.done));
    ai.control({action:'stop'});
  });
  await until(()=>!ai.status().busy);
  assert.equal(q.list().at(-1).status,'request');
  assert.equal(q.list().at(-1).response,undefined);
});

test('对草稿提的意见途中也能送到，对话里不重复记',async t=>{
  const {dir,q,ai,env,calls,finish}=await start(t);
  const summary='用户在看 AI 的草稿第 3 版（还没定；来源 a.json，存档 ui/sketches/003.json），选中 U1。用户要求：靠左一点';
  const row=await q.notify(summary,{stage:1,sketch:{no:3,from:'a.json',copy:'ui/sketches/003.json',refs:['U1']}});
  ai.enqueue(q,row.id);
  const {err}=await wish(env,'boards','list','--json');
  assert.match(err,/草稿第 3 版/);
  assert.match(err,/靠左一点/);
  assert.equal(saidLog(dir).filter(r=>r.user).length,0);
  assert.match(fs.readFileSync(path.join(dir,'笔记.md'),'utf8'),/靠左一点/);
  finish();
  await until(()=>!ai.status().busy);
  assert.equal(calls.length,1);
  assert.equal(q.list().find(r=>r.id===row.id).response.message,answer);
});
