import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyEdits } from '../src/sch/edit.js';
import { readSheet } from '../src/sch/sheet.js';
import { blankProject } from '../src/sch/blank.js';
import { run } from '../src/sch/cli-edit.js';
import { importProject } from '../src/import/index.js';
import { readZipEntries } from '../src/import/zip.js';
import { buildFixture } from './fixtures/import/make-fixture.js';

// 假器件：C1 是电阻（1 左 2 右），C2 是四脚芯片（左 1、2，右 3、4，间距 10），C3 与 C1 引脚相同、参数不同，C4 左侧三脚挨着。
const line = (type, id, body, i) => `${JSON.stringify({ type, ticket: i + 1, id })}||${JSON.stringify(body)}|`;
const doc = (docType, uuid, rows) => ({ type: docType, uuid, text: [`{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, uuid })}|`, ...rows.map((r, i) => line(...r, i))].join('\n') });
const symbol = (uuid, box, pins) => doc('SYMBOL', uuid, [['META', 'META', { title: uuid, docType: 2 }], ['PART', 'p1', {}],
  ['RECT', 'r', { partId: 'p1', dotX1: box[0], dotY1: box[1], dotX2: box[2], dotY2: box[3] }],
  ...pins.flatMap(([num, name, x, y, rotation]) => [['PIN', 'n' + num, { partId: 'p1', x, y, length: 10, rotation }],
    ['ATTR', 'a' + num, { parentId: 'n' + num, key: 'Pin Number', value: num }], ['ATTR', 'b' + num, { parentId: 'n' + num, key: 'Pin Name', value: name }]])]);
const two = [['1', '1', -20, 0, 0], ['2', '2', 20, 0, 180]];
const parts = {
  C1: ['r', symbol('sym-r', [-10, -4, 10, 4], two), { Name: '={Value}', Value: '10k', Designator: 'R?' }],
  C2: ['u', symbol('sym-u', [-30, -15, 30, 15], [['1', 'VIN', -40, -5, 0], ['2', 'EN', -40, 5, 0], ['3', 'OUT', 40, -5, 180], ['4', 'GND', 40, 5, 180]]), { Name: 'LDO', Designator: 'U?' }],
  C4: ['u4', symbol('sym-u4', [-35, -20, 35, 20], [['1', 'GND', -45, -10, 0], ['2', 'VOUT', -45, 0, 0], ['3', 'VIN', -45, 10, 0]]), { Name: 'LDO', Designator: 'U?' }],
  C3: ['r3', symbol('sym-r3', [-10, -4, 10, 4], two), { Name: '={Value}', Value: '1k', Designator: 'R?' }]
};
const part = code => {
  const [id, sym, attributes] = parts[code] ?? assert.fail('没有 ' + code);
  return { code, device: 'dev-' + id, docs: [sym, doc('DEVICE', 'dev-' + id, [['META', 'META', { title: 'dev-' + id, attributes: { ...attributes, Symbol: sym.uuid, 'Supplier Part': code } }]])] };
};
const blank = blankProject({ name: '测试板' });
const edit = (source, ...edits) => {
  const r = applyEdits(source, edits, { part });
  assert.deepEqual(r.errors, []);
  return r;
};
const add = (ref, x, y, more = {}) => ({ op: 'add', ref, part: 'C1', at: [x, y], ...more });
const pinOf = (sheet, name) => { const [r, n] = name.split('.'); return sheet.parts.find(p => p.ref === r).pins.find(p => p.num === n); };
const nets = r => Object.fromEntries(Object.entries(r.sheet.nets).map(([k, v]) => [k, v.join(' ')]));

test('读合成工程：引脚坐标、朝向、网络，空改时字节不变', () => {
  const file = buildFixture(), s = readSheet(file);
  assert.deepEqual(s.parts.map(p => p.ref), ['J1', 'R1', 'C1', 'R2']);
  assert.deepEqual(pinOf(s, 'C1.1').at, [500, -70]);
  assert.equal(pinOf(s, 'C1.1').net, 'VCC');
  assert.deepEqual(s.nets.GND, ['C1.2', 'J1.2', 'R2.2']);
  assert.equal(s.powers.length, 3);
  assert.equal(s.wires.find(w => w.id === 'w6').net, s.wires.find(w => w.id === 'w3').net);
  const r = edit(file);
  assert.ok(r.bytes.equals(file));
  assert.deepEqual(r.did, ['网络没有变化']);
});

