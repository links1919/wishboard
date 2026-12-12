// 客户端输出的解析与核对（任务 04），输入是录制好的客户端输出（test/fixtures/client/），不需要客户端：
// PCB DRC、原理图 DRC、铺铜、几何比较、导出核对（外框、钻孔、BOM、坐标）、回读 → pcb.tracks、泪滴。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { parsePcbDrc, parseSchDrc, parsePour } from '../src/client/parse.js';
import { compareGeometry, TOLERANCE_MIL } from '../src/client/geomcmp.js';
import { checkExports, smdRefsOf, inspectGerberZip, decodeText, parseCsv } from '../src/client/exportcheck.js';
import { toDesignCopper, holesFromReadback, holesVsGeometry } from '../src/client/readback.js';
import { teardropFills, teardropAt } from '../src/client/teardrops.js';
import { applyReadback } from '../src/cli/commands/readback.js';
import { compareCopper } from '../tools/bench-b4.js';

const FIX = path.join(REPO_ROOT, 'test', 'fixtures', 'client', 'l1');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const raw = (name) => readJson(path.join(FIX, 'raw', `${name}.json`));
const design = () => readJson(path.join(FIX, 'design.json'));
const geometry = () => readJson(path.join(FIX, 'geometry.json'));
const readback = () => readJson(path.join(FIX, 'readback.json'));
const outFile = (re) => fs.readFileSync(path.join(FIX, 'outputs', fs.readdirSync(path.join(FIX, 'outputs')).find((f) => re.test(f))));

test('PCB DRC：0 违规时 ok；有违规时给出规则、位置、层、网络和位号（客户端不给网络名，按对象 id 查出来）', () => {
  const clean = parsePcbDrc(raw('pcb-drc'));
  assert.equal(clean.ok, true);
  assert.equal(clean.count, 0);
  assert.equal(clean.ruleSet, 'JLCPCB Capability(Two Layers Board)');
  const bad = parsePcbDrc(raw('pcb-drc-violation'));
  assert.equal(bad.ok, false);
  assert.equal(bad.count, 1);
  const v = bad.violations[0];
  assert.equal(v.rule, 'Safe Spacing');
  assert.deepEqual(v.layers, [1]);
  assert.deepEqual(v.at, [1434.6, 889.9]);
  assert.ok(v.objects.some((o) => o.type === 'fill'), '一方是泪滴铜皮');
  assert.match(v.net, /PROT_BAT_N/);
  assert.ok(v.refs.includes('Q1.8'), JSON.stringify(v.refs));
  assert.deepEqual(bad.byRule, { 'Safe Spacing': 1 });
  // 铺铜之前：大量“未连接”违规，按规则归类
  const unrouted = parsePcbDrc(raw('pcb-drc-unrouted'));
  assert.equal(unrouted.ok, false);
  assert.ok(unrouted.count > 0);
  assert.ok(Object.keys(unrouted.byRule).length >= 1);
  // 没有 checkDetailed 结果：不完整，不算通过
  const none = parsePcbDrc({ ruleName: 'x', detailedErr: 'timeout' });
  assert.equal(none.ok, false);
  assert.equal(none.complete, false);
});

