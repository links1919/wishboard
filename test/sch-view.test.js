import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeZipRaw } from './fixtures/import/make-fixture.js';
import { readSheet } from '../src/sch/sheet.js';
import { renderSheet } from '../src/sch/render.js';
import { checkSheet, compareSheets } from '../src/sch/check.js';
import { marksOf, run } from '../src/sch/cli-view.js';

const rec = (type, id, body) => `${JSON.stringify({ type, ticket: 1, id })}||${JSON.stringify(body)}|`;
const head = (docType, uuid) => `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, uuid })}|`;
const attrs = (parent, obj) => Object.entries(obj).map(([key, value]) => rec('ATTR', `${parent}_${key}`, { parentId: parent, key, value }));

/** 电阻符号（两脚，左右各 20）和两种电源符号，加一页原理图。 */
function project({ parts, powers = [], wires = [] }) {
  const L = [head('SYMBOL', 'res'), rec('META', 'META', { title: 'R', docType: 2 }), rec('PART', 'p', {}),
    rec('RECT', 'body', { partId: 'p', dotX1: -10, dotY1: -4, dotX2: 10, dotY2: 4 })];
  for (const [n, x, rotation] of [[1, -20, 0], [2, 20, 180]]) {
    L.push(rec('PIN', `pin${n}`, { partId: 'p', x, y: 0, length: 10, rotation }), ...attrs(`pin${n}`, { 'Pin Number': String(n), 'Pin Name': String(n) }));
  }
  L.push(head('SYMBOL', 'flag'), rec('META', 'META', { title: 'F', docType: 18 }), rec('PART', 'p', {}),
    rec('RECT', 'face', { partId: 'p', dotX1: -8, dotY1: 5, dotX2: 8, dotY2: 9 }), rec('PIN', 'pin', { partId: 'p', x: 0, y: 0, length: 5, rotation: 90 }), ...attrs('pin', { 'Pin Number': '1' }));
  L.push(head('SCH_PAGE', 'page'), rec('META', 'META', { title: 'P1', schematic: 's' }));
  for (const [id, p] of parts.entries()) {
    L.push(rec('COMPONENT', `c${id}`, { partId: 'p', x: p.x, y: p.y, rotation: p.rot || 0, isMirror: !!p.mirror }));
    L.push(...attrs(`c${id}`, { Symbol: 'res', Designator: p.ref, Value: p.value || '1k', 'Unique ID': p.uid || `u${id}` }));
    L.push(rec('ATTR', `c${id}_show`, { parentId: `c${id}`, key: 'Designator', value: p.ref, valueVisible: true, x: p.x - 10, y: p.y - 8 }));
  }
  for (const [id, p] of powers.entries()) {
    L.push(rec('COMPONENT', `f${id}`, { partId: 'p', x: p.x, y: p.y, rotation: 0, isMirror: false }), ...attrs(`f${id}`, { Symbol: 'flag', 'Global Net Name': p.net }));
  }
  for (const [id, w] of wires.entries()) {
    L.push(rec('WIRE', `w${id}`, {}));
    w.points.slice(1).forEach((q, i) => L.push(rec('LINE', `w${id}_${i}`, { lineGroup: `w${id}`, startX: w.points[i][0], startY: w.points[i][1], endX: q[0], endY: q[1] })));
    if (w.net) L.push(rec('ATTR', `w${id}_net`, { parentId: `w${id}`, key: 'NET', value: w.net, valueVisible: true, x: w.points[0][0], y: w.points[0][1] }));
  }
  return writeZipRaw([{ nameBytes: Buffer.from('a.epru'), data: Buffer.from(L.join('\n')), method: 8 }]);
}

const good = () => project({
  parts: [{ ref: 'R1', x: 100, y: -100 }, { ref: 'R2', x: 200, y: -100, rot: 90, mirror: true }],
  wires: [{ points: [[120, -100], [200, -100], [200, -80]] }, { net: 'IN', points: [[80, -100], [50, -100]] }, { net: 'OUT', points: [[200, -120], [200, -150]] }]
});

test('render：器件和导线带 data 属性，旋转镜像的引脚端点与读图一致', () => {
  const sheet = readSheet(good());
  const { svg, width, height } = renderSheet(good());
  assert.ok(width > 0 && height > 0);
  for (const s of ['data-ref="R1"', 'data-ref="R2"', 'data-net="IN"', 'data-wire="w1"', '>R1</text>', '>IN</text>']) assert.ok(svg.includes(s), s);
  for (const pin of sheet.parts.flatMap((p) => p.pins)) assert.ok(svg.includes(`<polyline points="${pin.at[0]},${pin.at[1]} `), `引脚 ${pin.at}`);
});

