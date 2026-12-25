import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { importProject } from '../src/import/index.js';
import { exportEpro2 } from '../src/import/export.js';
import { setCopperLayers } from '../src/import/stackup.js';
import { liveRecords } from '../src/import/epru.js';
import { readZipEntries } from '../src/import/zip.js';
import { writeZip } from '../src/client/zip.js';
import { toDesignCopper } from '../src/client/readback.js';
import { material } from '../src/exam/pack.js';
import { frame, baseline } from '../src/exam/placement.js';
import { resize } from '../src/stages/size.js';
import { brokenPours } from '../src/stages/finish.js';
import { holeBody, libraryPads } from '../src/client/pcb-project.js';

import { pourRules } from '../src/route/ground.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';
import { flipAngle, placePoint, rotate } from '../src/geom/index.js';
import { findSkill } from '../src/verify/official.js';
import { buildFixture } from './fixtures/import/make-fixture.js';

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-four-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  return dir;
};
const rec = (type, id, body) => JSON.stringify({ type, ticket:9, id }) + '||' + JSON.stringify(body) + '|';
const layer = (id, use) => rec('LAYER', JSON.stringify(['LAYER', id]), { layerType:'SIGNAL', layerName:'L' + id, use, show:use });
const line = (id, net, layerId, a, b) => rec('LINE', id, { netName:net, layerId, width:10, startX:a[0], startY:a[1], endX:b[0], endY:b[1] });
const pour = (id, net, layerId) => rec('POUR', id, { netName:net, layerId, name:id, path:[['R',0,0,1500,1000,0,0]], pourType:{ pourType:'SOLID', fineness:8 }, keepIsland:false });
// 合成工程的 PCB 文档在记录流末尾，直接续写。
const append = (bytes, lines) => writeZip(readZipEntries(bytes).map(e =>
  [e.rawName, e.name.endsWith('.epru') ? e.data().toString() + lines.join('\n') + '\n' : e.data(), e.utf8]));
const inner = [layer(1,true), layer(2,true), layer(15,true), layer(16,true), layer(17,false), pour('p15','GND',15), pour('p16','VCC',16),
  line('i1','SIG',16,[800,-735],[800,-900]), line('i2','SIG',16,[800,-900],[1000,-900]),
  rec('FILL','f1',{ netName:'GND', layerId:2, path:[1200,-800,'L',1300,-800,1300,-900,1200,-900,1200,-800] }),
  rec('ARC','a1',{ netName:'VCC', layerId:1, width:10, startX:1200, startY:-500, endX:1300, endY:-500, angle:180 })];
const records = r => liveRecords(r.pcb.doc,'LINE').filter(l => l.body.layerId === 16).map(l => l.id);

test('四层板导入：层数、内层铺铜走线、填充块和圆弧都在', () => {
  const { design, geometry, report } = importProject(append(buildFixture(), inner));
  assert.equal(design.board.layers, 4);
  assert.deepEqual(design.board.inner, { 15:{ net:'GND', tracks:false }, 16:{ net:'VCC', tracks:true } });
  assert.deepEqual(design.pcb.tracks.filter(t => t.layer === 16).map(t => t.points), [[[800,265],[800,100],[1000,100]]]);
  assert.deepEqual(design.pcb.fills.map(f => [f.net, f.layer]), [['GND',2],['VCC',1]]);
  assert.ok(design.pcb.fills[1].points.length > 4);
  assert.ok(report.warnings.some(w => /2 处铜只参与/.test(w)));
  // 别的网络的线压在填充块上要报
  design.pcb.tracks.push({ net:'SIG', layer:2, width:10, points:[[1100,150],[1400,150]] });
  assert.ok(runDrcLite(design, geometry).errors.length);
});

test('六层板说清楚暂不支持', () => {
  const six = append(buildFixture(), [15,16,17,18].map(id => layer(id, true)));
  assert.throws(() => importProject(six), /6 层，暂只支持 2 层和 4 层/);
});