test('空工程：一页空图、A4 图框、没有个人信息；错误的名字要拒绝', () => {
  const s = readSheet(blank);
  assert.deepEqual([s.page, s.parts, s.area], ['P1', [], [0, -825, 1170, 0]]);
  assert.match(s.stream, /"docType":"BOARD"/);
  assert.doesNotMatch(s.stream, /nickname|username|avatar/);
  assert.throws(() => blankProject({ name: 'a/b' }), /工程名/);
});

test('add：按编号、照已有器件；库文档只嵌一次，其余记录逐字节保留', () => {
  const r = edit(blank, add('R1', 200, -400), add('R?', 200, -300, { value: '4.7k', rot: 90 }), { op: 'add', ref: 'R3', like: 'R2', at: [300, -300] },
    { op: 'add', ref: 'U1', part: 'C2', at: [500, -400], mirror: true });
  const [r1, r2, r3, u1] = r.sheet.parts;
  assert.deepEqual([r1.ref, r2.ref, r2.value, r3.value, r3.rot], ['R1', 'R2', '4.7k', '4.7k', 90]);
  assert.deepEqual([pinOf(r.sheet, 'R1.1').at, pinOf(r.sheet, 'R1.1').out, pinOf(r.sheet, 'R2.1').at, pinOf(r.sheet, 'R2.1').out], [[180, -400], [-1, 0], [200, -280], [0, 1]]);
  assert.deepEqual([pinOf(r.sheet, 'U1.1').at, pinOf(r.sheet, 'U1.1').out], [[540, -405], [1, 0]]);
  assert.equal(new Set([r1, r2, r3, u1].map(p => p.uid)).size, 4);
  assert.equal(r.sheet.stream.split('"uuid":"dev-r"').length, 2);
  for (const l of readSheet(blank).stream.split('\n')) assert.ok(r.sheet.stream.includes(l + '\n') || !l);
  assert.match(r.did.join(), /编号 C1 的参数是 10k/);
});

test('wire：接引脚、补拐点；T 形接入时拆开线段并成一组，客户端才算连通', () => {
  const r = edit(blank, add('R1', 200, -400), add('R2', 400, -400), add('R3', 300, -300, { rot: 90 }),
    { op: 'wire', points: ['R1.2', 'R2.1'], net: 'SIG' }, { op: 'wire', points: ['R3.2', [300, -400]] }, { op: 'wire', points: ['R1.1', 'R3.1'] });
  assert.deepEqual(nets(r), { SIG: 'R1.2 R2.1 R3.2', N_R1_1: 'R1.1 R3.1' });
  const sig = r.sheet.wires.filter(w => w.net === 'SIG');
  assert.equal(sig.length, 1);
  assert.ok(sig[0].lines.every(([a, b, c, d]) => a === c || b === d));
  assert.equal(sig[0].lines.filter(([a, b, c, d]) => a === 300 && b === -400 || c === 300 && d === -400).length, 3);
  assert.match(r.did[5], /补了 1 个拐点/);
});

test('wire：把两个名字接在一起时只留一个并说清楚；重合的线不重复画', () => {
  const base = edit(blank, add('R1', 200, -400), add('R2', 200, -300), { op: 'label', net: 'AA', at: 'R1.2' }, { op: 'label', net: 'BB', at: 'R2.2' });
  const r = edit(base.bytes, { op: 'wire', points: ['R1.2', 'R2.2'] });
  assert.match(r.did[0], /AA 和 BB 接在了一起/);
  assert.equal(Object.values(r.sheet.nets).filter(p => p.length === 2).length, 1);
  const again = edit(r.bytes, { op: 'wire', points: ['R1.2', 'R2.2'] });
  assert.match(again.did[0], /重合/);
  assert.deepEqual(again.sheet.wires, r.sheet.wires);
});

