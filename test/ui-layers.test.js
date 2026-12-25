import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderRouteSvg, layerStack } from '../src/route/preview.js';
import { makePicker } from '../src/ui/selection.js';
import { importBoard } from '../src/ui/library.js';
import { buildFixture } from './fixtures/import/make-fixture.js';

const track = (net, layer, y) => ({ net, layer, width: 10, points: [[100, y], [500, y]] });
const sample = layers => ({ design: { board: { width: 600, height: 400, layers,
  ...(layers === 4 && { inner: { 15: { net: 'GND', tracks: false }, 16: { net: null, tracks: true } } }) },
  parts: [], pcb: { place: {}, vias: [], tracks: layers === 4
    ? [track('A', 1, 100), track('B', 15, 150), track('C', 16, 200), track('D', 2, 250)]
    : [track('A', 1, 100), track('D', 2, 250)] } }, geometry: { footprints: [] } });

test('四层板：图层清单、从下往上画、内层整层铜只画虚线圈；双层板没有这些', () => {
  const four = sample(4), two = sample(2);
  assert.equal(layerStack(two.design), null);
  assert.deepEqual(layerStack(four.design).map(s => [s.id, s.name, s.use]),
    [[1, '顶层', ''], [15, '内层1', 'GND'], [16, '内层2', '走线'], [2, '底层', '']]);
  const { svg } = renderRouteSvg({ ...four, interactive: true, scale: 1, margin: 56 });
  assert.deepEqual([...svg.matchAll(/data-kind="track" data-id="t\d+" data-layer="(\d+)"/g)].map(m => +m[1]), [2, 16, 15, 1]);
  assert.deepEqual([...svg.matchAll(/class="plane" data-layer="(\d+)"/g)].map(m => +m[1]), [15]);
  assert.match(renderRouteSvg(four).svg, /内层1[^\n]*铺 GND/);
  assert.doesNotMatch(renderRouteSvg(two).svg, /plane|内层/);
});

test('选区按本板的层过滤和描述', () => {
  const { design, geometry } = sample(4);
  const pick = makePicker(design, geometry);
  const box = { type: 'box', coords: [0, 0, 600, 400] };
  assert.deepEqual(pick({ ...box, layer: 15 }).items.map(i => i.net), ['B']);
  const two = sample(2);
  assert.throws(() => makePicker(two.design, two.geometry)({ ...box, layer: 15 }), /图层/);
});

test('首页导入多板工程：报错带可选板名，选一块后能导入', () => {
  const bytes = buildFixture({ multi: true });
  assert.throws(() => importBoard('两块.epro2', bytes), e => (assert.deepEqual(e.boards, ['甲板', '乙板']), true));
  assert.ok(importBoard('两块.epro2', bytes, '两块 · 乙板', '乙板').reviewDir);
});