test('四层板写回：没动过的内层线留原记录，改了的才重写', t => {
  const base = append(buildFixture(), inner), { design, geometry } = importProject(base), dir = temp(t);
  const run = (d, name) => { const out = path.join(dir, name), r = exportEpro2({ base, design:d, geometry, out, preserveSilk:true }); assert.ok(r.ok, r.error); return importProject(out); };
  const same = run(design, 'same.epro2');
  assert.deepEqual(records(same), ['i1','i2']);
  assert.deepEqual(same.design.board, design.board);
  assert.deepEqual(same.design.pcb.fills, design.pcb.fills);
  const edited = structuredClone(design);
  edited.pcb.tracks.find(t => t.layer === 16).points.at(-1)[0] = 1100;
  const back = run(edited, 'edited.epro2');
  assert.equal(records(back)[0], 'i1');
  assert.ok(!records(back).includes('i2'));
  assert.deepEqual(back.design.pcb.tracks.find(t => t.layer === 16).points.at(-1), [1100,100]);
});

test('多板工程只改选中的板，另一块原样保留', t => {
  const base = buildFixture({ multi:true }), out = path.join(temp(t), 'multi.epro2');
  const { design, geometry } = importProject(base, { board:'乙板' });
  design.pcb.place.C1[0] += 100;
  design.pcb.tracks = []; design.pcb.vias = [];
  const r = exportEpro2({ base, design, geometry, out, preserveSilk:true });
  assert.ok(r.ok, r.error);
  assert.deepEqual(importProject(out, { board:'乙板' }).design.pcb.place.C1, design.pcb.place.C1);
  const other = b => importProject(b, { board:'甲板' }).design.pcb;
  assert.deepEqual(other(out), other(base));
  assert.throws(() => { delete design.meta.wishboard.import.source.board; const x = exportEpro2({ base, design, geometry, out:out + '2' }); if (!x.ok) throw Error(x.error); }, /--board/);
});

const skill = findSkill(), skip = { skip:!!skill.notFound };
test('空板写成四层：内层开关、铺铜和内层走线齐全', skip, t => {
  const base = buildFixture({ blank:true }), data = material(importProject(base).project, 'C', {});
  const board = { ...frame({}).design.board, ...data.board, 层数:4, 内层:{ 15:{ 网络:'GND', 走线:false }, 16:{ 网络:'VCC', 走线:true } } };
  const ex = frame({ ...data, board }, baseline(data)), out = path.join(temp(t), 'four.epro2');
  assert.deepEqual(ex.design.meta.layout.pours.map(p => [p.net, p.layers]), [['GND',[1,15,2]],['VCC',[16]]]);
  ex.design.pcb.tracks = [{ net:ex.design.parts.find(p => p.id === 'R1').pins[2], layer:16, width:10, points:[[1000,1000],[1200,1000]] }];
  const r = exportEpro2({ base, ...ex, out, initializeBlank:true, preserveSilk:true });
  assert.ok(r.ok, r.error);
  const back = importProject(out).design;
  assert.deepEqual(back.board.inner, ex.design.board.inner);
  assert.equal(back.pcb.tracks[0].layer, 16);
});

test('改层数：连号的物理顺序给内层让出位置，改回双层也成立', skip, () => {
  const E = createRequire(import.meta.url)(path.join(skill.dir, 'scripts/lib/eprj3.js'));
  const phys = (id, zIndex) => rec('LAYER_PHYS', JSON.stringify(['LAYER_PHYS', id]), { material:null, thickness:1, zIndex });
  const two = [layer(1,true), layer(2,true), layer(15,false), layer(16,false), phys(5,3), phys(1,4), phys(361,5), phys(2,6), phys(6,7)];
  const order = lines => lines.map(E.parseRecord).filter(r => r.head.type === 'LAYER_PHYS').sort((a, b) => a.body.zIndex - b.body.zIndex).map(r => JSON.parse(r.head.id)[1]);
  const four = setCopperLayers(two, E, 4);
  assert.deepEqual(order(four), [5,1,361,15,362,16,363,2,6]);
  assert.equal(setCopperLayers(four, E, 4), four);
  assert.deepEqual(order(setCopperLayers(four, E, 2)), [5,1,361,2,6]);
});