test('label、power、connect：从引脚往外画，不压器件；connect 跳过已经接好的', () => {
  const r = edit(blank, { op: 'add', ref: 'U1', part: 'C2', at: [500, -400] }, add('R1', 300, -400),
    { op: 'power', net: 'GND', at: 'U1.4' }, { op: 'connect', net: '+5V', pins: ['U1.1', 'R1.1'] },
    { op: 'connect', net: 'LONG_ENABLE', pins: ['U1.2', 'R1.2'] }, { op: 'connect', net: 'LONG_ENABLE', pins: ['U1.2'] });
  assert.deepEqual(nets(r), { '+5V': 'R1.1 U1.1', GND: 'U1.4', LONG_ENABLE: 'R1.2 U1.2' });
  const body = r.sheet.parts[0].box, tag = r.sheet.wires.find(w => w.lines.some(l => l.join().includes('460,-395')));
  assert.ok(tag.lines[0].every((v, i) => i % 2 || v <= body[0]));
  assert.ok(tag.labels[0].at[0] < body[0] - 50);
  assert.ok(r.sheet.powers.every(p => r.sheet.parts.every(q => p.box[0] >= q.box[2] || p.box[2] <= q.box[0] || p.box[1] >= q.box[3] || p.box[3] <= q.box[1])));
  assert.match(r.did[5], /U1\.2 本来就在这个网络上/);
});

test('label 写在已有的线上：没名字就起名，有名字就改名', () => {
  const r = edit(blank, add('R1', 200, -400), add('R2', 400, -400), { op: 'wire', points: ['R1.2', 'R2.1'] }, { op: 'label', net: 'A', at: [300, -400] }, { op: 'label', net: 'B', at: 'R2.1' });
  assert.deepEqual(nets(r), { B: 'R1.2 R2.1' });
  assert.match(r.did[4], /原来叫 A/);
});

test('move：说出断开的引脚；转向后文字重新摆', () => {
  const base = edit(blank, add('R1', 200, -400), add('R2', 300, -400), { op: 'wire', points: ['R1.2', 'R2.1'] });
  const r = edit(base.bytes, { op: 'move', ref: 'R2', at: [320, -300], rot: 90 });
  assert.match(r.did[0], /断开 R2\.1（原 N_R1_2）/);
  assert.deepEqual([r.sheet.parts[1].at, r.sheet.parts[1].rot, r.sheet.nets], [[320, -300], 90, {}]);
});

test('remove：wires 连同只剩一头的线和符号一起删，别人的网名留着', () => {
  const base = edit(blank, add('R1', 200, -400), add('R2', 400, -400), add('R3', 300, -300, { rot: 90 }), { op: 'power', net: 'GND', at: 'R1.1' },
    { op: 'wire', points: ['R1.2', 'R2.1'], net: 'SIG' }, { op: 'wire', points: ['R3.2', [300, -400]] });
  const r = edit(base.bytes, { op: 'remove', ref: 'R1', wires: true });
  assert.deepEqual(r.sheet.powers, []);
  assert.deepEqual(nets(r), { SIG: 'R2.1 R3.2' });
  const last = edit(r.bytes, { op: 'remove', ref: 'R3', wires: true });
  assert.deepEqual(nets(last), { SIG: 'R2.1' });
  assert.doesNotMatch(last.sheet.stream, /"Designator","value":"R3"/);
  assert.equal(edit(base.bytes, { op: 'remove', ref: 'R1' }).sheet.wires.length, base.sheet.wires.length);
});

test('set：改值、改位号、换型号，Unique ID 不变', () => {
  const base = edit(blank, add('R1', 200, -400), { op: 'label', net: 'A', at: 'R1.1' });
  const r = edit(base.bytes, { op: 'set', ref: 'R1', value: '22k' }, { op: 'set', ref: 'R1', part: 'C3' }, { op: 'set', ref: 'R1', newRef: 'R9' });
  const [p] = r.sheet.parts;
  assert.deepEqual([p.ref, p.value, p.device, p.uid], ['R9', '1k', 'dev-r3', base.sheet.parts[0].uid]);
  assert.equal(r.did.at(-1), '网络没有变化');
});

