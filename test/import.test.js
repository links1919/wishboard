// wish import：读嘉立创 EDA 专业版工程（.epro2）。只用手写的合成工程 test/fixtures/import/make-fixture.js，不含任何用户数据。
// 覆盖：zip 读取（GBK 名字、stored + deflate）、墓碑与同 id 覆盖、原理图网表 = PAD_NET 及故意做坏时报告差别、
// 背面器件焊盘位置（手算）、圆角板框（drc-lite 与 lint）、线段串联、导入结果能被 wish route 布线且 drc-lite 为 0。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from '../src/geom/index.js';
import { buildFixture, buildNetlistFixture, writeZipRaw, GBK_EPRU_NAME, EXPECT } from './fixtures/import/make-fixture.js';
import { readZipEntries } from '../src/import/zip.js';
import { parseEpru, liveRecords } from '../src/import/epru.js';
import { chainSegments } from '../src/import/pcb.js';
import { compareNetlists } from '../src/import/compare.js';
import { importProject, writeImport, ImportError, openProject, readSchematic } from '../src/import/index.js';
import { runDrcLite } from '../src/drc-lite/check.js';
import { runLint } from '../src/lint/index.js';
import { loadRules, DEFAULT_RULES } from '../src/lint/load.js';
import { routeDesign } from '../src/route/router.js';
import { buildEpro2 } from '../src/import/export.js';
import { importBoard } from '../src/ui/library.js';
import { main } from '../src/cli/main.js';
import { REPO_ROOT } from './helpers.js';

const clone = (o) => JSON.parse(JSON.stringify(o));
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;
const nearPt = (a, b, tol = 0.01) => near(a[0], b[0], tol) && near(a[1], b[1], tol);
const imp = (opts = {}) => importProject(buildFixture(opts), { allowNetlistDiff: true });

function capture() {
  const out = []; const err = [];
  return { io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, out: () => out.join('\n'), err: () => err.join('\n') };
}

async function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-import-test-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('zip：GBK 文件名（没有 UTF-8 标志位）、UTF-8 标志位、stored 与 deflate 都能读；不支持的压缩方式报错', () => {
  const buf = buildFixture();
  const entries = readZipEntries(buf);
  assert.deepEqual(entries.map((e) => e.name), ['project2.json', '工程.epru', '图片.webp']);
  assert.deepEqual(entries.map((e) => e.method), [0, 8, 0]);
  assert.ok(entries[1].rawName.equals(GBK_EPRU_NAME), '原始名字字节保留');
  assert.match(entries[1].data().toString('utf8').split('\n')[0], /DOCHEAD/);
  assert.equal(JSON.parse(entries[0].data().toString('utf8')).title, '迷你测试工程');
  const utf = writeZipRaw([{ nameBytes: Buffer.from('文件.txt', 'utf8'), data: Buffer.from('hi'), method: 8, utf8: true }]);
  assert.equal(readZipEntries(utf)[0].name, '文件.txt');
  const bad = Buffer.from(buf);
  const cd = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bad.writeUInt16LE(12, cd + 10);
  assert.throws(() => readZipEntries(bad), /不支持的压缩方式 12/);
  assert.throws(() => readZipEntries(Buffer.from('not a zip')), /不是 zip/);
});

const netOf = (sch, pin) => sch.nets.find((n) => n.pins.includes(pin));

test('网表推断 1：名字里带 "/" 的标签（T2/P1.0）和只写一段的标签（P1.0）默认当同一个网络；--label-alias none 关掉', () => {
  const buf = buildNetlistFixture();
  const on = readSchematic(openProject(buf));
  assert.equal(netOf(on, 'R1.1'), netOf(on, 'R2.1'));
  assert.deepEqual(netOf(on, 'R1.1').pins, ['R1.1', 'R2.1']);
  assert.deepEqual([...netOf(on, 'R1.1').aliases].sort(), ['P1.0', 'T2/P1.0']);
  assert.equal(on.inference.labelAlias.length, 1, '推断了什么要写进结果，报告里列出来');
  assert.deepEqual(on.inference.labelAlias[0].names.sort(), ['P1.0', 'T2/P1.0']);
  const off = readSchematic(openProject(buf), { labelAlias: 'none' });
  assert.notEqual(netOf(off, 'R1.1'), netOf(off, 'R2.1'));
  assert.equal(off.inference.labelAlias.length, 0);
});

