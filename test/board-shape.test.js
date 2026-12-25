import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cornerRadiusOf, pointEdgeDist, pointInBoard, shapeEdgeDistance, rectCornerDistance, boardOutlinePoints } from '../src/geom/board.js';
import { edgeDistances } from '../src/geom/index.js';
import { runDrcLite } from '../src/drc-lite/check.js';

// 1000×600 的板，上边中间有一个宽 200、深 300 的缺口。
const notch = [[0,0],[1000,0],[1000,600],[600,600],[600,300],[400,300],[400,600],[0,600]];
const design = (outlinePolygon, pcb = {}) => ({ board:{ width:1000, height:600, layers:2 }, parts:[], powers:{},
  meta:{ layout:{}, wishboard:{ import:{ outlinePolygon } } }, pcb:{ place:{}, tracks:[], vias:[], ...pcb } });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + ' ≠ ' + b);

test('多边形板框：点、线、多边形到真实板边的距离，缺口里算板外', () => {
  const r = cornerRadiusOf(design(notch));
  near(pointEdgeDist(500, 200, 1000, 600, r), 100);
  near(pointEdgeDist(350, 500, 1000, 600, r), 50);
  near(pointEdgeDist(500, 500, 1000, 600, r), -100);
  assert.ok(!pointInBoard([500, 500], 1000, 600, r));
  // 两端都在板内，中间跨过缺口
  assert.ok(shapeEdgeDistance({ type:'oval', a:[300, 450], b:[700, 450], r:5 }, 1000, 600, r) <= 0);
  near(shapeEdgeDistance({ type:'oval', a:[300, 250], b:[700, 250], r:5 }, 1000, 600, r), 45);
  assert.ok(rectCornerDistance({ x1:380, y1:200, x2:620, y2:320 }, 1000, 600, r) <= 0);
  assert.deepEqual(boardOutlinePoints(1000, 600, r), notch);
  assert.equal(JSON.stringify({ r }), '{"r":0}');
});

test('多边形正好是矩形时，与矩形算法结果相同；绕向不影响', () => {
  const box = [[0,0],[1000,0],[1000,600],[0,600]];
  for (const r of [cornerRadiusOf(design(box)), cornerRadiusOf(design([...box].reverse()))]) {
    for (let x = 5; x < 1000; x += 73) for (let y = 5; y < 600; y += 61) near(pointEdgeDist(x, y, 1000, 600, r), pointEdgeDist(x, y, 1000, 600, 0));
    const rect = { x1:30, y1:70, x2:90, y2:110 };
    assert.deepEqual(edgeDistances(rect, 1000, 600, r), edgeDistances(rect, 1000, 600, 0));
  }
});

test('走线贴着缺口时报板边间距，同一条线在矩形板上不报', () => {
  const pcb = { rules:{ edgeClearance:20 }, tracks:[{ net:'A', layer:1, width:10, points:[[300,290],[700,290]] }] };
  const edge = d => runDrcLite(d, { footprints:[] }).errors.length;
  assert.equal(edge(design(notch, pcb)), 1);
  assert.equal(edge(design(undefined, pcb)), 0);
});
