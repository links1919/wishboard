import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, read, json } from '../src/exam/pack.js';
import { check, frame } from '../src/exam/placement.js';
import { buildContext } from '../src/lint/context.js';
import { resolveGroups } from '../src/placement/choices.js';
import { confirmedGroups } from '../src/placement/confirmed.js';
import { arrange, candidateScore } from '../src/placement/arrange.js';
import { layoutChecks } from '../src/placement/checks.js';

const dir = 'test/fixtures/adc-module/';
const seed = read(dir+'起点.json');
function example(power) {
  const data = load(dir), choices = {};
  if (power) data.nets = read(dir+'网络-确认电源.json');
  for (const group of resolveGroups(data,{}).分组) for (const u of group.小组) {
    for (const m of u.成员) if (m.状态==='待定') choices[m.位号]='U1';
  }
  const groups = resolveGroups(data,{},{},choices);
  const run = () => arrange(data,seed,groups);
  const {rows,details,summary} = run(), chosen = details.results[0].chosen;
  const item = id => chosen.items.find(t => t.ref===id);
  const context = rs => buildContext(frame(data,rs));
  function status(rule,changes={}) {
    const ex = frame(data,rows.map(t => ({...t,...changes[t.ref]})));
    return layoutChecks(ex,confirmedGroups(groups)).results.find(r => r.id==='WL-'+rule).status;
  }
  return {data,run,rows,chosen,summary,item,context,status,local:details.local};
}
const confirmed = example(true), pending = example(false);
for (const [label,b] of [['确认电源',confirmed],['未确认',pending]]) {
  test(`ADC ${label}：合法、全正面、复跑摆放逐字节相同`, () => {
    assert.deepEqual(check(b.data,b.rows),[]);
    assert.equal(b.chosen.items.length,20);
    assert.ok(b.chosen.items.every(i => i.side==='top'));
    assert.equal(json(b.run().rows),json(b.rows));
  });
}

test('D1 同脚最小电容贴脚，大电容在外；拉远小电容不能通过去耦检查', () => {
  const {item,status} = confirmed;
  assert.equal(item('C85').row,1);
  for (const id of ['C85','C84','C83']) assert.equal(item(id).target,'U1.3');
  for (const id of ['C84','C83']) assert.ok(item(id).y<item('C85').y && item(id).row>1);
  assert.equal(status('PWR-001'),'pass');
  assert.equal(status('PWR-001',{C85:{y:250}}),'fail');
});

test('D2 滤波电阻随支路，移回时钟出口会挡线', () => {
  const {item,status} = confirmed;
  for (const [r,c] of [['R30','C85'],['R31','C88']]) {
    assert.equal(item(r).edge,item(c).edge);
    assert.equal(item(r).target,item(c).target);
    assert.ok(item(r).row>item(c).row);
  }
  assert.equal(status('PART-011'),'pass');
  assert.equal(status('PART-011',{R31:{x:1605,y:750,rot:0}}),'fail');
});

test('相邻密脚的供电和信号支路留出两条默认线及三道净距', () => {
  const {rows,context,data} = confirmed, {parts} = context(rows);
  const {trackWidth,clearance} = data.board.规则;
  const rect = (ref,num) => parts.get(ref).pads.find(p => p.num===num).rect;
  for (const [ref,pin] of [['C89','34'],['R32','35']]) {
    assert.ok(rect(ref,'1').y1-rect('U1',pin).y2>=2*trackWidth+3*clearance);
  }
});

test('D3 合法、齐件、must、背面、全通、过孔、通道、整齐、线长、序号逐项优先', () => {
  const c = pending.chosen;
  const changes = [{errors:['冲突']},{reasons:{C85:'缺件'}},{must:['WL-PWR-001']},{back:c.back+1},
    {trial:{...c.trial,lines:[{ok:false}]}},{trial:{...c.trial,vias:c.trial.vias+1}},
    {blockedCount:c.blockedCount+1},{passes:c.passes-1},
    {trial:{...c.trial,length:c.trial.length+1}},{index:c.index+1},{}];
  const scores = changes.map(change => candidateScore({...c,...change}));
  for (const [i,a] of scores.slice(0,-1).entries()) {
    const b = scores[i+1], first = a.findIndex((v,j) => v!==b[j]);
    assert.ok(a[first]>b[first],`比较第 ${i+1} 项`);
  }
  assert.match(pending.summary,/候选（相对次选）/);
});

test('D4 两个变体底边首排两端各限 100 mil，过长的整排不可接受', () => {
  for (const {chosen,context,rows} of [confirmed,pending]) {
    const first = chosen.items.filter(i => i.edge==='下' && i.row===1);
    const pins = context(rows).parts.get('U1').pads.slice(0,12).map(p => p.at[0]);
    const fits = rs => {
      const ctx = context(rs);
      return first.every(i => {
        const box = ctx.parts.get(i.ref).bbox;
        return box.x1>=Math.min(...pins)-100 && box.x2<=Math.max(...pins)+100;
      });
    };
    assert.ok(first.length>=2 && fits(rows));
    assert.ok(!fits(rows.map(t => t.ref===first[0].ref ? {...t,x:t.x-500} : t)));
  }
});

test('D5 私网连齐，共享网只布指定目标，不把干线和地孔算进分母', () => {
  for (const {chosen,local,summary} of [confirmed,pending]) {
    const {lines,terminals} = chosen.trial;
    assert.equal(lines.length,20);
    assert.equal(local.total,lines.length);
    assert.equal(local.trunk,5);
    assert.match(summary,/局部引线 \d+\/20；接干线 5 个端子/);
    for (const {pad,target} of chosen.items) assert.ok(lines.some(l => l.pad===pad && l.target===target));
    assert.equal(lines.filter(l => l.net==='A3V3').length,1);
    assert.equal(terminals.find(t => t.pad==='C85.2').mode,'接地孔');
    assert.equal(terminals.find(t => t.pad==='R30.1').mode,'接干线');
    assert.ok(!terminals.some(t => lines.some(l => l.pad===t.pad || l.target===t.pad)));
  }
});

test('D6 不同边允许异向，同边同排旋转一颗电容触发检查', () => {
  const {item,status} = confirmed;
  assert.notEqual(item('C90').rot,item('C85').rot);
  assert.equal(item('C88').y,item('C85').y);
  assert.equal(status('DFM-002'),'pass');
  assert.equal(status('DFM-002',{C88:{rot:0}}),'fail');
});
