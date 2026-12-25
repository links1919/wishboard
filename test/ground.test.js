import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groundGroups, pourRules } from '../src/route/ground.js';

const pour = {net:'GND',layers:[1,2],outline:[0,0,300,300]};
const via = at => ({net:'GND',at,diameter:24,drill:12});

test('铺铜间距决定窄缝能否连通，孤立过孔不能漏报',()=>{
  const tracks = [1,2].flatMap(layer=>[0,300].map(y=>({
    net:'SIG',layer,width:10,points:[[150,y],[150,y ? 166 : 134]]
  })));
  const design = {board:{width:300,height:300},pcb:{tracks,vias:[via([80,150]),via([220,150])]}};
  const count = rules=>groundGroups(design,null,pour,pourRules(rules)).groups.length;
  assert.equal(count(),2);
  const content = [];
  content[7] = [6];
  assert.equal(count({'SAFE/Copper_copperRegion':{ctx:{safeSpacing:[{layerId:1,content}]}}}),1);
});

test('四根热焊条受阻时贴片断开，直连或短地线可恢复',()=>{
  const blockers = [[190,150],[110,150],[150,190],[150,110]]
    .map(at=>({...via(at),net:'SIG',diameter:12}));
  const design = {board:{width:300,height:300},parts:[{id:'C',pins:{1:'GND'}}],
    pcb:{place:{C:[150,150,0]},vias:[via([80,80]),...blockers],tracks:[]}};
  const geometry = {footprints:[{ref:'C',pads:[{num:1,width:32,height:32}]}]};
  const count = rules=>groundGroups(design,geometry,pour,rules).groups.length;
  assert.equal(count(pourRules()),2);
  const rules = pourRules({'COPPER/custom':{state:'DEFAULT',ctx:{
    sglPad:{content:[{connType:'DIRECT'}]},mulPad:{content:[{connType:'DIVERGENCE',spoWidth:8,spoSpac:12}]}
  }}});
  assert.equal(count(rules),1);
  assert.deepEqual(rules(2).through,{direct:false,width:8,gap:12,angle:90});
  design.pcb.tracks.push({net:'GND',layer:1,width:10,points:[[150,150],[80,80]]});
  assert.equal(count(pourRules()),1);
});

test('密脚座的边脚：往空处伸的热焊条不受旁边焊盘影响',()=>{
  const pad = (num,y)=>({num,at:[0,y],width:51,height:12});
  const design = {board:{width:300,height:300},parts:[{id:'J',pins:{1:'GND',2:'SIG'}}],
    pcb:{place:{J:[150,150,0]},vias:[via([80,240])],tracks:[]}};
  const geometry = {footprints:[{ref:'J',pads:[pad(1,0),pad(2,-20)]}]}; // 两脚铜间距 8 mil，小于铺铜间距 10
  assert.equal(groundGroups(design,geometry,pour,pourRules()).groups.length,1);
  // 焊条从短边伸出、两边都有近脚时，客户端画不出焊条。
  const tall = (num,x)=>({num,at:[x,0],width:12,height:51});
  design.parts[0].pins = {1:'GND',2:'SIG',3:'SIG'};
  geometry.footprints[0].pads = [tall(1,0),tall(2,-20),tall(3,20)];
  assert.equal(groundGroups(design,geometry,pour,pourRules()).groups.length,2);
});
