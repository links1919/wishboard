import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { copperLayers, routingLayers, planeNets, defaultPours } from '../src/geom/layers.js';
import { buildObstacles, querySegment } from '../src/drc-lite/geometry.js';
import { runDrcLite, connectivity } from '../src/drc-lite/check.js';

const pad = (num, x) => ({ num, at: [x, 0], width: 20, height: 20, layer: 1 });
const footprints = ['R1', 'R2'].map(ref => ({ ref, bbox: { x1: -40, y1: -15, x2: 40, y2: 15 }, pads: [pad('1', -25), pad('2', 25)] }));
const board = { width: 1000, height: 600, layers: 4, inner: { 15: { net: 'GND', tracks: false }, 16: { net: '3V3', tracks: true } } };
const design = (pcb = {}, b = board) => ({ board: b, powers: { GND: 'down', '3V3': 'up' },
  parts: [{ id: 'R1', pins: { 1: '3V3', 2: 'A' } }, { id: 'R2', pins: { 1: '3V3', 2: 'A' } }],
  meta: { layout: { pours: defaultPours({ board: b }, 'GND') } },
  pcb: { place: { R1: [200, 300, 0], R2: [700, 300, 0] }, tracks: [], vias: [], ...pcb } });

test('双层板的层定义不变', () => {
  const two = { board: { width: 100, height: 50, layers: 2 } };
  assert.deepEqual([copperLayers(two), routingLayers(two), planeNets(two).size], [[1, 2], [1, 2], 0]);
  assert.deepEqual(defaultPours(two, 'GND'), [{ net: 'GND', layers: [1, 2], outline: [0, 0, 100, 50] }]);
});

test('四层板：内层铺地和电源，只有允许走线的内层参与布线', () => {
  assert.deepEqual(copperLayers(design()), [1, 15, 16, 2]);
  assert.deepEqual(routingLayers(design()), [1, 16, 2]);
  assert.deepEqual([...planeNets(design())], [['GND', [15]], ['3V3', [16]]]);
  assert.deepEqual(defaultPours(design(), 'GND').map(p => [p.net, p.layers]), [['GND', [1, 15, 2]], ['3V3', [16]]]);
});

test('过孔贯穿内层：挡住内层别的线，也把贴片焊盘接到内层电源', () => {
  const via = (net, x) => ({ net, at: [x, 300], diameter: 24, drill: 12 });
  const hit = design({ vias: [via('A', 450)] });
  const { obstacles } = buildObstacles(hit, { footprints });
  assert.equal(querySegment(obstacles, { layer: 16, net: 'B', a: [400, 300], b: [500, 300], width: 10 }, 6)[0].obstacle.kind, 'via');
  const track = (net, x1, x2, layer) => ({ net, layer, width: 10, points: [[x1, 300], [x2, 300]] });
  const joined = design({ vias: [via('3V3', 130), via('3V3', 630)], tracks: [track('3V3', 130, 175, 1), track('3V3', 630, 675, 1), track('A', 225, 725, 1)] });
  assert.ok(!connectivity(joined, { footprints }).unconnected.includes('3V3'));
  assert.ok(connectivity(design(), { footprints }).unconnected.includes('3V3'));
  const cross = design({ vias: [via('A', 450)], tracks: [track('3V3', 400, 500, 16)] });
  assert.ok(runDrcLite(cross, { footprints }).errors.some(e => /^DL-0[1-4]$/.test(e.code)));
});