test('原理图 DRC：只有 fatal、error 算不通过；警告照列', () => {
  const s = parseSchDrc(raw('sch-drc'));
  assert.equal(s.ok, true);
  assert.equal(s.counts.fatal, 0);
  assert.equal(s.counts.error, 0);
  assert.ok(s.counts.warning >= 1);
  assert.ok(s.violations.some((v) => v.level === 'warning' && v.rule === 'ATTRMATCHCODE'));
  const bad = parseSchDrc({ passed: false, counts: { fatalError: 0, error: 1, warn: 0 }, violations: [{ rule: 'NETPORT', type: 'error', primitives: [{ name: 'U1($1I1)' }] }] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.violations[0].refs, ['U1']);
});

test('铺铜：每层铜块数、孤岛数（保留孤岛与删除孤岛的块数之差）、GND 是否全部连通（剩余飞线）', () => {
  const p = parsePour(raw('pour'), { nets: ['GND'] });
  assert.equal(p.ok, true, p.summary);
  assert.deepEqual(p.layers.map((l) => l.layer).sort(), [1, 2]);
  for (const l of p.layers) {
    assert.equal(l.net, 'GND');
    assert.ok(l.regions >= 1);
    assert.equal(l.islands, l.regionsWithIslands - l.regions);
    assert.equal(l.islandAt.length, l.islands);
  }
  assert.equal(p.connected.GND, true);
  const left = parsePour({ ...raw('pour'), ratlines: { total: 3, byNet: { GND: 3 } } }, { nets: ['GND'] });
  assert.equal(left.ok, false);
  assert.equal(left.connected.GND, false);
  assert.match(left.summary, /GND 未全部连通（剩 3 条飞线）/);
});

test('几何比较：构建结果与缓存一致；差 0.1 mil 以内不报，超过就列出并指明功能块', () => {
  const built = raw('geometry-built');
  const d = design();
  const ok = compareGeometry(built, geometry(), d);
  assert.equal(ok.ok, true, ok.summary);
  assert.equal(TOLERANCE_MIL, 0.1);
  assert.ok(ok.pads >= 100);
  const nudge = (dx) => {
    const b = JSON.parse(JSON.stringify(built));
    const fp = b.footprints.find((f) => f.ref === 'R3');
    fp.pads[0].at = [fp.pads[0].at[0] + dx, fp.pads[0].at[1]];
    return compareGeometry(b, geometry(), d);
  };
  assert.equal(nudge(0.09).ok, true);
  const bad = nudge(0.25);
  assert.equal(bad.ok, false);
  assert.equal(bad.diffs.length, 1);
  assert.equal(bad.diffs[0].ref, 'R3');
  assert.equal(bad.diffs[0].block, 'tp4056-charger');
  const gone = JSON.parse(JSON.stringify(built));
  gone.footprints = gone.footprints.filter((f) => f.ref !== 'C1');
  assert.ok(compareGeometry(gone, geometry(), d).missing.some((m) => m.ref === 'C1'));
});

test('导出核对：真实导出的 Gerber、BOM、坐标文件四项都通过；改动设计后对应一项不通过', () => {
  const d = design();
  const rb = readback();
  const holes = holesFromReadback(rb);
  const files = { gerber: outFile(/^Gerber_.*\.zip$/), bomCsv: outFile(/^BOM_.*\.csv$/), pnpCsv: outFile(/^PickAndPlace_.*\.csv$/) };
  const smd = smdRefsOf({ readback: rb });
  const good = checkExports(files, { design: d, throughHoles: holes, smdRefs: smd });
  assert.deepEqual(good.checks.map((c) => [c.id, c.ok]), [['outline', true], ['drill', true], ['bom', true], ['pnp', true]], JSON.stringify(good.checks, null, 1));
  const gz = inspectGerberZip(files.gerber);
  assert.ok(gz.names.some((n) => /\.GKO$/i.test(n)));
  assert.equal(gz.holes.length, d.pcb.vias.length + holes.length, '去重后的钻孔 = 过孔 + 通孔焊盘');
  assert.ok(parseCsv(decodeText(files.bomCsv)).length > 10, 'BOM csv 是 UTF-16LE、制表符分隔');

  const wider = { ...d, board: { ...d.board, width: d.board.width + 50 } };
  assert.equal(checkExports(files, { design: wider, throughHoles: holes, smdRefs: smd }).checks.find((c) => c.id === 'outline').ok, false);
  const moreVias = { ...d, pcb: { ...d.pcb, vias: [...d.pcb.vias, { net: 'GND', at: [10, 10], diameter: 24, drill: 12 }] } };
  assert.equal(checkExports(files, { design: moreVias, throughHoles: holes, smdRefs: smd }).checks.find((c) => c.id === 'drill').ok, false);
  const extraPart = { ...d, parts: [...d.parts, { id: 'R99', pins: {} }] };
  const bom = checkExports(files, { design: extraPart, throughHoles: holes, smdRefs: smd }).checks.find((c) => c.id === 'bom');
  assert.equal(bom.ok, false);
  assert.match(bom.detail, /BOM 缺：R99/);
  const pnp = checkExports(files, { design: d, throughHoles: holes, smdRefs: [...smd, 'U99'] }).checks.find((c) => c.id === 'pnp');
  assert.equal(pnp.ok, false);
  assert.match(pnp.detail, /缺：U99/);
});

test('回读 → pcb.tracks / pcb.vias：线段串成折线，过孔原样；通孔焊盘的钻孔与几何缓存对照', () => {
  const rb = readback();
  const c = toDesignCopper(rb);
  const d = design();
  assert.equal(c.vias.length, d.pcb.vias.length);
  assert.equal(c.segments, rb.lines.filter((l) => l.layer === 1 || l.layer === 2).length);
  assert.ok(c.tracks.length < c.segments, '首尾相接的线段合并了');
  const segs = c.tracks.reduce((s, t) => s + t.points.length - 1, 0);
  assert.equal(segs, c.segments + c.arcs, '合并前后线段总数不变');
  // 设计里的每条走线，端点都能在回读的折线里找到
  const ends = new Set(c.tracks.flatMap((t) => t.points.map((p) => `${Math.round(p[0])},${Math.round(p[1])}`)));
  for (const t of d.pcb.tracks) for (const p of [t.points[0], t.points.at(-1)]) assert.ok(ends.has(`${Math.round(p[0])},${Math.round(p[1])}`), JSON.stringify(p));
  const r = applyReadback(d, rb, { source: 'test' });
  assert.equal(r.design.pcb.tracks.length, c.tracks.length);
  assert.equal(r.design.meta.wishboard.readback.segments, c.segments);
  assert.notEqual(d.pcb.tracks.length, r.design.pcb.tracks.length, '不改输入对象');
  const holes = holesFromReadback(rb);
  assert.ok(holes.some((h) => h.ref === 'H1' && h.hole.type === 'ROUND' && h.plated));
  const hv = holesVsGeometry(holes, geometry(), d);
  assert.deepEqual(hv.missing, [], '全部直插焊盘和槽孔均已写回钻孔数据');
});

test('泪滴：按 meta.layout.teardrops 算同网络铜皮，离别的网络太近的不画并说明', () => {
  const d = design();
  const td = teardropFills(d, geometry());
  assert.equal(td.declared, (d.meta.layout.teardrops || []).length);
  assert.ok(td.fills.length >= 1 && td.fills.length + td.problems.length >= td.declared, '每处至少一个分支：画了，或说明为什么没画');
  for (const f of td.fills) {
    assert.ok([1, 2].includes(f.layer));
    assert.ok(f.points.length >= 4);
    assert.ok(f.length > 0 && f.length <= f.branchWidth * 2 + 1e-9);
  }
  for (const p of td.problems) assert.match(p, /空间不够，按铜间距复核后没有画泪滴/);
  assert.deepEqual(teardropFills({ ...d, meta: { ...d.meta, layout: { ...d.meta.layout, teardrops: [] } } }, geometry()), { fills: [], problems: [], declared: 0 });
  // 三段在拐点相接的 Y 形接头（用例 01 L2 运行记录里 VSYS 的 (1285, 1195)）：没有直通的主干，不画，并说明不是空间问题
  const y = { pcb: { tracks: [
    { net: 'VSYS', layer: 1, width: 20, points: [[1265, 1175], [1285, 1195], [1285, 1463]] },
    { net: 'VSYS', layer: 1, width: 20, points: [[1320, 1160], [1285, 1195]] }
  ] } };
  const ry = teardropAt(y, { at: [1285, 1195], net: 'VSYS', layer: 1, trunkWidth: 20, branchWidth: 20 });
  assert.deepEqual(ry.polygons, []);
  assert.match(ry.problem, /没有直通的主干（0 段穿过、3 段在此结束.*梯形泪滴不适用/);
});

test('B4 对照（tools/bench-b4.js）：模板走线逐段在回读里找；自动布线新增的铜按网络汇总', () => {
  const d = design();
  const rb = readback();
  const same = compareCopper(d, rb);
  assert.equal(same.kept, same.templateSegments, '构建没有改动模板走线');
  assert.equal(same.lost, 0);
  assert.deepEqual(same.added, {});
  // 少一段模板线、多两段 GND 线（像客户端自动布线那样）
  const lines = rb.lines.slice(1).concat([
    { net: 'GND', layer: 2, width: 7.98, from: [0, 0], to: [30, 40] },
    { net: 'GND', layer: 1, width: 10, from: [30, 40], to: [30, 60] }
  ]);
  const r = compareCopper(d, { ...rb, lines });
  assert.equal(r.lost, 1);
  assert.deepEqual(r.added.GND, { segments: 2, length: 70, layers: [2, 1], widths: [7.98, 10] });
});
