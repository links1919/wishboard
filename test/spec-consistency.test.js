// 规格：格式校验与一致性规则。每条规则至少一个触发用例和一个不触发用例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runConsistency, RULES, batteryRange } from '../src/spec/consistency.js';
import { checkSpecObject } from '../src/spec/check.js';
import { baseSpec } from './spec-helpers.js';

const findings = (spec, rule) => runConsistency(spec).filter((f) => f.rule === rule);
const clone = (o) => JSON.parse(JSON.stringify(o));

test('规则表：六条规则，编号唯一', () => {
  assert.deepEqual(RULES.map((r) => r.id), ['SPEC-C01', 'SPEC-C02', 'SPEC-C03', 'SPEC-C04', 'SPEC-C05', 'SPEC-C06']);
});

test('基准规格没有任何发现', () => {
  assert.deepEqual(runConsistency(baseSpec()), []);
  const r = checkSpecObject(baseSpec());
  assert.deepEqual(r.issues, []);
  assert.equal(r.changed, false);
});

test('SPEC-C01 触发（禁止升压）：12 V 输出、5 V 输入、约束 no-boost → 矛盾 + 选择题', () => {
  const s = baseSpec({ constraints: [{ id: 'C1', kind: 'no-boost', text: '不允许用升压芯片', locked: true }] });
  s.power.rails.push({ name: 'V12', v_min: 11.4, v_max: 12.6, source: 'VBUS', via: 'direct' });
  const [f] = findings(s, 'SPEC-C01');
  assert.equal(f.level, 'error');
  assert.match(f.msg, /不允许升压。这是需求本身的矛盾/);
  assert.equal(f.question.id, 'Q-C01-V12');
  assert.equal(f.question.kind, 'conflict');
  assert.equal(f.question.options.length, 4);
});

test('SPEC-C01 触发（没有升压功能）与不触发（有 boost 功能且 via 为 boost；输出不高于输入）', () => {
  const s = baseSpec();
  s.power.rails.push({ name: 'V12', v_min: 11.4, v_max: 12.6, source: 'VBUS', via: 'direct' });
  const [f] = findings(s, 'SPEC-C01');
  assert.match(f.msg, /没有升压类功能/);
  assert.equal(f.question, undefined, '缺少功能是模型能自己补的，不问用户');
  const ok = clone(s);
  ok.functions.push({ id: 'boost', kind: 'boost', desc: '升压到 12 V' });
  ok.power.rails[1].via = 'boost';
  assert.deepEqual(findings(ok, 'SPEC-C01'), []);
  assert.deepEqual(findings(baseSpec(), 'SPEC-C01'), []);
});

test('SPEC-C02 触发：电池直出 5 V 轨没有稳压；LDO 不能升压；不触发：轨在电池范围内或有对应稳压', () => {
  const s = baseSpec({ power: { input: null, battery: { chemistry: 'li-ion', cells: 1, capacity_mAh: 500 }, rails: [
    { name: 'VBAT', v_min: 3.0, v_max: 4.2, source: 'battery', via: 'direct' },
    { name: 'V5', v_min: 4.9, v_max: 5.1, source: 'battery', via: 'direct' }
  ] } });
  const [f] = findings(s, 'SPEC-C02');
  assert.equal(f.where, 'power.rails[1]（V5）');
  assert.match(f.msg, /高于电池最高电压，但没有对应的稳压功能/);
  assert.match(f.msg, /按化学体系的典型值/);
  const ldo = clone(s);
  ldo.power.rails[1].via = 'ldo';
  ldo.functions.push({ id: 'reg', kind: 'ldo', desc: 'LDO' });
  assert.match(findings(ldo, 'SPEC-C02')[0].msg, /via 写的 ldo 做不到/);
  const boost = clone(s);
  boost.power.rails[1].via = 'boost';
  boost.functions.push({ id: 'reg', kind: 'boost', desc: '升压' });
  assert.deepEqual(findings(boost, 'SPEC-C02'), []);
  const low = clone(s);
  low.power.rails[1] = { name: 'V3V3', v_min: 3.2, v_max: 3.4, source: 'battery', via: 'ldo' };
  assert.equal(findings(low, 'SPEC-C02').length, 0, '3.3 V 在 3.0～4.2 V 之内，按规则原文不判矛盾');
  assert.deepEqual(batteryRange({ power: { battery: { chemistry: 'li-ion', cells: 2 } } }), { vmin: 6, vmax: 8.4, derived: true });
});

test('SPEC-C03 触发：面向用户的接口、无安装方式、无尺寸；问题里已问时降为说明；不触发：有尺寸或有安装方式', () => {
  const s = baseSpec({ mechanical: { layers: 2 } });
  const [f] = findings(s, 'SPEC-C03');
  assert.equal(f.level, 'warning');
  assert.match(f.msg, /usb/);
  const asked = baseSpec({ mechanical: { layers: 2 }, questions: [{ id: 'Q1', q: '尺寸？', field: 'mechanical.max_width_mm', default: 50 }] });
  assert.equal(findings(asked, 'SPEC-C03')[0].level, 'info');
  assert.deepEqual(findings(baseSpec({ mechanical: { max_width_mm: 30 } }), 'SPEC-C03'), []);
  assert.deepEqual(findings(baseSpec({ mechanical: { mounting: { type: 'isolated' } } }), 'SPEC-C03'), []);
  const noneMount = baseSpec({ mechanical: { mounting: { type: 'none' } } });
  assert.equal(findings(noneMount, 'SPEC-C03').length, 1, '明确不打孔也算没有安装方式');
  assert.deepEqual(findings(baseSpec({ mechanical: {}, interfaces: [{ id: 'h', type: 'header', purpose: '调试', user_facing: false }] }), 'SPEC-C03'), []);
});

