import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeBoard, expectStatus, track, holeFootprint, REPO_ROOT } from './helpers.js';
import { formatRoute } from '../src/route/report.js';
import { routeDesign } from '../src/route/router.js';
import { findHotspots } from '../src/route/hotspots.js';
import { measureRouting } from '../src/metrics/routing.js';
import { compareRouting, formatCompare } from '../src/metrics/compare.js';
import { placementView } from '../src/placement/view.js';
import { measure } from '../src/exam/metrics.js';
import { attempt } from '../src/exam/run.js';
import { placementHint, formatReviewTry } from '../src/route/review.js';
import { editRoutes } from '../src/route/edit.js';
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
  assert.match(formatRoute(out.report), /第 4 级代价：.*非地过孔/);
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

test('04f-审核：考试评分按四级列出穿脚焊盘和斜线超出总长', () => {
  const b = powerBoard(narrow);
  const { stats, failures } = measure(b, []);
  assert.equal(stats.电源穿脚, '1 处（U1.1）');
  assert.equal(stats.斜线超出总长, 0);
  assert.deepEqual(Object.keys(stats.逐级结论), ['能不能用', '电气', '整齐', '代价']);
  const count = failures.filter(x => /^WL-(PWR|SIG)-/.test(x.id)).length + 1;
  assert.ok(stats.逐级结论.电气.includes(`电气规则未过 ${count}，电源穿脚 1 处（U1.1）`));
});

test('04f-3：整齐在先，超长容差以及代价预算的边界', () => {
  const b = signals(), a = measureRouting(b.design, b.geometry);
  a.vias.nonGnd = 10; a.length.nonGnd_mil = 1000; a.diagonals.excess_mil = 3000;
  const next = structuredClone(a);
  next.diagonals.excess_mil -= 150;
  assert.equal(compareRouting(a, next).verdict, 'same');
  next.diagonals.excess_mil -= 1;
  next.vias.nonGnd += 3; next.length.nonGnd_mil = 1200;
  assert.equal(compareRouting(a, next).verdict, 'better');
  next.vias.nonGnd++; next.length.nonGnd_mil++;
  const cmp = compareRouting(a, next);
  assert.equal(cmp.verdict, 'mixed');
  assert.equal(cmp.overBudget.length, 2);
  assert.match(formatCompare(cmp), /超预算.*过孔.*线长/);
});

test('04f-4：前沿缩进、排针在内和电源飞线出现在共享清单', () => {
  const fp = holeFootprint(55, 32);
  fp.pads.push({ ...fp.pads[0], num:'2', at:[100,0] });
  const b = makeBoard({ parts: [point('J1','VCC',350,175,'CONN2'), { ...point('P1','VCC',900,500,fp), ic:'HDR-2' }],
    meta: { layout: { connectors: [{ ref: 'J1', facing: '-Y' }] }, wishboard: { floorplan: { blocks: {}, holes: [] }, bottomParts: {} } } });
  const text = placementView(b).summary();
  assert.match(text, /缩在板内 25 mil/);
  assert.match(text, /P1 .*不在板边/);
  assert.match(text, /电源 VCC 飞线总长 .*最长 .*P1/);
});

test('04f-5：旧记录不倒扣，自动起计、重复 start 不重置，超时不封锁；提醒有阈值', t => {
  const dir = scratch(t), log = path.join(dir, '记录.jsonl');
  fs.writeFileSync(path.join(dir, '板子.json'), JSON.stringify({ 方式: 'C' }));
  fs.writeFileSync(log, '{"命令":"try"}\n');
  let line;
  assert.throws(() => attempt(dir, 'try', null, s => { line = s; }), /缺少 placement/);
  assert.match(line, /从这条命令算起\n已用 .*place try 还剩 6 次；route review start 还剩 3 次/);
  const start = new Date(Date.now() - 91 * 60000).toISOString();
  fs.writeFileSync(log, JSON.stringify({ 开始时间: start, 命令: 'start' }) + '\n');
  attempt(dir, 'start', null, s => { line = s; });
  assert.match(line, /已超时/);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).开始时间, start);
  const m = { connectivity: { total: 10 }, vias: { nonGnd: 5 }, shortJumpers: { count: 4 } };
  assert.equal(placementHint(m, 2), '');
  m.shortJumpers.count++;
  assert.match(placementHint(m, 2), /重新 start 2 次/);
});