test('改尺寸时设四层：没给内层用途就铺主地网和引脚最多的电源网', t => {
  const dir = temp(t), put = (name, v) => fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(v)), get = name => JSON.parse(fs.readFileSync(path.join(dir, name + '.json')));
  const nets = [['GND','地',9],['3V3','电源',5],['5V','电源',2]].map(([网络,类型,n]) => ({ 网络, 类型, 引脚:Array(n).fill('R1.1') }));
  put('网络', nets); put('器件', []); put('板子', { width:2000, height:1000, 圆角:0, 安装孔:[] }); put('进度', { 当前:1 });
  assert.deepEqual(resize(dir, { layers:4 }).inner, { 15:{ net:'GND', tracks:false }, 16:{ net:'3V3', tracks:false } });
  resize(dir, { inner:{ 16:{ net:'5V', tracks:true } } });
  assert.deepEqual(get('板子').内层, { 15:{ 网络:'GND', 走线:false }, 16:{ 网络:'5V', 走线:true } });
  assert.throws(() => resize(dir, { inner:{ 16:{ net:'没有', tracks:true } } }), /没有名为/);
  assert.throws(() => resize(dir, { layers:6 }), /2 或 4/);
  assert.equal(resize(dir, { layers:2 }).layers, 2);
  assert.ok(!('内层' in get('板子')) && !('层数' in get('板子')));
});

test('内层电源铜被信号线切成两半：终审指出没接上的一边', () => {
  const pads = [{ num:'1', at:[0,0], width:60, height:60, layer:12, hole:30, shape:'ELLIPSE' }];
  const fp = ref => ({ ref, bbox:{ x1:-30, y1:-30, x2:30, y2:30 }, pads });
  const design = { board:{ width:1000, height:600, layers:4, inner:{ 15:{ net:'GND', tracks:false }, 16:{ net:'3V3', tracks:true } } }, powers:{ GND:'down', '3V3':'up' },
    parts:['J1','J2'].map(id => ({ id, pins:{ 1:'3V3' } })), meta:{ layout:{ pours:[{ net:'3V3', layers:[16], outline:[0,0,1000,600] }] } },
    pcb:{ rules:{}, place:{ J1:[200,300,0], J2:[800,300,0] }, tracks:[], vias:[] } };
  const geometry = { footprints:[fp('J1'), fp('J2')] }, broken = () => brokenPours(design, geometry, pourRules({}, true));
  assert.deepEqual(broken(), []);
  assert.ok(!connectivity(design, geometry).unconnected.includes('3V3'));
  design.pcb.tracks.push({ net:'A', layer:16, width:10, points:[[500,0],[500,600]] });
  assert.match(broken()[0].text, /J[12]\.1 没有接到/);
});

test('客户端回读内层走线；背面角度换算可逆', () => {
  const rb = { copperLayers:4, lines:[1,16,3].map(layer => ({ net:'A', layer, width:10, from:[0,0], to:[100,0] })) };
  assert.deepEqual(toDesignCopper(rb).tracks.map(t => t.layer).sort(), [1,16]);
  for (const a of [0,90,180,270,45]) assert.equal(flipAngle(flipAngle(a)), a);
});

test('封装画布原点不在 0：焊盘和外框都从原点量起，摆放不变', () => {
  const head = '"uuid":"fp-r"}|\n', canvas = rec('CANVAS','CANVAS',{ originX:-25, originY:40, unit:'mm' }) + '\n';
  const moved = writeZip(readZipEntries(buildFixture()).map(e =>
    [e.rawName, e.name.endsWith('.epru') ? e.data().toString().replace(head, head + canvas) : e.data(), e.utf8]));
  const a = importProject(buildFixture()), b = importProject(moved), at = r => r.geometry.footprints.find(f => f.ref === 'R1');
  assert.deepEqual(b.design.pcb.place, a.design.pcb.place);
  assert.deepEqual(at(b).pads.map(p => p.at), at(a).pads.map(({ at:[x, y] }) => [x + 25, y - 40]));
  assert.equal(at(b).bbox.x1, at(a).bbox.x1 + 25);
});

test('过孔环宽下限：原有过孔用到工程的 0.1 mm 时才放宽', () => {
  const rule = rec('RULE', JSON.stringify(['RULE','RADIUS','viaSize']), { ruleState:'DEFAULT', ruleContext:{ minRadius:7.874, defRadius:7.874, minInner:3.937, defInner:3.937 } });
  const via = rec('VIA','v9',{ netName:'VCC', centerX:400, centerY:-500, holeDiameter:7.874, viaDiameter:15.748, viaType:'NORMAL' });
  const ring = lines => importProject(append(buildFixture(), lines)).design.pcb.rules.minRing;
  assert.deepEqual([ring([rule]), ring([rule, via])], [4, 3.937]);
});

