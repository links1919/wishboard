import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TEST_DIR, REPO_ROOT } from './helpers.js';
import { importProject } from '../src/import/index.js';
import { readZipEntries } from '../src/import/zip.js';
import { writeZip } from '../src/client/zip.js';
import { liveRecords } from '../src/import/epru.js';
import { buildEpro2, exportEpro2 } from '../src/import/export.js';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { material } from '../src/exam/pack.js';
import { frame, baseline } from '../src/exam/placement.js';
import { findSkill } from '../src/verify/official.js';

const fixture = path.join(TEST_DIR, 'fixtures/import/mini.epro2');
const base = fs.readFileSync(fixture);
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function editStream(bytes, edit) {
  return writeZip(readZipEntries(bytes).map(e => [e.rawName,
    e.name.endsWith('.epru') ? edit(e.data().toString()) : e.data(), e.utf8]));
}

test('空板从原理图复用器件和封装', {skip:!!findSkill().notFound}, t=>{
  const base = buildFixture({blank:true}), src = importProject(base);
  const data = material(src.project,'C',{});
  const out = path.join(temp(t),'copy.epro2');
  const result = exportEpro2({base,out,...frame(data,baseline(data)),initializeBlank:true,preserveSilk:true});
  assert.ok(result.ok,result.error);
  const back = importProject(out);
  assert.ok(back.cmp.ok);
  assert.deepEqual(back.pcb.comps.map(c=>c.uid),src.sch.parts.map(p=>p.uid));
  // 铺铜边界多套一层数组，否则嘉立创重铺时出错。
  assert.ok(back.pcb.pours.length);
  assert.ok(back.pcb.pours.every(p=>Array.isArray(p.path[0])));
});