test('04f-6：只给整组校验过的小幅平移建议，不执行、不覆盖人工文件', t => {
  const dir = scratch(t), file = path.join(dir, 'try.json'), corrected = path.join(dir, 'try-修正.json');
  const b = makeBoard({ width: 900, height: 650, parts: [...pair('A', 200), point('T1','B',250,230), point('T2','B',650,230)],
    tracks: [track('B', [[250,230],[250,300],[650,300],[650,230]])], rules: { trackWidth: 10, clearance: 8 } });
  const hash = routesHash(b.design);
  const doc = { version: 1, routesHash: hash, edits: [{ op: 'draw', net: 'A', layer: 1, width: 10,
    points: [[100,200],[100,314],[800,314],[800,200]], reason: '绕开障碍' }] };
  fs.writeFileSync(file, JSON.stringify(doc));
  const run = () => editRoutes(b.design, b.geometry, doc, { editsPath: file });
  const r = run();
  assert.equal(r.ok, false);
  assert.ok(r.report.suggestion, JSON.stringify(r.report.failures));
  assert.equal(routesHash(b.design), hash);
  const next = JSON.parse(fs.readFileSync(corrected));
  assert.ok(Math.abs(next.edits[0].points[1][1] - 314) <= 6);
  assert.ok(editRoutes(b.design, b.geometry, next).ok);
  assert.ok(run().report.suggestion);
  fs.writeFileSync(corrected, 'manual');
  assert.equal(run().report.suggestion, undefined);
  assert.equal(fs.readFileSync(corrected, 'utf8'), 'manual');
});

test('04f-6：移动过孔，联动两层引线并重验', t => {
  const dir = scratch(t), file = path.join(dir, 'via.json');
  const b = makeBoard({ width: 900, height: 650, parts: [...pair('A', 200), point('T1','B',420,100), point('T2','B',420,400)],
    tracks: [track('B', [[420,100],[420,400]], 1)], rules: { trackWidth: 10, clearance: 8 } });
  const doc = { version: 1, routesHash: routesHash(b.design), edits: [
    { op: 'draw', net: 'A', layer: 1, width: 10, points: [[100,200],[400,200]], vias: [{at:[400,200]}, {at:[600,200]}], reason:'引出' },
    { op: 'draw', net: 'A', layer: 2, width: 10, points: [[400,200],[600,200]], reason:'避让' },
    { op: 'draw', net: 'A', layer: 1, width: 10, points: [[600,200],[800,200]], reason:'接回' }
  ] };
  fs.writeFileSync(file, JSON.stringify(doc));
  const r = editRoutes(b.design, b.geometry, doc, { editsPath: file });
  assert.match(r.report.suggestion?.text || '', /过孔/, JSON.stringify(r.report.failures));
  const next = JSON.parse(fs.readFileSync(path.join(dir, 'via-修正.json')));
  assert.deepEqual(next.edits[0].vias[0].at, next.edits[1].points[0]);
  assert.ok(editRoutes(b.design, b.geometry, next).ok);
});

test('04f-7：指定孔位只提示伸出，异网铜仍 must；顶按和未知不要求贴边', () => {
  const b = makeBoard({ parts: [point('H1','GND',90,90,holeFootprint(180,125))], meta: { wishboard: { fixedHoles: true } } });
  assert.match(expectStatus(b, 'WL-MECH-003', 'pass').evidence.join(), /作者指定/);
  b.design.pcb.tracks.push(track('VCC', [[100,100],[400,100]]));
  assert.match(expectStatus(b, 'WL-MECH-003', 'fail').evidence.join(), /must/);
  for (const [ic, pattern] of [['顶按开关', /顶面操作/], ['KEY', /未知/]]) {
    const sw = makeBoard({ parts: [{ ...point('SW1','A',600,500), ic }] });
    assert.match(expectStatus(sw, 'WL-MECH-006', 'unknown').evidence.join(), pattern);
  }
});
