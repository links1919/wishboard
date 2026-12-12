// 用例 1 的 7 个功能块：wish block check 全部通过（格式、原理图自检、lint-pcb 无 must 失败、drc-lite 0 错误、块内连通、
// 官方 intent.js 0 错误——找到官方 Skill 时运行）；参数越界和原理图断线能被查出来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadLibrary } from '../src/blocks/load.js';
import { checkBlock, NOT_APPLICABLE, NOT_APPLICABLE_MOUNTING } from '../src/blocks/check.js';
import { checkBlockSch } from '../src/blocks/schcheck.js';
import { instantiate } from '../src/blocks/instantiate.js';
import { findSkill } from '../src/verify/official.js';

const lib = loadLibrary();
const IDS = ['astable-555-cmos', 'led-breathing-driver', 'li-ion-protect-dw01a', 'mounting-holes', 'slide-switch-power', 'tp4056-charger', 'usbc-sink-5v'];
const clone = (o) => JSON.parse(JSON.stringify(o));

test('仓库自带 7 个功能块，全部通过格式检查', () => {
  assert.deepEqual([...lib.blocks.keys()].filter((k) => !k.startsWith('test-')), IDS);
  assert.deepEqual(lib.problems, []);
});

for (const id of IDS) {
  test(`block check ${id}：原理图自检、lint（无 must 失败）、drc-lite 0 错误、块内全部连通`, () => {
    const r = checkBlock({ library: lib, id, official: false });
    assert.equal(r.ok, true, r.why.join('；'));
    assert.deepEqual(r.sch.problems, []);
    assert.deepEqual(r.lint.results.filter((x) => x.severity === 'must' && x.status !== 'pass' && x.status !== 'na' && x.status !== 'manual').map((x) => x.id), []);
    assert.equal(r.drc.errors.length, 0);
    assert.deepEqual(r.connectivity.unconnected, []);
    // 过滤掉的规则都在 NOT_APPLICABLE 表里，并写了理由
    for (const f of r.lint.filtered) assert.ok(NOT_APPLICABLE[f.id] || NOT_APPLICABLE_MOUNTING[f.id] || /MECH-00[37]/.test(f.id), f.id);
  });
}

const skill = findSkill();
test('block check：7 个块在临时副本上运行官方 intent.js，0 个错误', { skip: skill.notFound ? `没有找到官方 eprj3 Skill（${skill.tried.join('；')}）` : false }, () => {
  for (const id of IDS) {
    const r = checkBlock({ library: lib, id, official: true });
    assert.equal(r.intent.status, 'pass', `${id}：${r.intent.summary} ${JSON.stringify(r.intent.errors)}`);
    assert.equal(r.ok, true, `${id}：${r.why.join('；')}`);
  }
});

test('block check：参数越界被查出（充电电流 5 A、555 周期 100 s、未知螺钉规格）', () => {
  const bad = [
    ['tp4056-charger', { charge_mA: 5000 }, /charge_mA = 5000（5 A）超出允许范围/],
    ['astable-555-cmos', { period_s: 100 }, /period_s/],
    ['mounting-holes', { screw: 'M5' }, /screw/]
  ];
  for (const [id, params, re] of bad) {
    const r = checkBlock({ library: lib, id, params, official: false });
    assert.equal(r.ok, false, id);
    assert.ok(r.problems.some((p) => re.test(p.msg)), `${id}: ${r.problems.map((p) => p.msg).join('；')}`);
  }
});

test('block check：基线取值可以直接作为参数传入（555 的 ra、rb、ct）', () => {
  const r = checkBlock({ library: lib, id: 'astable-555-cmos', params: { ra: '47k', rb: '330k', ct: '10uF' }, official: false });
  assert.equal(r.ok, true, r.why.join('；'));
  assert.equal(r.values.ra, '47k');
});

test('原理图自检：导线端点挪开、两个网络相碰都能查出', () => {
  const b = clone(lib.blocks.get('slide-switch-power').block);
  const inst = instantiate(b, {});
  const w = inst.sch.wires[0];
  w.points[0] = [w.points[0][0] + 7, w.points[0][1] + 3];
  const r = checkBlockSch(inst);
  assert.ok(r.problems.some((p) => p.code === 'SCH-02' || p.code === 'SCH-03'), JSON.stringify(r.problems));
  const inst2 = instantiate(clone(lib.blocks.get('slide-switch-power').block), {});
  const a = inst2.sch.wires.find((x) => x.net !== inst2.sch.wires[0].net);
  if (a) {
    a.points.push(inst2.sch.wires[0].points[0]);
    assert.ok(checkBlockSch(inst2).problems.some((p) => p.code === 'SCH-04'));
  }
});

test('architecture：参数算出的阻值不在器件目录里（charge_mA=500 → 2.4k）时报 ARCH-C01，给出目录里最接近的值和对应结果；指标建议值也换成目录里有的', async () => {
  const { checkArchitecture } = await import('../src/blocks/architecture.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { REPO_ROOT } = await import('./helpers.js');
  const spec = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json'), 'utf8'));
  const doc = (params) => ({ version: 1, instances: [
    { id: 'usb', block: 'usbc-sink-5v', ports: { VBUS: 'VBUS', GND: 'GND' } },
    { id: 'chg', block: 'tp4056-charger', params, ports: { VIN: 'VBUS', BAT: 'VBAT', GND: 'GND' } }
  ] });
  const bad = checkArchitecture({ doc: doc({ charge_mA: 500 }), spec, library: lib });
  const c01 = bad.issues.find((i) => i.code === 'ARCH-C01');
  assert.ok(c01, JSON.stringify(bad.issues.map((i) => i.code)));
  assert.match(c01.msg, /由参数算出的 rprog = 2\.4k，器件目录里没有 2\.4k/);
  assert.match(c01.fix, /3\.9k → 电池充电电流 307\.7 mA/);
  assert.match(c01.fix, /需等选型功能（任务 06）/);
  const m01 = bad.issues.find((i) => i.code === 'ARCH-M01');
  assert.match(m01.fix, /3\.6k 不在器件目录里，改用目录里能达标的 "rprog": "3\.9k"/);
  const ok = checkArchitecture({ doc: doc({ charge_mA: 300 }), spec, library: lib });
  assert.deepEqual(ok.issues.filter((i) => i.code === 'ARCH-C01'), []);
});

test('库中所有直插和槽孔焊盘都有钻孔尺寸', () => {
  for (const [id, { block }] of lib.blocks) {
    const { pcb, geometry } = instantiate(block, {});
    for (const fp of geometry.footprints) for (const pad of fp.pads) {
      if (pad.layer !== 12 && !pcb.throughHole?.includes(fp.ref) && pad.hole?.type !== 'SLOT') continue;
      const h = pad.hole;
      assert.ok(typeof h === 'number' ? h > 0 : h?.width > 0 && h.length > 0, `${id} ${fp.ref}.${pad.num}`);
    }
  }
});