test('新建工程：背面器件放回客户端后，每个焊盘还在原来的位置和层', () => {
  const place = [775, 1309.803, 90], pads = [{ num: '1', at: [39.37, 10], layer: 2, angle: 30 }, { num: '2', at: [-39.37, 0], layer: 2 }, { num: '3', at: [0, 5], layer: 12, hole: 20 }];
  const lib = libraryPads(pads, true);
  assert.deepEqual(lib.map(p => [p.layer, p.angle]), [[1, -30], [1, 0], [12, 0]]);
  for (const [i, p] of lib.entries()) {
    // 客户端：背面器件的焊盘 = 位置 + 旋转(工程角度 + 180)·(−x, y)
    const [x, y] = rotate(-p.x, p.y, flipAngle(flipAngle(place[2])));
    const want = placePoint(place, pads[i].at);
    assert.ok(Math.hypot(place[0] + x - want[0], place[1] + y - want[1]) < 1e-6, p.num);
  }
  assert.deepEqual(libraryPads(pads, false).map(p => [p.x, p.y, p.layer]), [[39.37, 10, 2], [-39.37, 0, 2], [0, 5, 12]]);
});

test('新建工程：长圆孔按客户端认得的写法，长边顺着焊盘；不镀铜的孔照写', () => {
  const slot = { type: 'SLOT', width: 59.056, height: 27.56 }, hole = { holeType: 'SLOT', width: 59.056, height: 27.56 };
  assert.deepEqual(holeBody({ width: 43.3, height: 74.8, hole: slot }), { hole, relativeAngle: 90 });
  assert.deepEqual(holeBody({ width: 74.8, height: 43.3, hole: slot }), { hole, relativeAngle: 0 });
  assert.deepEqual(holeBody({ width: 60, height: 60, hole: 40 }), {});
  assert.deepEqual(holeBody({ width: 120, height: 120, hole: 120, plated: false }), { plated: false });
});

test('非贯穿过孔不能作为普通通孔导入', () => {
  const blind = rec('VIA','blind',{ netName:'SIG', centerX:500, centerY:-500, holeDiameter:12, viaDiameter:24, viaType:'BLIND' });
  assert.throws(() => importProject(append(buildFixture(), [...inner,blind])), /贯穿|通孔/);
});

test('内层网络在写回核对时也按引脚集合还原', t => {
  const base = append(buildFixture(), inner), { design, geometry } = importProject(base);
  const rename = n => n === 'VCC' ? 'PWR' : n;
  for (const p of design.parts) for (const pin in p.pins) p.pins[pin] = rename(p.pins[pin]);
  for (const x of [...design.pcb.tracks, ...design.pcb.fills, ...design.meta.layout.pours, design.board.inner[16], ...geometry.footprints.flatMap(f=>f.pads)]) if (x.net) x.net = rename(x.net);
  const r = exportEpro2({ base, design, geometry, out:path.join(temp(t),'renamed.epro2'), preserveSilk:true });
  assert.ok(r.ok, r.error);
});

test('不能把改掉的内层铺铜原样写回后报成功', t => {
  const base = append(buildFixture(), inner), { design, geometry } = importProject(base);
  design.meta.layout.pours = design.meta.layout.pours.filter(p=>p.net!=='VCC');
  const out = path.join(temp(t),'missing.epro2');
  assert.throws(() => { const r = exportEpro2({ base, design, geometry, out }); if (!r.ok) throw Error(r.error); }, /铺铜/);
});

test('只改一个内层的走线开关不能清掉已选网络', t => {
  const dir = temp(t), put = (name, v) => fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(v));
  put('网络', [{ 网络:'GND', 类型:'地', 引脚:['T1.1'] }]); put('器件', []); put('进度', { 当前:1 });
  put('板子', { width:2000, height:1000, 圆角:0, 安装孔:[], 层数:4, 内层:{ 15:{ 网络:'GND', 走线:false } } });
  const b = resize(dir, { inner:{ 15:{ tracks:true } } });
  assert.deepEqual(b.inner, { 15:{ net:'GND', tracks:true }, 16:{ net:null, tracks:false } });
});

