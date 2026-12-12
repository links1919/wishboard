// lint 核心：规则注册表与 rules.json 一一对应、人工检查项、缺少 geometry 时的退化、汇总口径、退出码、确定性、不修改输入。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, RULES } from './helpers.js';
import { runLint, exitCodeFor, summarize } from '../src/lint/index.js';
import { IMPLEMENTATIONS, registryWarnings } from '../src/lint/registry.js';
import { InputError } from '../src/lint/load.js';
import { toJson, toMarkdown, toText } from '../src/lint/report.js';

const sample = () => makeBoard({
  parts: [
    { id: 'J1', fp: 'CONN2', at: [500, 150, 0], pins: { 1: 'VCC', 2: 'GND' } },
    { id: 'R1', fp: 'R0603', at: [900, 600, 0], pins: { 1: 'VCC', 2: 'GND' } }
  ],
  tracks: [{ net: 'VCC', layer: 1, width: 20, points: [[460, 150], [460, 600], [870, 600]] }],
  vias: [{ net: 'GND', at: [930, 660], diameter: 24, drill: 12 }],
  meta: { current_mA: 300 }
});

test('rules.json 与实现一一对应：auto = true 的规则都有实现，implemented 与实现一致，没有多余实现', () => {
  assert.deepEqual(registryWarnings(RULES), []);
  for (const r of RULES.rules) {
    const has = Object.prototype.hasOwnProperty.call(IMPLEMENTATIONS, r.id);
    assert.equal(typeof r.check.implemented, 'boolean', `${r.id} 缺少 check.implemented`);
    assert.equal(r.check.implemented, has, `${r.id} 的 implemented 与实现不一致`);
    assert.equal(r.check.auto, has, `${r.id}：auto 与实现不一致`);
  }
});

test('规则总数 63 条，其中 auto = true 50 条', () => {
  assert.equal(RULES.rules.length, 63);
  assert.equal(RULES.rules.filter((r) => r.check.auto).length, 50);
});

test('rules.json 中 auto = true 的规则没有实现时，启动时给出警告', () => {
  const doc = { rules: [...RULES.rules, { id: 'WL-TEST-999', title: '测试', category: 'dfm', priority: 'P7', severity: 'advisory', check: { auto: true, implemented: true, method: '' } }] };
  const w = registryWarnings(doc);
  assert.ok(w.some((x) => x.includes('WL-TEST-999') && x.includes('没有实现')), w.join('\n'));
  const report = runLint({ ...sample(), rulesDoc: doc, only: ['WL-TEST-999'] });
  assert.equal(report.results[0].status, 'unknown');
  assert.ok(report.warnings.length >= 1);
});

test('auto = false 的规则输出“人工检查”，不运行实现', () => {
  const report = runLint({ ...sample(), rulesDoc: RULES });
  const manual = report.results.filter((r) => r.status === 'manual').map((r) => r.id);
  const expected = RULES.rules.filter((r) => !r.check.auto).map((r) => r.id);
  assert.deepEqual(manual, expected);
  assert.ok(manual.includes('WL-PWR-007') && manual.includes('WL-RTE-011'));
});

test('缺少 --geometry 时仍能运行：需要焊盘的规则给出“无法判断”并说明原因，其余照常判断', () => {
  const b = sample();
  const report = runLint({ design: b.design, geometry: null, rulesDoc: RULES });
  const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
  assert.equal(byId['WL-DFM-001'].status, 'unknown');
  assert.match(byId['WL-DFM-001'].evidence[0], /缺少 --geometry/);
  assert.equal(byId['WL-RTE-007'].status, 'unknown');
  assert.equal(byId['WL-MECH-001'].status, 'unknown');
  assert.equal(byId['WL-OUT-002'].status, 'fail', '板框尺寸不需要 geometry');
  assert.equal(byId['WL-RTE-003'].status, 'pass', '走线离板边不需要 geometry');
});

test('汇总：通过率不计“不适用”和“人工检查”', () => {
  const results = [
    { id: 'a', priority: 'P0', severity: 'must', status: 'pass' },
    { id: 'b', priority: 'P0', severity: 'must', status: 'fail' },
    { id: 'c', priority: 'P2', severity: 'should', status: 'unknown' },
    { id: 'd', priority: 'P2', severity: 'should', status: 'na' },
    { id: 'e', priority: 'P6', severity: 'must', status: 'manual' }
  ];
  const s = summarize(results);
  assert.deepEqual(s.counts, { pass: 1, fail: 1, unknown: 1, na: 1, manual: 1 });
  assert.deepEqual([s.passRate.pass, s.passRate.of], [1, 3]);
  assert.deepEqual([s.passRateDecided.pass, s.passRateDecided.of], [1, 2]);
  assert.equal(s.bySeverity.must.fail, 1);
  assert.equal(s.byPriority.P2.na, 1);
});

test('退出码口径：--fail-on must、should、none', () => {
  const fails = (sev) => [{ status: 'fail', severity: sev }];
  assert.equal(exitCodeFor(fails('must'), 'must'), 1);
  assert.equal(exitCodeFor(fails('should'), 'must'), 0);
  assert.equal(exitCodeFor(fails('should'), 'should'), 1);
  assert.equal(exitCodeFor(fails('advisory'), 'should'), 0);
  assert.equal(exitCodeFor(fails('must'), 'none'), 0);
});

test('--only 中有不存在的规则 ID 时报输入错误', () => {
  assert.throws(() => runLint({ ...sample(), rulesDoc: RULES, only: ['WL-NOPE-001'] }), InputError);
});

test('确定性：同样的输入两次输出完全相同；不修改输入对象', () => {
  const b = sample();
  const before = JSON.stringify(b);
  const meta = { version: 'test', command: 'x', inputs: { design: 'd', geometry: 'g', rules: 'r', rulesUpdated: null, rulesCount: 62 } };
  const r1 = runLint({ ...b, rulesDoc: RULES });
  const r2 = runLint({ ...b, rulesDoc: RULES });
  assert.equal(toJson(r1, meta), toJson(r2, meta));
  assert.equal(toMarkdown(r1, meta), toMarkdown(r2, meta));
  assert.equal(toText(r1, meta), toText(r2, meta));
  assert.equal(JSON.stringify(b), before);
});

test('每条结果都有 id、title、priority、severity、status、evidence、fix 字段', () => {
  const report = runLint({ ...sample(), rulesDoc: RULES });
  for (const r of report.results) {
    for (const k of ['id', 'title', 'priority', 'severity', 'status', 'evidence']) assert.ok(r[k] !== undefined, `${r.id} 缺少 ${k}`);
    assert.ok('fix' in r);
    assert.ok(['pass', 'fail', 'unknown', 'na', 'manual'].includes(r.status));
    assert.ok(Array.isArray(r.evidence) && r.evidence.length > 0, `${r.id} 没有证据`);
  }
});
