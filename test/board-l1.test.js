// L1 整板模板 boards/555-breathing-typec 的验收目标（任务 03b 第 7 节）：must 规则没有失败、没有无法判断；
// lint 通过率（不计不适用和人工）≥ 80 %；drc-lite 0 错误；所有网络完全连通；官方 intent.js 0 错误（找到官方 Skill 时）。
// 实际值写进 boards/555-breathing-typec/README.md 和 cases/01-555-breathing-typec/reports/l1-vs-baseline.md。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { loadLibrary } from '../src/blocks/load.js';
import { loadBoard, listBoards, buildAndCheck, boardMismatch } from '../src/boards/index.js';
import { loadRules, DEFAULT_RULES } from '../src/lint/load.js';
import { inspectDiagonals } from '../src/lint/routing.js';
import { findSkill, runIntentOnly } from '../src/verify/official.js';
import { previewSvg, boardDesign } from '../tools/preview-svg.js';

const spec = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json'), 'utf8'));
const board = loadBoard('555-breathing-typec');
const r = buildAndCheck({ spec, blocksDoc: board.blocks, floorplan: board.floorplan, routes: board.routes, intent: board.intent,
  library: loadLibrary(), rulesDoc: loadRules(DEFAULT_RULES), now: new Date('2026-12-08T00:00:00Z') });
const summary = r.lint.summary;

test('板模板列表与内容：floorplan、routes、layout-intent、README、preview.svg 都在；blocks.json 与用例 01 的 golden 一致', () => {
  assert.deepEqual(listBoards().map((b) => b.id), ['555-breathing-typec']);
  for (const f of ['floorplan.json', 'routes.json', 'layout-intent.json', 'blocks.json', 'README.md', 'preview.svg']) assert.ok(fs.existsSync(path.join(board.dir, f)), f);
  const golden = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'blocks.json'), 'utf8'));
  assert.deepEqual(boardMismatch(golden, board), []);
  assert.equal(board.routes.tracks.length, 0, '自 03g 起 L1 模板块间走线改由 wish route 自动生成，不留手工块间走线');
});

test('板子 54 × 37 mm，四个 M2.5 接地孔；不超过 spec 的尺寸默认上限（55 × 40 mm）；平面布局检查没有问题', () => {
  assert.deepEqual(board.floorplan.board, { width_mm: 54, height_mm: 37 });
  assert.deepEqual(r.expanded.holes.map((h) => h.ref), ['H1', 'H2', 'H3', 'H4']);
  assert.deepEqual(r.floorplanCheck.issues, []);
});

test('must 级规则：没有不通过，也没有无法判断', () => {
  const bad = r.lint.results.filter((x) => x.severity === 'must' && (x.status === 'fail' || x.status === 'unknown'));
  assert.deepEqual(bad.map((x) => `${x.id} ${x.status}`), []);
});

test('lint 通过率 ≥ 80 %（基线 13/39）；62 条规则下为 40/42（95.2 %，WL-RTE-014～018 全通过、整板 0 非地过孔）', () => {
  const pr = summary.passRate;
  assert.ok(pr.ratio >= 0.8, `${pr.pass}/${pr.of}`);
  assert.deepEqual([pr.pass, pr.of], [40, 42]);
  assert.deepEqual(r.lint.results.filter((x) => x.status === 'fail').map((x) => x.id).sort(), ['WL-PART-002', 'WL-PWR-003']);
  for (const id of ['WL-PART-005', 'WL-PART-006', 'WL-PART-007', 'WL-RTE-014', 'WL-RTE-015', 'WL-RTE-016', 'WL-RTE-017', 'WL-RTE-018']) {
    assert.equal(r.lint.results.find((x) => x.id === id).status, 'pass', id);
  }
  assert.equal((r.expanded.design.pcb.vias || []).filter((v) => v.net && v.net !== 'GND').length, 0, 'L1 整板非地过孔应为 0');
  assert.equal(summary.counts.unknown, 0);
  const diag = inspectDiagonals(r.expanded.design.pcb.tracks, [], { diagMax: 50, hasGeometry: false });
  assert.equal(diag.non45.length, 0);
  assert.equal(diag.tooLong.length, 0);
});

test('drc-lite 0 错误；所有网络完全连通（GND 按声明的两面铺铜计）', () => {
  assert.deepEqual(r.drc.errors, []);
  assert.deepEqual(r.connectivity.unconnected, []);
  assert.deepEqual(r.expanded.pending, []);
});

const skill = findSkill();
test('官方 intent.js（临时副本）0 错误', { skip: skill.notFound ? `没有找到官方 eprj3 Skill（${skill.tried.join('；')}）` : false }, () => {
  const it = runIntentOnly({ skill, design: r.expanded.design });
  assert.equal(it.status, 'pass', JSON.stringify(it.errors));
  assert.deepEqual(it.errors, []);
});

test('preview.svg 与生成脚本的输出一致（tools/preview-svg.js --board）', () => {
  const { design, geometry } = boardDesign('555-breathing-typec', spec);
  const svg = previewSvg({ design, geometry, scale: 0.45, title: 'L1 板模板 555-breathing-typec' });
  // 只比较内容，不比较行尾：Windows 上 core.autocrlf=true 检出的文件是 CRLF
  const lf = (t) => t.replace(/\r\n/g, '\n');
  assert.equal(lf(fs.readFileSync(path.join(board.dir, 'preview.svg'), 'utf8')), lf(svg), '重新生成：node tools/preview-svg.js --board 555-breathing-typec --spec cases/01-555-breathing-typec/golden/spec.json --out boards/555-breathing-typec/preview.svg --scale 0.45');
});

test('L1 只能改参数：换块、改端口接法、少实例都报出差异（L1-B03 的内容）；只改参数没有差异', () => {
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const params = clone(board.blocks); params.instances.find((x) => x.id === 'chg').params = { charge_mA: 400 };
  assert.deepEqual(boardMismatch(params, board), []);
  const swapped = clone(board.blocks); swapped.instances.find((x) => x.id === 'osc').block = 'tp4056-charger';
  assert.ok(boardMismatch(swapped, board).length >= 1);
  const rewired = clone(board.blocks); rewired.instances.find((x) => x.id === 'led').ports.VCC = 'VBAT';
  const m = boardMismatch(rewired, board);
  assert.ok(m.length >= 1 && m.every((x) => x.where && x.msg && x.fix), JSON.stringify(m));
  const fewer = clone(board.blocks); fewer.instances = fewer.instances.filter((x) => x.id !== 'led');
  assert.ok(boardMismatch(fewer, board).length >= 1);
});