test('网表推断 2：Power-5V 符号改名成通用的 VCC，VCC 就是 +5V；具体名字（3.3V、VCC+5V）改在 Power-VCC 符号上则不合并', () => {
  const buf = buildNetlistFixture();
  const sch = readSchematic(openProject(buf));
  // R3.1（标签 VCC + 改名成 VCC 的 Power-5V 符号）和 R4.1（没改名的 Power-5V 符号）是同一个网络，网络名取符号上的 +5V
  assert.equal(netOf(sch, 'R3.1'), netOf(sch, 'R4.1'));
  assert.equal(netOf(sch, 'R3.1').name, '+5V');
  assert.deepEqual([...netOf(sch, 'R3.1').aliases].sort(), ['+5V', 'VCC']);
  // 反例：符号上写的具体名字就是网络名，不会因为器件库里的默认名都是 VCC 就合并
  assert.equal(netOf(sch, 'R5.1').name, '3.3V');
  assert.equal(netOf(sch, 'R6.1').name, 'VCC+5V');
  assert.notEqual(netOf(sch, 'R5.1'), netOf(sch, 'R6.1'));
  assert.notEqual(netOf(sch, 'R5.1'), netOf(sch, 'R3.1'));
  assert.deepEqual(sch.inference.powerAlias.map((a) => [a.flag, a.instance, a.device]), [['f3', 'VCC', '+5V']]);
  // 关掉以后：VCC 单独成网
  const off = readSchematic(openProject(buf), { powerAlias: 'none' });
  assert.notEqual(netOf(off, 'R3.1'), netOf(off, 'R4.1'));
  assert.equal(netOf(off, 'R3.1').name, 'VCC');
  assert.equal(off.inference.powerAlias.length, 0);
});

test('记录流：墓碑 = 删除，同 id 以最后一条为准，被删除的不出现在有效记录里', () => {
  const text = [
    '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"u1"}|',
    '{"type":"NET","id":"a"}||{"v":1}|',
    '{"type":"NET","id":"a"}||{"v":2}|', // 覆盖
    '{"type":"NET","id":"b"}||{"v":1}|',
    '{"type":"NET","id":"b"}|||', // 墓碑
    '{"type":"NET","id":"c"}|||', // 一开始就是墓碑
    '{"type":"TEXT","id":"d"}||{"s":"a||b|c"}|' // 内容里有 ||
  ].join('\n');
  const { docs, errors } = parseEpru(text);
  assert.deepEqual(errors, []);
  assert.equal(docs.length, 1);
  const d = docs[0];
  assert.deepEqual(liveRecords(d, 'NET').map((r) => [r.id, r.body.v]), [['a', 2]]);
  assert.equal(d.stats.superseded, 2);
  assert.equal(d.stats.tombstones, 2);
  assert.deepEqual(d.stats.tombByType, { NET: 2 });
  assert.equal(liveRecords(d, 'TEXT')[0].body.s, 'a||b|c');
  // 合成工程：R1 的 COMPONENT 先写 x=500 后写 x=600，NET OLD 与 LINE t_old 被删除
  const r = imp();
  assert.deepEqual(r.design.pcb.place.R1, EXPECT.r1Place);
  assert.equal(r.pcb.netNames.includes('OLD'), false);
  assert.equal(r.pcb.segs.some((s) => s.id === 't_old'), false);
  assert.equal(r.report.source.tombstones['PCB.NET'], 1);
});

