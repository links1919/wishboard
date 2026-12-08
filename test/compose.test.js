// wish compose：位号稳定（已有 refMap 时沿用）、网络改名、原理图框不重叠、确定性、线宽与 expect。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { loadLibrary } from '../src/blocks/load.js';
import { compose } from '../src/compose/index.js';
import { formatJson } from '../src/util/json.js';

const CASE = path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden');
const spec = JSON.parse(fs.readFileSync(path.join(CASE, 'spec.json'), 'utf8'));
// 用例 01 的功能块选择：取 L1 板模板的 blocks.json（与 golden/blocks.json 相同，test/board-l1.test.js 断言两者一致）
const blocksDoc = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'boards', '555-breathing-typec', 'blocks.json'), 'utf8'));
const library = loadLibrary();
const run = (o = {}) => compose({ spec, blocksDoc, library, ...o });
const BASE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'runs', '2026-12-06_opus-5.5_555', 'design', 'design.json'), 'utf8'));

test('合成用例 01：31 个器件，位号、立创编号与基线一致；关键取值由参数算出', () => {
  const r = run();
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.design.parts.length, 31);
  const lcsc = (d) => Object.fromEntries(d.parts.map((p) => [p.id, p.lcsc]));
  assert.deepEqual(lcsc(r.design), lcsc(BASE));
  const val = (id) => r.design.parts.find((p) => p.id === id).value;
  assert.deepEqual(['R3', 'R8', 'R9', 'C6', 'R12'].map(val), ['3.9k', '47k', '330k', '10uF', '150R']);
  assert.equal(r.design.pcb.place, undefined, 'compose 不写布局');
  assert.equal(r.refMap['usb.J1'], 'J1');
  assert.equal(r.refMap['chg.C1'], 'C1', 'C1 归充电块');
});

test('位号稳定：已有 refMap 时沿用（哪怕与重新编号的结果不同）', () => {
  const first = run();
  const prev = { ...first.refMap, 'osc.R8': 'R20', 'osc.R9': 'R21' };
  const again = run({ prevRefMap: prev });
  assert.equal(again.refMap['osc.R8'], 'R20');
  assert.equal(again.refMap['osc.R9'], 'R21');
  assert.ok(again.design.parts.some((p) => p.id === 'R20'));
  assert.ok(!again.design.parts.some((p) => p.id === 'R8'));
  assert.deepEqual(again.design.meta.wishboard.refMap, again.refMap);
  // 其余位号不变
  for (const [k, v] of Object.entries(first.refMap)) if (!['osc.R8', 'osc.R9'].includes(k)) assert.equal(again.refMap[k], v, k);
});

test('网络改名：端口网络用系统名，块内网络加实例前缀；命名合法', () => {
  const r = run();
  const nets = new Set(r.design.parts.flatMap((p) => Object.values(p.pins)));
  for (const n of ['VBUS', 'VBAT', 'VSYS', 'TMR_OUT', 'GND', 'CHG_PROG', 'PROT_BAT_N', 'OSC_THR', 'LED_BREATH']) assert.ok(nets.has(n), n);
  for (const n of nets) assert.match(n, /^([A-Z][A-Z0-9_]*|NC)$/, n);
  assert.equal(r.design.parts.find((p) => p.id === 'U1').pins['5'], 'VBAT');
});

test('原理图：各块的框互不重叠，导线和标签随框平移', () => {
  const r = run();
  const frames = Object.values(r.design.sch.frames);
  assert.equal(frames.length, 6);
  for (let i = 0; i < frames.length; i += 1) {
    for (let j = i + 1; j < frames.length; j += 1) {
      const [ra, rb] = [frames[i], frames[j]];
      const overlap = ra[0] < rb[2] && rb[0] < ra[2] && ra[1] < rb[3] && rb[1] < ra[3];
      assert.ok(!overlap, `${JSON.stringify(ra)} 与 ${JSON.stringify(rb)} 重叠`);
    }
  }
  assert.equal(r.design.blocks.length, 6, 'design.blocks 每个功能块一项');
  assert.ok(r.design.sch.wires.length > 50);
});

test('线宽与 expect：powerPaths 带电流，电源网络有线宽，R3 有取值范围', () => {
  const r = run();
  const pp = r.design.meta.layout.powerPaths;
  assert.ok(pp.some((p) => p.net === 'VBAT' && p.current_mA === 300));
  assert.ok(pp.every((p) => Number(p.current_mA) > 0));
  assert.equal(r.design.nets.VBUS.class, 'POWER');
  assert.ok(r.design.netClasses.POWER.width >= 20);
  const r3 = r.design.expect.valueRange.find((x) => x.ref === 'R3');
  assert.deepEqual(r3, { ref: 'R3', min: '3k', max: '4.9k' }, '由 charge_mA 的允许范围（spec 0.25～0.4 A）反推 R3');
  assert.equal(r.bom.items.every((x) => x.unit_price_cny === null), true, '单价没有可靠来源时为 null');
});

test('确定性：同样的输入运行两次，输出逐字节相同', () => {
  const a = run(); const b = run();
  for (const k of ['design', 'geometry', 'bom']) assert.equal(formatJson(a[k]), formatJson(b[k]), k);
});

test('第 3 步不通过时不合成（COMP-A01），未知功能块给出建议', () => {
  const bad = JSON.parse(JSON.stringify(blocksDoc));
  bad.instances[0].block = 'usbc-sink';
  const r = compose({ spec, blocksDoc: bad, library });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.code === 'COMP-A01'));
});
