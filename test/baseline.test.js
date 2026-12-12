// 基线回归：对 555 呼吸灯基线（复制在 test/fixtures/555-baseline/）跑 lint，逐条比对预期结论和关键测量值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runLint } from '../src/lint/index.js';
import { RULES, TEST_DIR } from './helpers.js';

const dir = path.join(TEST_DIR, 'fixtures', '555-baseline');
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const design = read('design.json');
const geometry = read('geometry-v2.json');
const expected = read('expected-status.json');
const report = runLint({ design, geometry, rulesDoc: RULES });
const byId = Object.fromEntries(report.results.map((r) => [r.id, r]));
const ev = (id) => byId[id].evidence.join('\n');

test('基线：每条规则的结论与 expected-status.json 一致', () => {
  const actual = Object.fromEntries(report.results.map((r) => [r.id, r.status]));
  assert.deepEqual(actual, expected.status);
});

test('基线：汇总 通过 13、不通过 23、无法判断 3、不适用 11、人工检查 13，通过率 13/39（63 条规则）', () => {
  assert.deepEqual(report.summary.counts, expected.summary.counts);
  assert.equal(`${report.summary.passRate.pass} / ${report.summary.passRate.of}`, expected.summary.passRate);
  assert.equal(byId['WL-RTE-015'].status, 'pass');
  assert.equal(byId['WL-RTE-016'].status, 'fail');
  assert.equal(byId['WL-RTE-017'].status, 'fail');
  assert.equal(byId['WL-RTE-018'].status, 'fail');
  assert.match(ev('WL-RTE-018'), /死头 1 个：GND 层 2 端点 \(107\.7, 970\.1\)（走线 #61/);
  assert.deepEqual(report.warnings, []);
});

test('基线关键测量值与人工评审一致', () => {
  assert.match(ev('WL-MECH-004'), /#22（VBAT，层 1，20\.0 mil） 铜边距 J2\.3 18\.9 mil/);
  assert.match(ev('WL-RTE-003'), /#37（VSYS，层 1，16\.0 mil） \(860\.0, 40\.0\)→\(279\.7, 40\.0\)（580\.3 mil，与下板边平行）铜边距下板边 32\.0 mil/);
  assert.match(ev('WL-RTE-003'), /#75（GND，层 2，20\.0 mil）.*铜边距左板边 50\.0 mil < 80 mil/);
  assert.match(ev('WL-PWR-001'), /C1 的 VBUS 焊盘 \(560\.0, 679\.4\) 到 U1\.4 265\.5 mil/);
  assert.match(ev('WL-PART-003'), /CC 下拉 R2\.1 到 J1\.B5（CC2）中心距 178\.2 mil > 150 mil/);
  assert.match(ev('WL-OUT-003'), /D2 外框距上板边 32\.7 mil.*R5 外框距上板边 36\.0 mil/);
  assert.match(ev('WL-DFM-001'), /间隙 < 12 mil 的 26 对/);
  assert.match(ev('WL-PWR-004'), /J2\.2 → Q1\.7 的 BAT_N 走线 167\.4 mil/);
});

test('基线 WL-RTE-010：126 段走线全部正交（严格相等 120 段），28 个 90° 拐点，判不通过；WL-RTE-014 无斜线判通过（不重复计分）', () => {
  assert.equal(byId['WL-RTE-010'].status, 'fail');
  assert.match(ev('WL-RTE-010'), /走线段 126 段，其中水平或竖直的正交线段 126 段（.*坐标严格相等的只有 120 段/);
  assert.match(ev('WL-RTE-010'), /90° 直角拐点 28 个/);
  assert.equal(byId['WL-RTE-014'].status, 'pass');
  assert.match(ev('WL-RTE-014'), /斜线 0 段/);
});

test('基线：geometry 与 design.json 有 12 个焊盘网络不一致，lint 以 design.json 为准并在说明中列出', () => {
  assert.ok(report.notes.some((n) => n.startsWith('geometry 中 12 个焊盘的网络名')), report.notes.join('\n'));
});

test('基线：在内存中补上 powerPaths 后，WL-PWR-003 可以自动判断（人工评审按同样的起止焊盘算出比值 1.00）', () => {
  const withPaths = structuredClone(design);
  withPaths.meta.layout = {
    powerPaths: [
      { net: 'VBUS', from: 'J1.A9', to: 'U1.4', current_mA: 300 },
      { net: 'VBAT', from: 'U1.5', to: 'J2.1', current_mA: 300 },
      { net: 'VBAT', from: 'J2.1', to: 'SW1.3', current_mA: 300 },
      { net: 'BAT_N', from: 'J2.2', to: 'Q1.6', current_mA: 300 }
    ]
  };
  const r = runLint({ design: withPaths, geometry, rulesDoc: RULES, only: ['WL-PWR-003'] }).results[0];
  assert.equal(r.status, 'pass', r.evidence.join('\n'));
  assert.match(r.evidence.join('\n'), /比值 1\.00/);
});

test('基线 fixture 是原文件的逐字节副本（基线 run 目录中的原文件不被修改）', () => {
  const orig = path.resolve(TEST_DIR, '..', 'runs', '2026-12-06_opus-5.5_555', 'design');
  if (!fs.existsSync(orig)) return; // 只拷贝了 test/ 时跳过
  for (const f of ['design.json', 'geometry-v2.json']) {
    assert.ok(fs.readFileSync(path.join(orig, f)).equals(fs.readFileSync(path.join(dir, f))), `${f} 与基线原文件不一致`);
  }
});