test('导入合成工程：器件、网络、别名、位号对照、板框、安装孔、禁布区、铺铜', () => {
  const r = imp();
  assert.equal(r.ok, true);
  const rp = r.report;
  assert.equal(rp.source.title, '迷你测试工程');
  assert.deepEqual(rp.board, EXPECT.board);
  assert.equal(rp.counts.schParts, 4);
  assert.equal(rp.counts.bottomParts, 1);
  assert.equal(rp.counts.mountingHoles, 1);
  assert.equal(rp.counts.designNets, 3);
  assert.equal(rp.counts.pads, 9);
  // 位号：原理图 J1 ↔ PCB P1（Unique ID）
  assert.deepEqual(r.refmap.rows.filter((x) => !x.same).map((x) => [x.sch, x.pcb, x.how]), [['J1', 'P1', 'Unique ID']]);
  // 两个标签别名合成一个网络，选名字长的 SIGNAL，SIG 记在别名里；PCB 里的名字是 SIG，按成员集合对上
  const sig = r.sch.nets.find((n) => n.aliases.includes('SIG'));
  assert.deepEqual(sig.aliases.sort(), ['SIG', 'SIGNAL']);
  assert.deepEqual(sig.pins, ['R1.2', 'R2.1']);
  assert.equal(r.design.pcb.tracks.every((t) => t.net !== 'SIG'), true, '走线的网络名换成设计里的名字');
  assert.deepEqual(rp.netlist.comparison.renamed, [{ sch: 'SIGNAL', pcb: 'SIG', pins: 2 }]);
  assert.deepEqual(r.design.powers, { GND: 'down' });
  // 板框与布局声明
  assert.equal(r.design.meta.layout.board.cornerRadius, 100);
  assert.deepEqual(r.design.meta.wishboard.import.origin, [0, -1000], '工程坐标 = design 坐标 + origin（板框锚点在左上角，板高 1000）');
  assert.deepEqual(r.design.meta.layout.pours, [{ net: 'GND', layers: [1], outline: [0, 0, 1500, 1000] }], '铺铜被裁到板框内');
  const ko = r.design.meta.layout.keepouts[0];
  assert.deepEqual(ko.prohibit, ['POUR'], 'COPPER → POUR（只禁铺铜）');
  assert.equal(ko.polygon.length, 5);
  assert.deepEqual(r.design.meta.layout.mounting, { count: 1, type: 'isolated', screw: 'M3', screwSource: '按孔径推断' });
  const mh = r.design.parts.find((p) => p.id === 'MH1');
  assert.deepEqual(r.design.pcb.place.MH1, [100, 100, 0]);
  assert.equal(mh.pins[1], 'NC');
  assert.equal(r.geometry.footprints.find((f) => f.ref === 'MH1').pads[0].hole, 118.11);
  // 同一份输入，输出完全相同
  assert.deepEqual(imp().design, r.design);
});

test('网表比对：原理图 = PCB 的 PAD_NET 时一致；故意改坏 PCB 的一个焊盘网络时报告差别并报错', () => {
  const ok = importProject(buildFixture());
  assert.equal(ok.ok, true);
  assert.equal(ok.cmp.ok, true);
  assert.equal(ok.cmp.matched, 3);
  const bad = importProject(buildFixture({ breakNetlist: true }));
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'IMP-E10');
  assert.match(bad.errors[0].message, /网表不一致/);
  assert.equal(bad.cmp.differences.length, 1);
  const d = bad.cmp.differences[0];
  assert.deepEqual(d.sch.map((n) => n.name).sort(), ['GND', 'SIGNAL', 'VCC'].filter((n) => n !== 'GND'), 'R2.1 离开了 SIG：涉及 VCC 和 SIGNAL 两个原理图网络');
  assert.deepEqual(d.pcb.map((n) => n.name).sort(), ['SIG', 'VCC']);
  assert.ok(d.pcb.find((n) => n.name === 'VCC').pins.includes('R2.1'));
  assert.ok(d.sch.find((n) => n.name === 'SIGNAL').pins.includes('R2.1'));
  // 差别不影响文件生成（报告可以检查），--allow-netlist-diff 当成功
  assert.ok(bad.design && bad.report.netlist.comparison.differences.length === 1);
  assert.equal(importProject(buildFixture({ breakNetlist: true }), { allowNetlistDiff: true }).ok, true);
  // 比对只看成员集合：改名不算差别，成员少一个算
  const a = [{ name: 'A', pins: ['U1.1', 'U1.2'] }];
  assert.equal(compareNetlists(a, [{ name: 'B', pins: ['U1.1', 'U1.2'] }]).ok, true);
  assert.equal(compareNetlists(a, [{ name: 'A', pins: ['U1.1'] }]).ok, false);
  // --netlist pcb：design.json 取 PCB 的网表（R2.1 在 VCC 上）
  const asPcb = importProject(buildFixture({ breakNetlist: true }), { netlist: 'pcb', allowNetlistDiff: true });
  assert.equal(asPcb.design.parts.find((p) => p.id === 'R2').pins[1], 'VCC');
});

