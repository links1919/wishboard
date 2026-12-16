import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openProject, readSchematic, readPcb } from '../src/import/index.js';
import { liveRecords } from '../src/import/epru.js';
import { classify } from '../src/lint/context.js';
import { buildFixture } from './fixtures/import/make-fixture.js';

const meta = (p,id) => liveRecords(p.docs.find(d => d.uuid === id),'META')[0].body;
function add(doc,type,id,body) {
  const key = type+'\x01'+id;
  doc.order.push(key);
  doc.records.set(key,{ type,id,body });
}

test('只有 Name 的电源标识，地和正电源；镜像不改变竖直引脚的上下顺序', () => {
  for (const [name,direction] of [['GND','down'],['3.3V','up']]) {
    const p = openProject(buildFixture()), dev = meta(p,'dev-gnd');
    delete dev.attributes['Global Net Name'];
    dev.attributes.Name = name; dev.title = 'flag';
    meta(p,'sym-gnd').docType = 18;
    const page = p.docs.find(d => d.docType === 'SCH_PAGE');
    liveRecords(page,'COMPONENT').find(c => c.id === 's_c1').body.isMirror = true;
    const s = readSchematic(p);
    assert.equal(s.powerNets[name],direction);
    assert.deepEqual(s.nets.find(n => n.name === name).pins.sort(),['C1.2','J1.2','R2.2']);
  }
});

test('无位号短接符号按两个引脚端点连通，不增加物理脚', () => {
  const p = openProject(buildFixture()), page = p.docs.find(d => d.docType === 'SCH_PAGE');
  meta(p,'sym-2pin').docType = 22;
  add(page,'COMPONENT','bridge',{ x:300,y:-100,partId:'part1' });
  add(page,'ATTR','symbol',{ parentId:'bridge', key:'Symbol', value:'sym-2pin' });
  const sch = readSchematic(p);
  assert.equal(sch.parts.length,4);
  assert.ok(sch.nets.some(n => n.pins.includes('R1.1') && n.pins.includes('R1.2')));
});

test('旧 PAD_NET 只有存在同脚当前封装记录时才过滤', () => {
  const p = openProject(buildFixture()), pcb = p.docs.find(d => d.docType === 'PCB');
  const { lib } = readSchematic(p);
  const pad = liveRecords(lib.footprints.get('fp-r'),'PAD').find(r => String(r.body.num) === '1');
  add(pcb,'PAD_NET',JSON.stringify(['PAD_NET','pc_r1','1',pad.id]),{ padNet:'new' });
  const result = readPcb(p,lib);
  assert.equal(result.skipped.length,1);
  assert.deepEqual(result.padNets.filter(n => n.comp === 'pc_r1').map(n => n.net).sort(),['SIG','new']);
});

test('只对两脚电感量优先于 U 位号', () => {
  const kind = (value,n=2) => classify({ id:'U7', value, pins:Array(n).fill('x') });
  for (const v of ['2.2uH','10µH','1mH']) assert.equal(kind(v),'inductor');
  assert.equal(kind('2.2uF'),'ic');
  assert.equal(kind('2.2uH',3),'ic');
});
