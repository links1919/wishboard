// wish route 的 GND 扇出和命令行测试（任务 03c 第 10 节 9、12）：
//   9. 先布信号线、再打 GND 扇出过孔，过孔合法；
//  12. 命令行：退出码 0、1、2，--help / -h；被禁布区完全隔开时的失败报告。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as G from '../src/geom/index.js';
import { REPO_ROOT, makeBoard, lintRule } from './helpers.js';
import { routeDesign } from '../src/route/router.js';
import { buildContext } from '../src/lint/context.js';
import { runDrcLite } from '../src/drc-lite/check.js';

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cleanup = [];
after(() => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------- 9. GND 扇出在布线之后
test('GND 扇出：先布信号线，再给每个贴片 GND 焊盘打自己的过孔；过孔离同网络焊盘边缘 ≥ 6 mil，drc-lite 0 错误，WL-RTE-007 通过', () => {
  const b = makeBoard({
    width: 800, height: 400, powers: { GND: 'down' },
    parts: [
      { id: 'R1', fp: 'R0603', at: [200, 200, 0], pins: { 1: 'GND', 2: 'SIG' } },
      { id: 'R2', fp: 'R0603', at: [600, 200, 0], pins: { 1: 'SIG', 2: 'GND' } },
      { id: 'U1', fp: 'SOIC8', at: [400, 300, 0], pins: { 1: 'SIG2', 4: 'GND', 5: 'SIG2' } }
    ],
    meta: { layout: { pours: [{ net: 'GND', layers: [1, 2], outline: [0, 0, 800, 400] }] } }
  });
  const r = routeDesign(b.design, b.geometry, {});
  assert.equal(r.ok, true, JSON.stringify(r.report.failures));
  const fan = r.autoVias.filter((v) => v.kind === 'fanout');
  const routeVias = r.autoVias.filter((v) => v.kind !== 'fanout');
  assert.ok(fan.length >= 3, `3 个 GND 焊盘各有自己的扇出过孔，实际 ${fan.length} 个`);
  assert.ok(r.autoVias.findIndex((v) => v.kind === 'fanout') >= routeVias.length, '扇出过孔排在布线过孔后面（先布线后扇出）');
  const ctx = buildContext({ design: r.design, geometry: b.geometry });
  const gPads = ctx.pads.filter((p) => p.net === 'GND');
  for (const v of fan) {
    assert.equal(v.net, 'GND');
    const gap = Math.min(...gPads.map((p) => G.pointRectDist(v.at, p.rect))) - v.diameter / 2;
    assert.ok(gap >= 6 - 1e-6, `过孔 (${v.at}) 离 GND 焊盘边缘 ${gap} mil`);
  }
  for (const p of gPads) assert.ok(fan.some((v) => G.pointRectDist(v.at, p.rect) <= 100), `${p.ref}.${p.num} 100 mil 内有扇出过孔`);
  assert.equal(runDrcLite(r.design, b.geometry).errors.length, 0);
  assert.equal(lintRule({ design: r.design, geometry: b.geometry }, 'WL-RTE-007').status, 'pass');
  const noFan = routeDesign(b.design, b.geometry, { fanout: false });
  assert.equal(noFan.autoVias.filter((v) => v.kind === 'fanout').length, 0, '--no-fanout 不打扇出过孔');
  assert.deepEqual(noFan.autoTracks.filter((t) => t.kind !== 'fanout'), r.autoTracks.filter((t) => t.kind !== 'fanout'), '扇出在布线之后：有没有扇出，信号线完全一样');
});

// ---------------------------------------------------------------- 12. 命令行
const cli = (args) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), 'route', ...args], { encoding: 'utf8', cwd: REPO_ROOT });