test('背面器件：焊盘沿 x 镜像、层 2、角度取反，板上位置与手算一致；原始角度记在 meta', () => {
  const r = imp();
  const R2 = r.design.parts.find((p) => p.id === 'R2');
  const fp = r.geometry.footprints.find((f) => f.ref === 'R2');
  assert.deepEqual(fp.pads.map((p) => p.layer), [2, 2]);
  assert.deepEqual(r.design.pcb.place.R2, [900, 300, 270]);
  for (const pd of fp.pads) {
    const at = G.placePoint(r.design.pcb.place.R2, pd.at);
    assert.ok(nearPt(at, EXPECT.r2Pads[pd.num]), `R2.${pd.num} 在 ${at}，应为 ${EXPECT.r2Pads[pd.num]}`);
  }
  assert.deepEqual(r.design.meta.wishboard.bottomParts.R2, { side: 'bottom', angle: 90, pcbRef: 'R2' });
  // 顶层器件不镜像：R1 焊盘 1 在 (565, 700)
  const r1 = r.geometry.footprints.find((f) => f.ref === 'R1');
  assert.deepEqual(r1.pads.map((p) => p.layer), [1, 1]);
  assert.ok(nearPt(G.placePoint(r.design.pcb.place.R1, r1.pads[0].at), [565, 700]));
  // 走线端点正好落在背面焊盘上（底层线段的终点 = R2.1 焊盘中心）
  const bottom = r.design.pcb.tracks.find((t) => t.layer === 2);
  assert.ok(nearPt(bottom.points[bottom.points.length - 1], EXPECT.r2Pads[1]));
  assert.equal(R2.pins[1], 'SIGNAL');
  // 背面焊盘只在底层：drc-lite 把它放在层 2
  const d = runDrcLite(r.design, r.geometry);
  assert.deepEqual(d.errors, []);
});

test('线段串联：乱序、首尾相接的线段串成一条折线；T 形分叉处断开；不同线宽/层不合并', () => {
  const r = imp();
  const top = r.design.pcb.tracks.filter((t) => t.net === 'SIGNAL' && t.layer === 1);
  assert.equal(top.length, 1);
  const pts = top[0].points;
  const want = EXPECT.sigTrack;
  const fwd = pts.length === want.length && pts.every((p, i) => nearPt(p, want[i]));
  const rev = pts.length === want.length && pts.every((p, i) => nearPt(p, want[want.length - 1 - i]));
  assert.ok(fwd || rev, `折线 ${JSON.stringify(pts)} 应为 ${JSON.stringify(want)}（或反向）`);
  assert.equal(r.report.counts.trackSegments, 7);
  const seg = (id, a, b, extra = {}) => ({ id, net: 'N', layer: 1, width: 10, a, b, ...extra });
  const t = chainSegments([seg('1', [0, 0], [10, 0]), seg('2', [10, 0], [10, 10]), seg('3', [10, 0], [20, 0]), seg('4', [30, 0], [40, 0], { width: 12 }), seg('5', [20, 0], [30, 0])]);
  // (10,0) 有 3 条线汇合：断开成 3 条折线；线宽 12 的单独一条
  assert.equal(t.filter((x) => x.width === 10).length, 3);
  assert.equal(t.filter((x) => x.width === 12).length, 1);
  assert.deepEqual(chainSegments([seg('a', [0, 0], [5, 0]), seg('b', [5, 0], [5, 5], { layer: 2 })]).length, 2);
});