test('unwire：按引脚删到分叉，按网络全删，断成两截的线不再相连', () => {
  const base = edit(blank, add('R1', 200, -400), add('R2', 400, -400), add('R3', 300, -300, { rot: 90 }),
    { op: 'wire', points: ['R1.2', 'R2.1'], net: 'SIG' }, { op: 'wire', points: ['R3.2', [300, -400]] });
  assert.deepEqual(nets(edit(base.bytes, { op: 'unwire', at: 'R3.2' })), { SIG: 'R1.2 R2.1' });
  assert.deepEqual(edit(base.bytes, { op: 'unwire', net: 'SIG' }).sheet.wires, []);
  const chain = edit(blank, add('R1', 200, -400), add('R2', 400, -400), add('R3', 200, -300), add('R4', 400, -300),
    { op: 'wire', points: ['R1.2', 'R3.2'] }, { op: 'wire', points: ['R2.1', 'R4.1'] }, { op: 'wire', points: [[220, -350], [380, -350]] });
  assert.equal(chain.sheet.wires.length, 1);
  assert.deepEqual(nets(edit(chain.bytes, { op: 'unwire', at: [300, -350] })), { N_R1_2: 'R1.2 R3.2', N_R2_1: 'R2.1 R4.1' });
});

const boxesOf = sheet => sheet.powers.map(p => p.box);
const crash = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
const vertical = sheet => sheet.powers.every(p => p.rot === 0);

test('connect：间距 10 的相邻引脚，电源和地符号互不重叠，也不压器件', () => {
  const nets = [['GND', '1'], ['+3.3V', '2'], ['+5V', '3']];
  for (const order of [nets, [...nets].reverse()]) for (const more of [{}, { mirror: true }, { rot: 90 }, { rot: 270 }]) {
    const r = edit(blank, { op: 'add', ref: 'U1', part: 'C4', at: [500, -400], ...more }, ...order.map(([net, pin]) => ({ op: 'connect', net, pins: ['U1.' + pin] })));
    const all = [...boxesOf(r.sheet), r.sheet.parts[0].box], where = JSON.stringify([order, more, all]);
    all.forEach((a, i) => all.slice(i + 1).forEach(b => assert.ok(!crash(a, b), where)));
    assert.deepEqual(r.sheet.nets, { GND: ['U1.1'], '+3.3V': ['U1.2'], '+5V': ['U1.3'] }, where);
    assert.doesNotMatch(r.did.join(), /太挤/, where);
  }
  assert.ok(vertical(edit(blank, add('R1', 200, -400), { op: 'connect', net: 'GND', pins: ['R1.1'] }, { op: 'connect', net: '+5V', pins: ['R1.2'] }).sheet));
});

test('connect：四周都占满时照样接上，并写明和谁重叠', () => {
  const wall = [];
  for (let x = 60; x <= 340; x += 40) for (let y = -540; y <= -260; y += 10) if (y !== -400 || x < 180 || x > 220) wall.push({ op: 'text', text: '占位占位', at: [x, y] });
  const r = edit(blank, add('R1', 200, -400), ...wall, { op: 'connect', net: 'GND', pins: ['R1.1'] });
  assert.deepEqual(r.sheet.nets.GND, ['R1.1']);
  assert.match(r.did.join('\n'), /GND 符号 \([-\d,]+\) 周围太挤，和 .*文字 占位占位.* 有重叠/);
});

test('nc、text、frame', () => {
  const r = edit(blank, add('R1', 200, -400), { op: 'nc', at: 'R1.1' }, { op: 'text', text: '说明', at: [100, -500] }, { op: 'frame', title: '电源', box: [300, -300, 100, -600] });
  assert.equal(pinOf(r.sheet, 'R1.1').nc, true);
  assert.deepEqual(r.sheet.frames[0].box, [100, -600, 300, -300]);
  assert.deepEqual(r.sheet.texts.map(t => t.text), ['说明', '电源']);
  assert.equal(pinOf(edit(r.bytes, { op: 'label', net: 'A', at: 'R1.1' }).sheet, 'R1.1').nc, false);
});