function cliBoards() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-route-cli-'));
  cleanup.push(dir);
  const parts = [
    { id: 'R1', fp: 'R0603', at: [150, 150, 0], pins: { 1: 'A', 2: 'B' } },
    { id: 'R2', fp: 'R0603', at: [450, 150, 0], pins: { 1: 'A', 2: 'B' } }
  ];
  const ok = makeBoard({ width: 600, height: 300, powers: { GND: 'down' }, parts });
  // 一道贯穿整板、两层都禁布的墙：A、B 都布不通
  const wall = makeBoard({ width: 600, height: 300, powers: { GND: 'down' }, parts, meta: { layout: { keepouts: [{ kind: 'mechanical', rect: [290, 0, 310, 300], reason: '测试：隔断' }] } } });
  const write = (name, v) => { const f = path.join(dir, name); fs.writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`); return f; };
  return {
    dir,
    ok: { design: write('ok.json', ok.design), geometry: write('ok-geo.json', ok.geometry) },
    wall: { design: write('wall.json', wall.design), geometry: write('wall-geo.json', wall.geometry) }
  };
}

test('wish route 命令行：全部布通退出码 0（--out 写新文件，不改输入）；布不通退出码 1 并输出失败报告；输入错误退出码 2', () => {
  const f = cliBoards();
  const inBytes = fs.readFileSync(f.ok.design, 'utf8');
  const out = path.join(f.dir, 'routed.json');
  const r0 = cli(['--design', f.ok.design, '--geometry', f.ok.geometry, '--out', out, '--report', path.join(f.dir, 'report.json')]);
  assert.equal(r0.status, 0, r0.stdout + r0.stderr);
  assert.match(r0.stdout, /新布通 2，原本已连通 0，布不通 0/);
  assert.equal(fs.readFileSync(f.ok.design, 'utf8'), inBytes, '输入文件不变');
  const routed = readJson(out);
  assert.equal(routed.meta.wishboard.routing.tool, 'wish route');
  assert.ok(routed.pcb.tracks.length >= 2);
  assert.ok(readJson(path.join(f.dir, 'report.json')).elapsed_ms >= 0, '耗时写在报告里');

  const r1 = cli(['--design', f.wall.design, '--geometry', f.wall.geometry]);
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /布不通 2/);
  assert.match(r1.stdout, /网络 A/);
  assert.match(r1.stdout, /A\. /);
  const j = cli(['--design', f.wall.design, '--geometry', f.wall.geometry, '--json']);
  assert.equal(j.status, 1);
  const rep = JSON.parse(j.stdout);
  for (const fl of rep.failures) assert.ok(fl.options.length >= 2 && fl.options.length <= 4, JSON.stringify(fl.options));
  // 被禁布区完全隔开：禁布区是机械或用户约束，不能作为选项去改；也不给“手写这条线”（手写的线也穿不过禁布区）。
  // 保留“移动器件”，最后一项写明被哪块禁布区隔开、它从哪里来、工具不能改
  const a = rep.failures.find((x) => x.net === 'A');
  assert.match(a.blockages[0].text, /被禁布区（测试：隔断，\[290, 0, 310, 300\]）完全隔开/);
  assert.match(a.blockages[0].text, /来自 design\.json 的 meta\.layout\.keepouts\[0\]（机械约束），工具不能修改它/);
  assert.ok(!a.options.some((x) => x.kind === 'keepout' || (x.edit && /keepouts/.test(x.edit.path))), JSON.stringify(a.options));
  assert.ok(!a.options.some((x) => x.kind === 'manual'));
  assert.equal(a.options[0].kind, 'place');
  const last = a.options[a.options.length - 1];
  assert.equal(last.kind, 'ask-user');
  assert.equal(last.text, '把错误原文发给用户：网络 A 被禁布区（测试：隔断，[290, 0, 310, 300]）隔开，它来自 design.json 的 meta.layout.keepouts[0]（机械约束），工具不能修改它');

  for (const args of [
    ['--design', f.ok.design],
    ['--design', path.join(f.dir, 'nope.json'), '--geometry', f.ok.geometry],
    ['--design', f.ok.design, '--geometry', f.ok.geometry, '--out', f.ok.design],
    ['--design', f.ok.design, '--geometry', f.ok.geometry, '--grid', 'abc']
  ]) {
    const r2 = cli(args);
    assert.equal(r2.status, 2, `${args.join(' ')}\n${r2.stdout}${r2.stderr}`);
    assert.ok(r2.stderr.length > 0);
  }
});

test('wish route --help / -h：不超过 30 行，列出用法、选项和退出码', () => {
  for (const flag of ['--help', '-h']) {
    const r = cli([flag]);
    assert.equal(r.status, 0);
    const lines = r.stdout.trimEnd().split('\n');
    assert.ok(lines.length <= 30, `${lines.length} 行`);
    assert.match(r.stdout, /--strip-tracks/);
    assert.match(r.stdout, /0 全部布通；1 有网络布不通.*；2 输入错误/);
  }
});

// ---------------------------------------------------------------- 审核意见 2.4：导热过孔、单独运行时补缝合过孔
test('--strip-tracks 保留完全落在同网络焊盘里的导热过孔；单独运行默认补 GND 缝合过孔（声明了地铜时），--no-stitch 不补，没声明地铜也不补', async () => {
  const { loadLibrary } = await import('../src/blocks/load.js');
  const { compose } = await import('../src/compose/index.js');
  const { expand } = await import('../src/floorplan/expand.js');
  const golden = path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden');
  const spec = readJson(path.join(golden, 'spec.json'));
  const library = loadLibrary();
  const composed = compose({ spec, blocksDoc: readJson(path.join(golden, 'blocks.json')), library });
  const ex = expand({ composed, floorplan: readJson(path.join(golden, 'floorplan.json')), library, spec, now: new Date('2026-12-08T00:00:00Z'), stitch: false });
  const pads = buildContext({ design: ex.design, geometry: ex.geometry }).pads;
  const inPad = (v) => pads.some((q) => q.net && q.net === v.net && G.pointInRect(v.at, q.rect, -v.diameter / 2));
  const thermal = ex.design.pcb.vias.filter(inPad);
  assert.ok(thermal.length >= 4, `用例 01 的 U1 散热焊盘里应有导热过孔，实际 ${thermal.length}`);
  assert.ok(ex.design.pcb.vias.length > thermal.length, '还有不在焊盘里的过孔（安装孔接地过孔等），strip 应删掉它们');
  assert.ok(ex.design.meta.layout.pours.some((p) => p.net === 'GND'), '用例 01 声明了两面地铜');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-route-strip-'));
  cleanup.push(dir);
  const dFile = path.join(dir, 'design.json'); const gFile = path.join(dir, 'geometry.json');
  fs.writeFileSync(dFile, JSON.stringify(ex.design)); fs.writeFileSync(gFile, JSON.stringify(ex.geometry));
  const runCli = (extra, tag) => {
    const out = path.join(dir, `${tag}.json`); const rep = path.join(dir, `${tag}-report.json`);
    const r = cli(['--design', dFile, '--geometry', gFile, '--strip-tracks', '--out', out, '--report', rep, ...extra]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { stdout: r.stdout, design: readJson(out), report: readJson(rep) };
  };
  const on = runCli([], 'on');
  const key = (v) => `${v.net}@${v.at.join(',')}`;
  const kept = new Set(on.design.pcb.vias.map(key));
  for (const v of thermal) assert.ok(kept.has(key(v)), `导热过孔 ${key(v)} 被删了`);
  assert.match(on.stdout, new RegExp(`保留 ${thermal.length} 个完全落在同网络焊盘里的过孔`));
  assert.ok(on.report.stats.stitch_vias > 0, '声明了地铜：单独运行默认补缝合过孔');
  assert.equal(on.report.stitch.added, on.report.stats.stitch_vias);
  assert.equal(on.design.meta.wishboard.routing.stitch, on.report.stats.stitch_vias);
  assert.equal(runDrcLite(on.design, ex.geometry).errors.length, 0);
  assert.match(on.stdout, /GND 缝合 \d+/);

  const off = runCli(['--no-stitch'], 'off');
  assert.equal(off.report.stats.stitch_vias, 0);
  assert.deepEqual(off.design.pcb.vias.filter(inPad).map(key).sort(), thermal.map(key).sort());
  assert.equal(on.design.pcb.vias.length - off.design.pcb.vias.length, on.report.stats.stitch_vias, '两次只差缝合过孔');

  const noPour = JSON.parse(JSON.stringify(ex.design));
  noPour.meta.layout.pours = [];
  fs.writeFileSync(dFile, JSON.stringify(noPour));
  const np = runCli([], 'nopour');
  assert.equal(np.report.stats.stitch_vias, 0);
  assert.ok(np.report.notes.some((n) => n.includes('没有声明地铺铜')), np.report.notes.join('\n'));
});

test('wish route --explain 与 --sketch CLI：打印代价明细、草图并排对比、--json 及参数校验', () => {
  const f = cliBoards();
  const r1 = cli(['--design', f.ok.design, '--geometry', f.ok.geometry, '--explain', 'A']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /路线代价解释：网络 A/);
  assert.match(r1.stdout, /基础线长：/);

  const r2 = cli(['--design', f.ok.design, '--geometry', f.ok.geometry, '--explain', 'A', '--sketch', '120,150;120,230;420,230;420,150', '--json']);
  assert.equal(r2.status, 0, r2.stderr);
  const j = JSON.parse(r2.stdout);
  assert.equal(j.explain.net, 'A');
  assert.equal(j.explain.sketch.legal, true);
  assert.ok(j.explain.comparison);

  // --sketch 没有配 --explain，或 --explain 指定的网络不存在 → 退出码 2
  assert.equal(cli(['--design', f.ok.design, '--geometry', f.ok.geometry, '--sketch', '100,100;200,100']).status, 2);
  assert.equal(cli(['--design', f.ok.design, '--geometry', f.ok.geometry, '--explain', 'NO_SUCH_NET']).status, 2);
});