test('圆角板框：圆角处的铜离板边太近，drc-lite 和 lint 都报；直角板框同一位置不报；圆角下位置没问题的不误报', () => {
  const base = imp();
  const rounded = clone(base.design);
  const square = clone(base.design);
  delete square.meta.layout.board;
  const addTrack = (d, a, b) => { d.pcb.tracks.push({ net: 'VCC', layer: 1, width: 10, points: [a, b] }); };
  // (32, 32) 离两条直边 ≥ 27 mil，但离圆弧只有 100 − |(32,32) − (100,100)| − 5 ≈ −1.2 mil
  addTrack(rounded, [30, 30], [34, 30]); addTrack(square, [30, 30], [34, 30]);
  const edgeErr = (d) => runDrcLite(d, base.geometry).errors.filter((e) => e.code === 'DL-05');
  assert.equal(edgeErr(rounded).length, 1, '圆角板框：圆弧处太近');
  assert.equal(edgeErr(square).length, 0, '直角板框：离直边 25 mil ≥ 12，不报');
  // 圆弧上离边 ≥ 12 的位置：圆角和直角都不报
  const ok = clone(base.design); addTrack(ok, [60, 60], [64, 60]);
  assert.equal(edgeErr(ok).length, 0);
  // 圆角板框里贴近直边（不在圆角区）的铜，和直角板框完全一致
  const straightNear = clone(base.design); addTrack(straightNear, [400, 20], [420, 20]);
  assert.equal(edgeErr(straightNear).length, 0);
  const tooNear = clone(base.design); addTrack(tooNear, [400, 10], [420, 10]);
  assert.equal(edgeErr(tooNear).length, 1);
  // lint WL-OUT-003（器件外框离板边 ≥ 1 mm）：R1 外框左下角 (45, 45) 离直边 45 mil ≥ 40，但离圆弧只有 22 mil
  const rulesDoc = loadRules(DEFAULT_RULES);
  const only = { ...rulesDoc, rules: rulesDoc.rules.filter((x) => x.id === 'WL-OUT-003') };
  const lintOut = (d) => runLint({ design: d, geometry: base.geometry, rulesDoc: only }).results[0];
  rounded.pcb.place.R1 = [105, 75, 0]; square.pcb.place.R1 = [105, 75, 0];
  const lr = lintOut(rounded); const ls = lintOut(square);
  assert.equal(lr.status, 'fail');
  assert.match(lr.evidence.join(' '), /R1 外框距圆角板边/);
  assert.equal(ls.status, 'pass');
  const fine = clone(base.design); fine.pcb.place.R1 = [150, 150, 0];
  assert.equal(lintOut(fine).status, 'pass', '圆角区之外的位置不误报');
  // 几何函数本身：圆角点到边界的距离
  assert.ok(near(G.pointEdgeDist(32, 32, 1500, 1000, 100), 100 - Math.hypot(68, 68)));
  assert.equal(G.pointEdgeDist(500, 500, 1500, 1000, 100), 500);
  assert.equal(G.cornerRadiusOf({ board: { width: 100, height: 40 }, meta: { layout: { board: { cornerRadius: 999 } } } }), 20, '半径不超过短边的一半');
});

test('导入结果能被 wish route 布线（含背面焊盘和圆角板框），drc-lite 为 0', () => {
  const r = imp();
  const out = routeDesign(clone(r.design), r.geometry, { stripTracks: true, stitch: true, context: 'standalone' });
  assert.equal(out.report.failures.length, 0, JSON.stringify(out.report.failures));
  assert.equal(out.report.stats.nets_routed, out.report.stats.nets_total - out.report.stats.nets_already);
  const d = runDrcLite(out.design, r.geometry);
  assert.deepEqual(d.errors.map((e) => e.text), []);
  // SIGNAL 的一端在背面焊盘上：布线里必须有底层线段或过孔把它接出来
  const sigLayers = new Set(out.design.pcb.tracks.filter((t) => t.net === 'SIGNAL').map((t) => t.layer));
  assert.ok(sigLayers.has(2), '背面焊盘 R2.1 要由底层走线接出');
  // 路径不进圆角外：所有走线端点都在圆角板框内
  for (const t of out.design.pcb.tracks) for (const p of t.points) assert.ok(G.pointInBoard(p, 1500, 1000, 100), `${p} 在圆角外`);
});