test('空板写回：没起名的线用嘉立创的自动名，阻值容值和通道编号跟着原理图', {skip:!!findSkill().notFound}, t=>{
  // 换成客户端的 e 编号和占位记录，去掉 SIG 标签，器件库里电阻默认 1k（R1 在图上改成了 10k）。
  const skip = (type,max) => line => `${JSON.stringify({type:'ELE_PLACEHOLDER',ticket:1,id:'skip'+type})}||${JSON.stringify({dataType:type,max})}|\n${line}`;
  const ids = {s_j1:'e21',s_r1:'e22',s_c1:'e23',s_r2:'e24'};
  const base = editStream(buildFixture({blank:true}), text=>text
    .replace(/"(s_(?:j1|r1|c1|r2))"/g,(_,id)=>`"${ids[id]}"`).replace(/"w([1-6])"/g,'"e10$1"')
    .replace(/"value":"SIG(NAL)?"/g,'"value":""')
    .replace(/^\{"type":"WIRE".*$/m,skip('WIRE',100)).replace(/^\{"type":"COMPONENT".*"id":"e21".*$/m,skip('COMPONENT',20))
    .replace('"Supplier Part":"C000002"','"Supplier Part":"C000002","Value":"1k"'));
  const src = importProject(base);
  assert.deepEqual([...src.sch.autoNames],[['N_R1_2','$1N103']]);
  // 编号不是 e 格式、前面也没有占位（我们画的图、云端导出的图）：一样按顺序数。
  const hex = importProject(editStream(buildFixture({blank:true}),text=>text.replace(/"value":"SIG(NAL)?"/g,'"value":""')));
  assert.deepEqual([...hex.sch.autoNames],[['N_R1_2','$1N3']]);
  const data = material(src.project,'C',{});
  const out = path.join(temp(t),'copy.epro2');
  const result = exportEpro2({base,out,...frame(data,baseline(data)),initializeBlank:true,preserveSilk:true});
  assert.ok(result.ok,result.error);
  const back = importProject(out);
  assert.ok(back.cmp.ok);
  const nets = new Set(liveRecords(back.pcb.doc,'PAD_NET').map(r=>r.body.padNet));
  assert.deepEqual([...nets].sort(),['$1N103','GND','VCC']);
  const attrs = Object.fromEntries(liveRecords(back.pcb.doc,'COMPONENT').map(r=>[r.body.attrs['Unique ID'],r.body.attrs]));
  assert.equal(attrs.gge0002.Value,'10k');
  assert.equal(attrs.gge0003.Value,'100nF');
  assert.deepEqual(Object.values(attrs).map(a=>a['Channel ID']).sort(),['$1e21','$1e22','$1e23','$1e24']);
});

test('终审写回保留底稿丝印', t => {
  const {design,geometry,pcb} = importProject(base);
  const out = path.join(temp(t),'copy.epro2');
  assert.ok(exportEpro2({base,design,geometry,out,preserveSilk:true}).ok);
  assert.deepEqual(importProject(out).pcb.strings,pcb.strings);
});

test('export-epro2 自对照：读回摆放、铜、安装孔、板框、铺铜和正文外的附件一致，输出可复现', () => {
  const r = importProject(base);
  const built = buildEpro2(base, r.design, r.geometry);
  assert.deepEqual(built.bytes, buildEpro2(base, r.design, r.geometry).bytes);
  const report = built.verify(built.bytes);
  assert.equal(report.compare, '持平');
  assert.deepEqual(report.removed, { LINE: 7, VIA: 1, STRING: 1, REGION: 1, TEARDROP: 1 });
  const q = importProject(built.bytes);
  assert.deepEqual(q.design.pcb, r.design.pcb);
  assert.deepEqual(q.geometry, r.geometry);
  assert.deepEqual(q.pcb.vias.find(v => !v.net), r.pcb.vias.find(v => !v.net));
  assert.deepEqual(q.pcb.outlineRec, r.pcb.outlineRec);
  assert.deepEqual(q.pcb.pours, r.pcb.pours);
  assert.deepEqual(q.design.meta.layout.keepouts, r.design.meta.layout.keepouts);
  assert.equal(q.pcb.teardrops.length + q.pcb.strings.length, 0);
  const other = bytes => readZipEntries(bytes).filter(e => !e.name.endsWith('.epru')).map(e => [e.name, e.utf8, e.data()]);
  assert.deepEqual(other(built.bytes), other(base));
});

test('export-epro2 翻面：顶底层互换、四个方向、ATTR 锚点和层、异位号按 UID 移动', () => {
  const input = editStream(base, text => text.replace('"parentId":"pc_r2","key":"Designator"',
    '"parentId":"pc_r2","layerId":4,"x":900,"y":-710,"angle":270,"key":"Designator"'));
  for (const angle of [0, 90, 180, 270]) {
    const { design: d, geometry: g } = importProject(input);
    d.pcb.place.J1 = [220, 480, angle];
    d.pcb.place.R2 = [930, 335, angle];
    d.pcb.place.R1[2] = angle;
    d.meta.wishboard.bottomParts = { R1: { side: 'bottom' } };
    for (const f of g.footprints.filter(f => ['R1', 'R2'].includes(f.ref))) {
      for (const p of f.pads) { p.at[0] *= -1; p.layer = 3 - p.layer; }
    }
    const result = buildEpro2(input, d, g);
    assert.equal(result.verify(result.bytes).flipped, 2);
    const q = importProject(result.bytes);
    assert.deepEqual(q.design.pcb.place, d.pcb.place);
    assert.equal(q.refmap.schToPcb.get('J1').designator, 'P1');
    assert.equal(q.refmap.schToPcb.get('R1').angle, (360 - angle) % 360);
    assert.equal(q.refmap.schToPcb.get('R2').side, 'top');
    const attr = liveRecords(q.pcb.doc, 'ATTR').find(r => r.body.value === 'R2').body;
    assert.deepEqual([attr.layerId, attr.angle], [3, angle]);
    assert.deepEqual([attr.x, attr.y], [[920, -665], [930, -675], [940, -665], [930, -655]][angle / 90]);
  }
});

test('export-epro2 网络按引脚集合改名，线和孔均使用 PCB 名；引脚改变、未知铜网络拒写', () => {
  const { design: d, geometry: g } = importProject(base);
  for (const part of d.parts) for (const n in part.pins) if (part.pins[n] === 'SIGNAL') part.pins[n] = '新名';
  for (const item of [...d.pcb.tracks, ...d.pcb.vias, ...g.footprints.flatMap(f => f.pads)]) if (item.net === 'SIGNAL') item.net = '新名';
  const result = buildEpro2(base, d, g);
  assert.equal(result.verify(result.bytes).renamed, 1);
  const q = importProject(result.bytes);
  assert.equal(q.pcb.segs.filter(s => s.net === 'SIG').length, 4);
  assert.ok(q.pcb.vias.some(v => v.net === 'SIG'));
  d.pcb.tracks[0].net = 'UNKNOWN';
  assert.throws(() => buildEpro2(base, d, g), /UNKNOWN/);
  d.parts.find(p => p.id === 'R1').pins[2] = 'NC';
  assert.throws(() => buildEpro2(base, d, g), /引脚集合/);
});

test('export-epro2 不覆盖底稿、相对路径、硬链接和已有输出', t => {
  const dir = temp(t);
  const file = path.join(dir, 'base.epro2');
  fs.writeFileSync(file, base);
  const link = path.join(dir, 'link.epro2');
  fs.linkSync(file, link);
  const out = path.join(dir, 'new.epro2');
  fs.writeFileSync(out, 'old');
  const args = { base: file, ...importProject(base) };
  for (const name of [file, path.relative(process.cwd(), file), link, out]) {
    assert.throws(() => exportEpro2({ ...args, out: name }), /拒绝覆盖/);
  }
  assert.equal(fs.readFileSync(out, 'utf8'), 'old');
  assert.deepEqual(fs.readFileSync(file), base);
  assert.throws(() => exportEpro2({ ...args, out: file.slice(0, -1) + 'x', design: { ...args.design, parts: [] } }), /缺少/);
});

test('export-epro2 读回不一致隔离为 .invalid，不能覆盖；非 PCB 改动也能识别', t => {
  const out = path.join(temp(t), 'bad.epro2');
  const { design, geometry } = importProject(base);
  const built = buildEpro2(base, design, geometry);
  assert.throws(() => built.verify(editStream(built.bytes, text => '\n' + text)), /非 PCB/);
  design.pcb.tracks[0].points[0][0] += 0.05;
  assert.throws(() => built.verify(built.bytes), /端点/);
  design.pcb.tracks[0].points[0][0] -= 0.05;
  geometry.footprints[0].pads[0].width = 4000;
  geometry.footprints[0].pads[0].height = 4000;
  const args = { base: fixture, out, design, geometry };
  const result = exportEpro2(args);
  assert.equal(result.ok, false);
  assert.match(result.error, /drc-lite/);
  assert.ok(!fs.existsSync(out) && fs.existsSync(out + '.invalid'));
  assert.throws(() => exportEpro2(args), /拒绝覆盖/);
});

test('wish export-epro2 CLI：改名、原点回退、替换禁铺区，读回成功', t => {
  const dir = temp(t);
  const { design, geometry } = importProject(base);
  delete design.meta.wishboard.import;
  design.meta.layout.keepouts = [{ rect: [1100, 700, 1260, 820], layers: 'all', prohibit: ['POUR'] }];
  for (const [name, obj] of Object.entries({ design, geometry })) fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
  const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin/wish.js'), 'export-epro2', '--design', 'design', '--geometry', 'geometry', '--base', fixture, '--title', '新板', '--out', 'new.epro2'], { cwd: dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(JSON.parse(run.stdout).ok, true);
  const q = importProject(path.join(dir, 'new.epro2'));
  assert.equal(q.project.title, '新板');
  assert.deepEqual(q.design.meta.layout.keepouts[0].rect, design.meta.layout.keepouts[0].rect);
});

test('export-epro2 拒绝错误 UID；旧版本不复活，未知记录原样保留并计数', () => {
  const { design, geometry } = importProject(base);
  const broken = editStream(base, s => s.replace('"Unique ID":"gge0004"', '"Unique ID":"other"'));
  assert.throws(() => buildEpro2(broken, design, geometry), /Unique ID/);
  const extra = '{"type":"UNFAMILIAR","ticket":3,"id":"e900"}||{"note":"a||b","refs":["str1"]}|';
  const revised = editStream(base, s => s.replace(/[^\n]*"type":"STRING"[^\n]*/, line =>
    [extra, line.replace('MINI', 'OLD'), line].join('\n')));
  const result = buildEpro2(revised, design, geometry);
  assert.deepEqual(result.verify(result.bytes).unknown, [['UNFAMILIAR', 1]]);
  const q = importProject(result.bytes);
  assert.equal(q.pcb.strings.length, 0);
  assert.ok(q.pcb.segs.every(s => Number(s.id.slice(1)) > 900));
  assert.ok(result.bytes.includes(extra));
});
