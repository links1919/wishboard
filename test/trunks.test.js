import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoard, lintRule, track, via } from './helpers.js';
import { routeDesign } from '../src/route/router.js';
import { trunkNets, boardPlan, setLock } from '../src/stages/trunks.js';

test('干线只含跨组网与确认供电', () => {
  const groups = {分组:[{主件:'U1',小组:[{成员:[{位号:'C1',状态:'确定'}]}]}, {主件:'U2',小组:[]}]};
  const nets = ['S','V','L','N'].map(网络 => ({网络,引脚:['C1.1',网络==='S'?'U2.1':'U1.1']}));
  const roles = {V:{状态:'确定',角色:'电源'},L:{状态:'确定',角色:'局部电源'},N:{状态:'待定',角色:'电源'}};
  assert.deepEqual(trunkNets(nets,groups,roles),['S','V','L']);
});

test('电源按焊盘宽度引出，连续窄段超过 40 mil 报错', () => {
  const b = makeBoard({width:800,height:500,nets:{VCC:{width:30}},parts:[
    {id:'U1',fp:'SOIC8',at:[250,250,0],pins:{5:'VCC'}},
    {id:'C1',fp:'R0603',at:[500,175,0],pins:{1:'VCC',2:'GND'}},
    {id:'T1',fp:'TP',at:[650,250,0],pins:{1:'VCC'}}
  ]});
  const r = routeDesign(b.design,b.geometry,{fanout:false});
  assert.ok(r.ok);
  assert.equal(r.meta.necks[0].width,24);
  assert.ok(r.meta.necks[0].length<=40);
  assert.ok(r.design.pcb.tracks.some(t=>t.width===30));
  assert.equal(lintRule({...b,design:r.design},'WL-RTE-002').status,'pass');
  for (const len of [40,41]) {
    b.design.pcb.tracks = [track('VCC',[[350,175],[380,175],[350+len,175]],24),
      track('VCC',[[350+len,175],[460,175]],30)];
    assert.equal(lintRule(b,'WL-RTE-002').status,len===40?'pass':'fail');
    assert.equal(lintRule(b,'WL-PWR-001').status,'pass');
  }
});

test('整板、only 和消孔保留锁网铜，解锁保留其他规划', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'wb-lock-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'网络.json'),JSON.stringify([{网络:'VCC'}]));
  setLock(dir,'VCC',true);
  const b = makeBoard({parts:[{id:'T1',fp:'TP',at:[200,200,0],pins:{1:'VCC'}},
    {id:'T2',fp:'TP',at:[600,200,0],pins:{1:'VCC'}}],
    tracks:[track('VCC',[[200,200],[300,200]]),track('VCC',[[300,200],[500,200]],10,2),
      track('VCC',[[500,200],[600,200]])],vias:[via('VCC',300,200),via('VCC',500,200)]});
  const copper = d=>JSON.stringify([d.pcb.tracks,d.pcb.vias].map(a=>a.filter(x=>x.net==='VCC')));
  const before = copper(b.design);
  for (const only of [null,'VCC']) {
    const r = routeDesign(b.design,b.geometry,{plan:boardPlan(dir),stripTracks:!only,only,eliminateVias:true});
    assert.equal(copper(r.design),before);
  }
  fs.writeFileSync(path.join(dir,'route-plan.json'),JSON.stringify({version:1,locks:[{nets:['VCC','N'],reason:'固定'}]}));
  setLock(dir,'VCC',false);
  assert.deepEqual(boardPlan(dir).locks,[{nets:['N'],reason:'固定'}]);
});