test('WL-DFM-001 看器件在哪一面：顶面器件和背面器件外框重叠不算间距不够；同一面照报', () => {
  const r = imp();
  const rules = loadRules(DEFAULT_RULES);
  const dfm001 = (design, geometry) => runLint({ design, geometry, rulesDoc: rules }).results.find((x) => x.id === 'WL-DFM-001');
  const stack = (geometry) => {
    const d = clone(r.design);
    d.pcb.place.R2 = [...d.pcb.place.R1]; // R2 压在 R1 正下方
    return { design: d, geometry: clone(geometry) };
  };
  const a = stack(r.geometry);
  assert.ok(a.geometry.footprints.find((f) => f.ref === 'R2').pads.every((p) => p.layer === 2), '前提：R2 是背面器件');
  const opp = dfm001(a.design, a.geometry);
  assert.ok(!(opp.evidence || []).join('\n').includes('R1–R2'), `顶面与背面不比较：${(opp.evidence || []).join(' | ')}`);
  // 同一个器件改到顶面，同样的位置就是外框重叠
  const b = stack(r.geometry);
  for (const p of b.geometry.footprints.find((f) => f.ref === 'R2').pads) p.layer = 1;
  const same = dfm001(b.design, b.geometry);
  assert.equal(same.status, 'fail');
  assert.match((same.evidence || []).join('\n'), /R1–R2 外框重叠/);
});

test('WL-DFM-004 的网格按导入前工程里的坐标判断（meta.wishboard.import.origin），没有 origin 的设计照旧', () => {
  const r = imp();
  const rules = loadRules(DEFAULT_RULES);
  const dfm004 = (design) => runLint({ design, geometry: r.geometry, rulesDoc: rules }).results.find((x) => x.id === 'WL-DFM-004');
  const d = clone(r.design);
  // 板高不是 5 mil 整数倍：工程坐标 y = 25 mil（在网格上），平移到板框左下角后是 1000.4 + 25
  d.meta.wishboard.import.origin = [0, -1000.4];
  for (const id of Object.keys(d.pcb.place)) d.pcb.place[id] = [100, 1025.4, d.pcb.place[id][2] || 0];
  // 安装孔不再参加网格检查。让 R1 和其他器件错开，避免同网焊盘对齐掩盖原点误差。
  d.pcb.place.R1 = [635, 1465.4, 0];
  const withOrigin = dfm004(d);
  assert.equal(withOrigin.status, 'pass', (withOrigin.evidence || []).join(' | '));
  assert.match(withOrigin.evidence[0], /0 个坐标不在 5 mil 网格上（按导入前工程里的坐标判断）/);
  delete d.meta.wishboard.import.origin;
  assert.notEqual(dfm004(d).status, 'pass', '没有 origin 时按 design 坐标判断：1025.4 不在网格上');
});

test('只禁铺铜（POUR）的禁布区不挡走线和过孔：querySegment、布线器复核都放行；COPPER 禁布区照挡', async () => {
  const { buildObstacles, querySegment } = await import('../src/drc-lite/geometry.js');
  const r = imp();
  const wall = (prohibit) => {
    const d = clone(r.design);
    d.pcb.tracks = []; d.pcb.vias = [];
    d.meta.layout.keepouts = [{ id: 'wall', kind: 'generic', rect: [0, 0, 1500, 1000], layers: 'all', prohibit }];
    return d;
  };
  const probe = { layer: 1, net: 'SIG', a: [700, 500], b: [800, 500], width: 10 };
  const hits = (prohibit) => querySegment(buildObstacles(wall(prohibit), r.geometry).obstacles, probe, 6).filter((h) => h.obstacle.kind === 'keepout');
  assert.equal(hits(['POUR']).length, 0, 'POUR 不挡走线');
  assert.equal(hits(['COMPONENT']).length, 0, 'COMPONENT 不挡走线');
  assert.equal(hits(['COPPER']).length, 1, 'COPPER 挡走线');
  assert.equal(hits(['TRACK']).length, 1, 'TRACK 挡走线');
  // 布线器：整板盖一块 POUR 禁布区也照样布通，复核没有因禁布区退回任何网络（B5 里 10 个网络因此被整网退回过）
  const out = routeDesign(wall(['POUR']), r.geometry, { stripTracks: true, stitch: true, context: 'standalone' });
  assert.equal(out.report.failures.length, 0, JSON.stringify(out.report.failures));
  assert.deepEqual(out.report.verify.rejected, []);
  const blocked = routeDesign(wall(['COPPER']), r.geometry, { stripTracks: true, stitch: true, context: 'standalone' });
  assert.ok(blocked.report.failures.length > 0, '整板 COPPER 禁布区下布不通');
});