test('内层矩形禁布区按原层读回并阻挡过孔', t => {
  const k = rec('REGION','iKeep',{ layerId:16, prohibitType:['VIA'], path:[['R',500,-400,100,100,0,0]] });
  const base = append(buildFixture(), [...inner,k]), { design, geometry } = importProject(base);
  const out = path.join(temp(t),'region.epro2');
  const r = exportEpro2({ base, design, geometry, out, preserveSilk:true });
  assert.ok(r.ok, r.error);
  const d = importProject(out).design;
  d.pcb.vias.push({ net:'SIG', at:[550,550], diameter:24, drill:12 });
  assert.equal(runDrcLite(d, geometry).byCode['DL-06'], 1);
});

test('四层板不能放宽底稿较严格的环宽下限', () => {
  const rule = rec('RULE', JSON.stringify(['RULE','RADIUS','viaSize']), { ruleState:'DEFAULT', ruleContext:{ minRadius:13, defRadius:13, minInner:6, defInner:6 } });
  const { design, geometry } = importProject(append(buildFixture(), [...inner,rule]));
  assert.equal(runDrcLite(design, geometry).byCode['DL-07'], 1);
});

test('内层走线小于底稿最小线宽要报错', () => {
  const rule = rec('RULE', JSON.stringify(['RULE','TRACK','size']), { ruleState:'DEFAULT', ruleContext:{ track:{ content:[{ stroMin:6, stroDef:8, stroMax:100 }] } } });
  const thin = rec('LINE','thin',{ netName:'SIG', layerId:15, width:4, startX:500, startY:-450, endX:600, endY:-450 });
  const { design, geometry } = importProject(append(buildFixture(), [...inner,rule,thin]));
  assert.ok(runDrcLite(design, geometry).errors.some(e=>/线宽/.test(e.text)));
});

test('非矩形板按真实面积认出覆盖整板的唯一内层', () => {
  const path = [0,0,'L',1500,0,1500,-200,300,-200,300,-1000,0,-1000,0,0];
  const base = append(buildFixture(), [layer(15,true),layer(16,true),
    rec('POLY','outline',{ layerId:11, polyType:'BOARD_OUTLINE', width:0.2, path }),
    rec('POUR','plane',{ netName:'GND', layerId:15, path:[path] })]);
  const { design } = importProject(base);
  assert.deepEqual(design.board.inner[15], { net:'GND', tracks:false });
  assert.equal(design.board.inner[16].net, null);
});

test('底层器件原角度为零，旋转后四层写回再导入', t => {
  const base = append(buildFixture(), inner), { design, geometry } = importProject(base);
  design.pcb.place.R2[2] = 180;
  const out = path.join(temp(t),'bottom.epro2');
  const r = exportEpro2({ base, design, geometry, out, preserveSilk:true });
  assert.ok(r.ok, r.error);
  const back = importProject(out);
  assert.equal(back.design.meta.wishboard.bottomParts.R2.angle, 0);
  assert.deepEqual(back.design.pcb.place.R2, design.pcb.place.R2);
});

test('底稿内层固定铜被挪动不能通过写回核对', t => {
  const base = append(buildFixture(), [...inner,rec('FILL','fixed',{netName:'SIG',layerId:16,path:[['R',500,-400,30,30,0,0]]})]);
  const { design, geometry } = importProject(base);
  design.pcb.fills.find(f=>f.layer===16).points[0][0] += 10;
  const out = path.join(temp(t),'fixed.epro2');
  assert.throws(() => { const r = exportEpro2({ base, design, geometry, out }); if (!r.ok) throw Error(r.error); }, /固定铜|填充块/);
});

test('同一位置换网的新过孔不继承旧孔的内层设置', t => {
  const hole = rec('VIA','v_sig',{ netName:'SIG', centerX:800, centerY:-735, holeDiameter:12, viaDiameter:24, viaType:'NORMAL', unusedInnerLayers:[15] });
  const base = append(buildFixture(), [...inner,hole]), { design, geometry } = importProject(base);
  design.pcb.tracks = [];
  const out = path.join(temp(t),'via.epro2');
  design.pcb.vias[0].net = 'GND';
  const r = exportEpro2({ base, design, geometry, out, preserveSilk:true });
  assert.ok(r.ok, r.error);
  const v = liveRecords(importProject(out).pcb.doc,'VIA').find(v=>v.body.netName==='GND');
  assert.deepEqual(v.body.unusedInnerLayers, []);
});