test('引脚叠在一起：补零长度导线，再移开就断开', () => {
  const r = edit(blank, add('R1', 200, -400), add('R2', 240, -400));
  assert.match(r.did.join(), /R1\.2、R2\.1 叠在同一点/);
  assert.deepEqual(r.sheet.wires[0].lines, [[220, -400, 220, -400]]);
  assert.deepEqual(edit(r.bytes, { op: 'move', ref: 'R2', at: [300, -400] }).sheet.wires, []);
});

test('错误一次列全，说清怎么改，不产出文件', () => {
  const r = applyEdits(blank, [{ op: 'fly' }, add('R1', 200, -400), add('R1', 300, -400), { op: 'move', ref: 'r1', at: [0, 0] }, { op: 'label', net: 'A', at: 'R1.7' }, { op: 'label', net: 'A', at: [5, 5] }], { part });
  assert.equal(r.bytes, undefined);
  assert.equal(r.errors.length, 5);
  assert.match(r.errors.join('\n'), /第 1 条 fly：op 只能是[^]*可以用 R2[^]*是不是 R1[^]*没有引脚 7，有 1、2[^]*没有引脚也没有线/);
});

test('在带 PCB 的工程上改：PCB 和其他文件逐字节不变，仍能导入', () => {
  const file = buildFixture(), r = edit(file, { op: 'set', ref: 'R1', value: '22k' }, { op: 'connect', net: 'VCC', pins: ['R2.1'] });
  const [a, b] = [file, r.bytes].map(f => readZipEntries(f));
  assert.deepEqual(a.map(e => e.rawName), b.map(e => e.rawName));
  assert.ok(a[0].data().equals(b[0].data()) && a[2].data().equals(b[2].data()));
  const tail = s => s.slice(s.indexOf('{"type":"DOCHEAD","ticket":1}||{"docType":"PCB"'));
  assert.equal(tail(readSheet(r.bytes).stream), tail(readSheet(file).stream));
  assert.equal(importProject(r.bytes, { allowNetlistDiff: true }).sch.parts.find(p => p.ref === 'R1').value, '22k');
});

test('多板工程：只改指定的那一页', () => {
  const file = buildFixture({ multi: true }), r = applyEdits(file, [{ op: 'set', ref: 'R4', value: '3k' }], { page: 'page4', part });
  assert.deepEqual(r.errors, []);
  assert.equal(r.sheet.parts.find(p => p.ref === 'R4').value, '3k');
  assert.deepEqual(readSheet(r.bytes, { page: 'page3' }).parts, readSheet(file, { page: 'page3' }).parts);
  assert.deepEqual(Object.values(r.sheet.nets).flat().filter(p => p.startsWith('R3')), []);
});

test('命令行：new → edit → show', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-sch-')), out = [], io = { stdout: t => out.push(t) }, f = n => path.join(dir, n);
  fs.writeFileSync(f('改图.json'), JSON.stringify([{ op: 'frame', title: '区', box: [10, -200, 200, -20] }]));
  await run('new', ['--name', '新板', '--out', f('a.epro2')], io);
  await run('edit', [f('a.epro2'), '--file', f('改图.json'), '--out', f('b.epro2')], io);
  await assert.rejects(run('edit', [f('a.epro2'), '--file', f('改图.json'), '--out', f('b.epro2')], io), /已经存在/);
  await run('show', [f('b.epro2')], io);
  assert.match(out.at(-1), /分区框：\(10,-200\)–\(200,-20\)/);
  fs.writeFileSync(f('c.epro2'), buildFixture());
  await run('show', [f('c.epro2'), '--ref', 'R1'], io);
  assert.match(out.at(-1), /R1 {2}10k[^]*1 \(270,-100\). VCC/);
  await run('show', [f('c.epro2'), '--ref', 'R1', '--json'], io);
  assert.equal(JSON.parse(out.at(-1))[0].ref, 'R1');
  fs.rmSync(dir, { recursive: true });
});