test('wish import 命令：写出四个文件；网表不一致退出码 1 但文件照写；文件不存在退出码 2；输出确定', async () => {
  await withTmp(async (dir) => {
    const good = path.join(dir, 'mini.epro2');
    fs.writeFileSync(good, buildFixture());
    const c = capture();
    assert.equal(await main(['import', good, '--out', path.join(dir, 'out')], c.io), 0, c.err());
    for (const f of ['design.json', 'geometry.json', 'import-report.json', 'import-report.md']) assert.ok(fs.existsSync(path.join(dir, 'out', f)), f);
    assert.match(c.out(), /导入完成：迷你测试工程/);
    const rep = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'import-report.json'), 'utf8'));
    assert.equal(rep.netlist.comparison.ok, true);
    assert.match(fs.readFileSync(path.join(dir, 'out', 'import-report.md'), 'utf8'), /位号对照/);
    // 工程文件没被改动
    assert.ok(fs.readFileSync(good).equals(buildFixture()));
    // 同样输入再导一次：文件逐字节相同
    const d1 = fs.readFileSync(path.join(dir, 'out', 'design.json'), 'utf8');
    await main(['import', good, '--out', path.join(dir, 'out2')], capture().io);
    assert.equal(fs.readFileSync(path.join(dir, 'out2', 'design.json'), 'utf8'), d1);
    // 不一致
    const broken = path.join(dir, 'broken.epro2');
    fs.writeFileSync(broken, buildFixture({ breakNetlist: true }));
    const c2 = capture();
    assert.equal(await main(['import', broken, '--out', path.join(dir, 'out3')], c2.io), 1);
    assert.match(c2.err(), /IMP-E10/);
    assert.ok(fs.existsSync(path.join(dir, 'out3', 'design.json')));
    assert.equal(await main(['import', broken, '--out', path.join(dir, 'out4'), '--allow-netlist-diff'], capture().io), 0);
    // 输入错误
    const c3 = capture();
    assert.equal(await main(['import', path.join(dir, 'none.epro2'), '--out', dir], c3.io), 2);
    assert.match(c3.err(), /找不到文件/);
    fs.writeFileSync(path.join(dir, 'bad.epro2'), 'not a zip');
    assert.equal(await main(['import', path.join(dir, 'bad.epro2'), '--out', dir], capture().io), 2);
    assert.equal(await main(['import', good], capture().io), 2);
    assert.equal(await main(['import', good, '--out', dir, '--netlist', 'x'], capture().io), 2);
  });
});

test('仓库里提交的 mini.epro2 与生成器的结果一致（命令行帮助里的例子用它）', () => {
  const file = path.join(REPO_ROOT, 'test', 'fixtures', 'import', 'mini.epro2');
  assert.ok(fs.existsSync(file), '先运行 node test/fixtures/import/make-fixture.js 生成 mini.epro2');
  assert.deepEqual(importProject(file).design, importProject(buildFixture()).design);
});

test('ImportError：没有 .epru、有多个 .epru 时给出明确的错误码', () => {
  const none = writeZipRaw([{ nameBytes: Buffer.from('a.txt'), data: Buffer.from('x'), method: 0 }]);
  assert.throws(() => importProject(none), (e) => e instanceof ImportError && e.code === 'IMP-E02');
  const two = writeZipRaw([{ nameBytes: Buffer.from('a.epru'), data: Buffer.from(''), method: 0 }, { nameBytes: Buffer.from('b.epru'), data: Buffer.from(''), method: 0 }]);
  assert.throws(() => importProject(two), (e) => e instanceof ImportError && e.code === 'IMP-E03');
  const empty = writeZipRaw([{ nameBytes: Buffer.from('a.epru'), data: Buffer.from('{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"u"}|\n'), method: 0 }]);
  assert.throws(() => importProject(empty), (e) => e instanceof ImportError && e.code === 'IMP-E04');
  assert.equal(typeof writeImport, 'function');
});

