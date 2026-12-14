import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeBoard, expectStatus, track, REPO_ROOT } from './helpers.js';
import { routeDesign } from '../src/route/router.js';
import { findHotspots } from '../src/route/hotspots.js';
import { measureRouting } from '../src/metrics/routing.js';
import { compareRouting } from '../src/metrics/compare.js';
import { formatReviewTry } from '../src/route/review.js';
import { routesHash } from '../tools/routes-hash.js';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-fixes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const point = (id, net, x, y, fp = 'TP') => ({ id, fp, at: [x, y, 0], pins: { 1: net } });
const pair = (net, y) => [point(`A${y}`, net, 100, y), point(`B${y}`, net, 800, y)];
const signals = () => makeBoard({ width: 900, height: 650, parts: [...pair('A', 150), ...pair('B', 300), ...pair('C', 520)] });

const narrow = { bbox: [-15,-15,15,15], pads: [{ num: '1', at: [0,0], width: 16, height: 24, layer: 1 }] };
const powerBoard = (fp, layout = {}) => makeBoard({ width: 900, height: 600, parts: [...pair('VCC', 250), point('U1', 'VCC', 400, 250, fp)],
    nets: { VCC: { width: 26 } }, meta: { layout }, tracks: [track('VCC', [[100,250],[392,250]]), track('VCC', [[408,250],[800,250]])] });

test('04f-审核：整板从零布线不受旧铜影响，底层分割时仅默认方案补试', () => {
  const { design, geometry } = powerBoard(narrow, {
    keepouts: [{ kind: 'mechanical', rect: [450,0,480,600], layers: [2], prohibit: ['POUR'], reason: '底层禁铺' }],
    teardrops: [{ net: 'VCC', at: [400,250], layer: 1, trunkWidth: 26, branchWidth: 10 }]
  });
  const stripped = routeDesign(design, geometry, { stripTracks: true });
  design.pcb.tracks = [];
  const bare = routeDesign(design, geometry);
  assert.ok(stripped.ok && bare.ok);
  assert.ok(bare.report.metrics.planes[1].maxShare < 0.99);
  assert.equal(routesHash(stripped.design), routesHash(bare.design));
  for (const r of [bare, stripped]) assert.match(r.report.notes.join(), /底层地平面被分割/);
  const other = routeDesign(design, geometry, { variantIndex: 1 });
  assert.doesNotMatch(other.report.notes.join(), /底层地平面被分割/);
});

test('04f-1：仅窄 IC 脚造成的断点触发规则、二级判定和热点；旁路、大焊盘和铺铜豁免', () => {
  const b = powerBoard(narrow);
  const a = measureRouting(b.design, b.geometry);
  assert.equal(a.powerPins.count, 1);
  const fresh = routeDesign(b.design, b.geometry, { stripTracks: true, stitch: false });
  assert.ok(fresh.ok);
  assert.equal(fresh.report.powerPins.count, 0);
  assert.equal(fresh.report.necks.filter(n => n.pad === 'U1.1').length, 1);
  assert.match(expectStatus(b, 'WL-RTE-019', 'fail').evidence.join(), /U1\.1.*下游/);
  assert.equal(findHotspots(b.design, b.geometry).byKind.power_pin, 1);
  for (const other of [powerBoard('TP'), powerBoard(narrow, { pours: [{ net: 'VCC', layer: 1, outline: [0,0,900,600] }] })]) expectStatus(other, 'WL-RTE-019', 'na');
  b.design.pcb.tracks.push(track('VCC', [[380,250],[420,250]]));
  expectStatus(b, 'WL-RTE-019', 'pass');
  const cmp = compareRouting(a, measureRouting(b.design, b.geometry));
  assert.equal(cmp.decidedByTier, 2);
  assert.equal(cmp.verdict, 'better');
});

test('04f-2：两网同区先剪开再接回，区域外走线原样保留', () => {
  const b = signals();
  const r = routeDesign(b.design, b.geometry, { stitch: false });
  const out = routeDesign(r.design, b.geometry, { stitch: false, only: [300, 100, 550, 410] });
  assert.ok(out.ok);
  assert.deepEqual(out.report.localReroute.targetNets, ['A', 'B']);
  assert.deepEqual(out.report.localReroute.expandedToWholeNet, []);
  const tracks = (d, net) => d.pcb.tracks.filter(t => t.net === net);
  assert.equal(JSON.stringify(tracks(out.design, 'C')), JSON.stringify(tracks(r.design, 'C')));
  for (const [net,y] of [['A',150],['B',300]]) {
    const pts = tracks(out.design, net).map(t => t.points);
    const [a, b] = tracks(r.design, net)[0].points;
    for (const segment of [[a,[300,y]], [[550,y],b]]) assert.ok(pts.some(p => JSON.stringify(p) === JSON.stringify(segment)), JSON.stringify(pts));
  }
});

test('04f-2：硬避让封路，软条件只重试一次；CLI 失败输出逐字节回滚，试改首行点名', t => {
  const dir = scratch(t), b = signals();
  const r = routeDesign(b.design, b.geometry, { stitch: false });
  const plan = { version: 1, avoid: ['hard', 'soft'].map((mode,i) => ({ net: 'A', region: [350+i*100,0,410+i*100,650], layer: 'any', mode, reason: '测试封路' })) };
  const raw = JSON.stringify(r.design, null, 3) + '\r\n\r\n';
  const file = f => path.join(dir, f + '.json');
  fs.writeFileSync(file('d'), raw);
  fs.writeFileSync(file('g'), JSON.stringify(b.geometry));
  fs.writeFileSync(file('p'), JSON.stringify(plan));
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin/wish.js'), 'route', '--design', file('d'), '--geometry', file('g'), '--plan', file('p'), '--only', 'A', '--out', file('out'), '--report', file('log')], { cwd: dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(fs.readFileSync(file('out'), 'utf8'), raw);
  const report = JSON.parse(fs.readFileSync(file('log')));
  assert.ok(report.localReroute.rolledBack && report.localReroute.softRetry);
  assert.deepEqual(report.localReroute.changedNets, []);
  assert.ok(report.localReroute.blockers.length);
  assert.match(formatReviewTry({ rejected: true, review: { maxRounds: 3, roundsUsed: 0 }, routeReport: report }), /^断开网络：A/);
});