test('check：好图没有错误；重号、短接、悬空线头报错，悬空引脚只提醒', () => {
  assert.deepEqual(checkSheet(readSheet(good())).errors, []);
  const bad = project({
    parts: [{ ref: 'R1', x: 100, y: -100 }, { ref: 'R1', x: 100, y: -200 }],
    powers: [{ net: '+5V', x: 120, y: -100 }, { net: 'GND', x: 160, y: -100 }],
    wires: [{ points: [[120, -100], [160, -100]] }, { points: [[80, -100], [62, -100]] }]
  });
  const r = checkSheet(readSheet(bad));
  const text = r.errors.map((e) => e.text).join('\n');
  assert.equal(r.errors.length, 3, text);
  assert.match(text, /位号 R1 重复/);
  assert.match(text, /电源短接/);
  assert.match(text, /悬空/);
  const tips = r.advice.map((e) => e.text).join('\n');
  assert.match(tips, /R1 有 \d 个引脚悬空/);
  assert.match(tips, /不在格点 5 上/);
});

test('check：挨着的电源和地符号叠在一起会提醒', () => {
  const near = project({ parts: [{ ref: 'R1', x: 100, y: -100 }], powers: [{ net: '+5V', x: 200, y: -100 }, { net: 'GND', x: 200, y: -98 }] });
  assert.equal(checkSheet(readSheet(near)).advice.some((a) => /\+5V 符号和GND 符号|GND 符号和\+5V 符号|的名字/.test(a.text)), true);
});

test('compare 和 view --before：增删改和网络变化，图上三种颜色', async () => {
  const before = good();
  const after = project({
    parts: [{ ref: 'R1', x: 100, y: -100, value: '2k' }, { ref: 'R3', x: 100, y: -200, uid: 'new' }],
    wires: [{ net: 'IN', points: [[80, -100], [50, -100]] }, { net: 'NEW', points: [[120, -200], [150, -200]] }]
  });
  const d = compareSheets(readSheet(before), readSheet(after));
  assert.deepEqual(d.parts, { added: ['R3'], removed: ['R2'], changed: ['R1'] });
  assert.ok(d.nets.some((n) => n.net === 'NEW' && n.加[0] === 'R3.2'));
  assert.match(d.text, /值 1k → 2k/);
  const mark = { added: ['R3'], changed: ['R1'], removed: ['R2', 'OUT'] };
  const { svg } = renderSheet(after, { mark, before });
  for (const s of ['#16a34a', '#ea580c', '#dc2626', 'data-removed="R2"', 'data-removed="OUT"']) assert.ok(svg.includes(s), s);

  // 多接一个地引脚：只标新的线和符号，原来的地不变色；图页没有标题也能画
  const rail = (n) => project({ parts: [100, 200, 300].map((y, i) => ({ ref: `R${i + 1}`, x: 100, y: -y })), powers: [100, 200, 300].slice(0, n).map((y) => ({ net: 'GND', x: 150, y: -y })),
    wires: [100, 200, 300].slice(0, n).map((y) => ({ points: [[120, -y], [150, -y]] })) });
  const grown = renderSheet(rail(3), { before: rail(2), mark: marksOf(readSheet(rail(2)), readSheet(rail(3))).mark }).svg;
  const wires = grown.split('\n').filter((s) => s.includes('data-wire='));
  assert.deepEqual(wires.map((s) => /#16a34a|#ea580c/.test(s)), [false, false, true]);
  assert.ok(!grown.includes('data-removed'));
  const untitled = writeZipRaw([{ nameBytes: Buffer.from('a.epru'), method: 8, data: Buffer.from(readSheet(good()).stream.replace('"title":"P1",', '')) }]);
  assert.equal(readSheet(untitled).page, '第1页');
  assert.ok(renderSheet(untitled).svg.includes('data-ref="R1"'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-view-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.epro2'), before);
    fs.writeFileSync(path.join(dir, 'b.epro2'), project({ parts: [{ ref: 'R1', x: 100, y: -100 }, { ref: 'R1', x: 100, y: -200 }] }));
    const out = [];
    assert.equal(await run('check', [path.join(dir, 'b.epro2'), '--before', path.join(dir, 'a.epro2')], { stdout: (s) => out.push(s) }), 1);
    assert.match(out.join('\n'), /位号 R1 重复/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