test('圆角板框：布线器的格子在圆角外一律不可走；直角板框同一格子可走', async () => {
  const { Space } = await import('../src/route/space.js');
  const { resolveParams } = await import('../src/route/params.js');
  const { HARD } = await import('../src/route/grid.js');
  const base = imp();
  const mk = (rounded) => {
    const d = clone(base.design);
    d.pcb.tracks = []; d.pcb.vias = [];
    if (!rounded) delete d.meta.layout.board;
    return new Space(d, base.geometry, resolveParams({}));
  };
  const cell = (S, x, y) => (y / S.grid.step) * S.grid.nx + x / S.grid.step;
  const R = mk(true); const Q = mk(false);
  assert.equal(R.board.r, 100);
  const tR = R.width(10).fixed; const tQ = Q.width(10).fixed;
  // (30, 30)：离直边 30 mil（≥ 12 + 5），在圆弧外 → 圆角板不可走，直角板可走
  assert.equal(tR[cell(R, 30, 30)], HARD);
  assert.notEqual(tQ[cell(Q, 30, 30)], HARD);
  // (70, 70)：到圆弧 100 − 42.4 = 57.6 mil → 两种板都可走
  assert.notEqual(tR[cell(R, 70, 70)], HARD);
  // 过孔格子同理
  assert.equal(R.via.fixed[cell(R, 40, 40)], HARD);
  assert.notEqual(Q.via.fixed[cell(Q, 40, 40)], HARD);
});

test('导入的 meta 字段符合 schemas/import.schema.json（wish schema import），并且非法字段会被拦住', async () => {
  const { validateWith } = await import('../src/schema/index.js');
  const r = imp();
  const meta = { layout: r.design.meta.layout, wishboard: r.design.meta.wishboard };
  assert.deepEqual(validateWith('import', meta), []);
  const bad = clone(meta);
  bad.layout.board.cornerRadius = -1;
  bad.layout.keepouts[0].prohibit = ['NOPE'];
  bad.wishboard.bottomParts.R2.side = 'top';
  assert.ok(validateWith('import', bad).length >= 3);
  const c = capture();
  assert.equal(await main(['schema', 'import'], c.io), 0);
  assert.match(c.out(), /cornerRadius/);
});

test('多板导入：按 BOARD 关联选页和 PCB；CLI、上传和导出不默认选第一块', async () => {
  const bytes = buildFixture({ multi: true });
  assert.throws(() => importProject(bytes), /甲板、乙板.*wish import.*--board/);
  assert.throws(() => importProject(bytes, { board: '丙板' }), /丙板.*甲板、乙板/);
  assert.throws(() => importBoard('两块.epro2', bytes), /甲板、乙板.*wish import.*--board/);
  assert.throws(() => buildEpro2(bytes), /暂不支持多板工程/);
  for (const [board, ref] of [['甲板', 'R3'], ['乙板', 'R4']]) {
    const r = importProject(bytes, { board });
    assert.equal(r.ok, true);
    assert.equal(r.design.parts.find(p => p.id === ref).pins[2], 'N_R2_1');
    assert.deepEqual(r.sch.parts.map(p => p.ref).sort(), ['C1', 'J1', 'R2', ref]);
    assert.deepEqual(r.sch.parts.find(p => p.ref === ref).position, { page: 0, x: 300, y: -100 });
    assert.deepEqual(r.pcb.comps.map(p => p.designator).sort(), ['C1', 'P1', 'R2', ref]);
  }
  await withTmp(async dir => {
    const file = path.join(dir, 'multi.epro2');
    fs.writeFileSync(file, bytes);
    const c = capture(), args = ['import', file, '--out', dir];
    assert.equal(await main(args, c.io), 2);
    assert.match(c.err(), /甲板、乙板/);
    assert.equal(await main([...args, '--board', '乙板'], c.io), 0);
  });
});