test('器件自带的定位孔和铣槽当成没有网络的孔，线压上去要报', () => {
  const cut = (id, p) => rec('FILL', id, { netName:'', layerId:12, width:0.2, path:p });
  // 封装文档在记录流前面，插在第一个 FOOTPRINT 的 META 之后
  const bytes = writeZip(readZipEntries(buildFixture()).map(e => {
    if (!e.name.endsWith('.epru')) return [e.rawName, e.data(), e.utf8];
    const lines = e.data().toString().split('\n'), at = lines.findIndex(l => l.includes('"docType":"FOOTPRINT"'));
    assert.ok(at >= 0);
    lines.splice(at + 2, 0, cut('peg', ['CIRCLE',300,0,20]), cut('mill', [[400,10,'L',440,10,'ARC',-180,440,-10,'L',400,-10,'ARC',-180,400,10]]));
    return [e.rawName, lines.join('\n'), e.utf8];
  }));
  const { design, geometry } = importProject(bytes), f = geometry.footprints.find(f => f.pads.some(p => p.num === '孔1'));
  const [peg, mill] = f.pads.filter(p => /^孔/.test(p.num));
  assert.deepEqual([peg.width, peg.height, peg.hole, peg.plated, peg.net], [40, 40, 40, false, undefined]);
  assert.deepEqual([mill.hole.type, Math.round(mill.width), Math.round(mill.height)], ['SLOT', 60, 20]);
  const c = placePoint(design.pcb.place[f.ref], peg.at);
  design.pcb.tracks.push({ net:'SIG', layer:1, width:10, points:[[c[0]-60,c[1]],[c[0]+60,c[1]]] });
  const hit = () => runDrcLite(design, geometry).errors.some(e => e.text.includes(f.ref + '.孔1'));
  assert.ok(hit());
  // 孔边离铜要 0.3 mm，比普通间距大
  const move = gap => { design.pcb.tracks.at(-1).points = [-60,60].map(x => [c[0]+x, c[1]+20+5+gap]); };
  design.pcb.rules = { ...design.pcb.rules, clearance:6 };
  move(11); assert.ok(hit());
  move(12.5); assert.ok(!hit());
});

test('多边形焊盘按真实大小读：矩形的写宽高，异形的留轮廓，线压上去要报', () => {
  const poly = (id, n, x, y, path) => rec('PAD', id, { num:n, centerX:x, centerY:y, padAngle:0, layerId:1, hole:null, plated:true, defaultPad:{ padType:'POLYGON', path } });
  const bytes = writeZip(readZipEntries(buildFixture()).map(e => {
    if (!e.name.endsWith('.epru')) return [e.rawName, e.data(), e.utf8];
    const lines = e.data().toString().split('\n'), at = lines.findIndex(l => l.includes('"docType":"FOOTPRINT"'));
    lines.splice(at + 2, 0, poly('pa','A1',300,10,[288,-15,'L',288,35,312,35,312,-15,288,-15]), poly('pb','L1',400,0,[390,-10,'L',390,60,410,60,410,10,460,10,460,-10,390,-10]));
    return [e.rawName, lines.join('\n'), e.utf8];
  }));
  const { design, geometry } = importProject(bytes), f = geometry.footprints.find(f => f.pads.some(p => p.num === 'A1'));
  const [a, l] = ['A1','L1'].map(n => f.pads.find(p => p.num === n));
  assert.deepEqual([a.at, a.width, a.height, a.shape], [[300,10], 24, 50, undefined]);
  assert.deepEqual([l.width, l.height, l.points.length > 5], [70, 70, true]);
  const hits = (n, q) => {
    const d = structuredClone(design), c = placePoint(d.pcb.place[f.ref], q);
    d.pcb.tracks = [{ net:'SIG', layer:1, width:6, points:[c, [c[0] + 1, c[1]]] }];
    return runDrcLite(d, geometry).errors.some(e => e.text.includes(`${f.ref}.${n}`));
  };
  assert.ok(hits('A1', [292,30]));
  assert.ok(hits('L1', [455,0]));
  assert.ok(!hits('L1', [445,45])); // 异形焊盘的缺口里没有铜
});