test('SPEC-C04 触发：min > max、单位无法识别、量纲不符、target 不在范围内；不触发：正常指标', () => {
  const m = (metric) => baseSpec({ functions: [{ id: 'f', kind: 'oscillator', desc: 'x', metrics: [metric] }] });
  assert.match(findings(m({ key: 'period', min: 6, max: 3, unit: 's' }), 'SPEC-C04')[0].msg, /min（6）大于 max（3）/);
  const unit = findings(m({ key: 'period', min: 3, max: 6, unit: '秒' }), 'SPEC-C04')[0];
  assert.equal(unit.where, 'functions[0].metrics[0].unit');
  assert.match(unit.msg, /单位 "秒" 不能识别/);
  assert.match(findings(m({ key: 'period', min: 3, max: 6, unit: 'V' }), 'SPEC-C04')[0].msg, /是时间，单位 "V" 却是电压/);
  assert.match(findings(m({ key: 'period', min: 3, max: 6, target: 8, unit: 's' }), 'SPEC-C04')[0].msg, /target（8）不在 min～max 之间/);
  assert.deepEqual(findings(m({ key: 'charge_current', target: 300, unit: 'mA' }), 'SPEC-C04'), []);
  const custom = findings(m({ key: 'brightness', min: 1, unit: 'mcd' }), 'SPEC-C04');
  assert.equal(custom[0].level, 'info', '非标准指标名只提示，不算错');
});

test('SPEC-C05 触发：没有成本或成本 ≤ 0，并加入问题；不触发：有正的目标，或已按默认值记为不设', () => {
  const s = baseSpec();
  delete s.cost;
  const [f] = findings(s, 'SPEC-C05');
  assert.equal(f.level, 'warning');
  assert.equal(f.question.id, 'Q-COST');
  assert.match(findings(baseSpec({ cost: { target_cny: 0 } }), 'SPEC-C05')[0].msg, /0 元不合理/);
  assert.deepEqual(findings(baseSpec(), 'SPEC-C05'), []);
  const acked = baseSpec({ cost: { target_cny: null }, assumptions: [{ id: 'A-Q-COST', text: '不设', field: 'cost.target_cny', value: null, source: 'default' }] });
  assert.deepEqual(findings(acked, 'SPEC-C05'), []);
});

test('SPEC-C06 触发：既没有输入也没有电池；不触发：有任一电源', () => {
  const s = baseSpec();
  s.power.input = null;
  assert.equal(findings(s, 'SPEC-C06')[0].level, 'error');
  assert.deepEqual(findings(baseSpec(), 'SPEC-C06'), []);
});

test('checkSpecObject：格式错误先报（中文路径），格式不对时不跑一致性规则', () => {
  const s = baseSpec();
  s.power.rails[0].v_max = '5.25V';
  s.mechanical.layer = 2;
  const r = checkSpecObject(s);
  assert.equal(r.schemaOk, false);
  const paths = r.issues.map((i) => `${i.code} ${i.where}`);
  assert.deepEqual(paths, ['SPEC-S01 power.rails[0].v_max', 'SPEC-S01 mechanical.layer']);
  assert.match(r.issues[1].fix, /是不是想写 "layers"/);
});

test('checkSpecObject：wish 改回原话；工具写入矛盾和问题；复查不再触发时标为已解决；模型自记的未解决矛盾报 SPEC-C00', () => {
  const s = baseSpec({ wish: '改过的愿望', constraints: [{ id: 'C1', kind: 'no-boost', text: '不许升压', locked: true }] });
  s.power.rails.push({ name: 'V12', v_min: 11.4, v_max: 12.6, source: 'VBUS', via: 'direct' });
  const r = checkSpecObject(s, { wishText: '原话' });
  assert.equal(s.wish, '原话');
  assert.equal(r.changed, true);
  assert.deepEqual(s.conflicts.map((c) => [c.id, c.resolved, c.source]), [['C01-V12', false, 'wish check']]);
  assert.equal(s.questions.find((q) => q.id === 'Q-C01-V12').about, 'C01-V12');
  // 再查一次：不重复添加
  checkSpecObject(s, { wishText: '原话' });
  assert.equal(s.questions.filter((q) => q.id === 'Q-C01-V12').length, 1);
  // 用户选 A（允许升压），模型按回答改 spec
  s.constraints = [];
  s.functions.push({ id: 'boost', kind: 'boost', desc: '升压' });
  s.power.rails[1].via = 'boost';
  const r2 = checkSpecObject(s, { wishText: '原话' });
  assert.equal(r2.issues.filter((i) => i.level === 'error').length, 0);
  assert.equal(s.conflicts[0].resolved, true);
  assert.match(s.conflicts[0].resolution, /不再触发/);
  s.conflicts.push({ id: 'M1', text: '模型自己发现的矛盾', resolved: false, source: 'model' });
  const r3 = checkSpecObject(s, { wishText: '原话' });
  assert.deepEqual(r3.issues.filter((i) => i.level === 'error').map((i) => i.code), ['SPEC-C00']);
});

test('checkSpecObject：编号重复报 SPEC-S02', () => {
  const s = baseSpec({ questions: [{ id: 'Q1', q: 'a', default: 1 }, { id: 'Q1', q: 'b', default: 2 }] });
  const r = checkSpecObject(s);
  assert.deepEqual(r.issues.map((i) => [i.code, i.where]), [['SPEC-S02', 'questions[1].id']]);
});
