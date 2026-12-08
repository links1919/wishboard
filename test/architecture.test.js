// 功能块库与架构检查：块的格式与加载、参数代入，以及 architecture 检查的各种不通过情况。
// 只用 test/fixtures/blocks/ 下的三个最小测试块（真正的功能块由任务 03b 编写）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadLibrary, validateBlock } from '../src/blocks/load.js';
import { resolveParams, substituteText, resolveNumber } from '../src/blocks/params.js';
import { checkArchitecture, checkArchitectureFile } from '../src/blocks/architecture.js';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState, saveState } from '../src/pipeline/state.js';
import { baseSpec, workWith, BLOCKS_FIXTURE } from './spec-helpers.js';

const lib = loadLibrary({ dirs: [BLOCKS_FIXTURE] });
const clone = (o) => JSON.parse(JSON.stringify(o));
const usb = { id: 'usb', block: 'test-usb5v-in', ports: { VBUS: 'VBUS', GND: 'GND' } };
const osc = { id: 'osc', block: 'test-555-astable', ports: { VCC: 'VBUS', OUT: 'TMR_OUT', GND: 'GND' } };
const led = { id: 'led', block: 'test-led-indicator', ports: { VIN: 'VBUS', GND: 'GND' } };
const doc = (...instances) => ({ version: 1, instances: clone(instances) });
const run = (d, spec = baseSpec(), library = lib) => checkArchitecture({ doc: d, spec, library });
const errors = (r) => r.issues.filter((i) => i.level === 'error');
const codes = (r) => errors(r).map((i) => i.code);

test('测试块库：三个块全部通过格式检查', () => {
  assert.deepEqual([...lib.blocks.keys()], ['test-555-astable', 'test-led-indicator', 'test-usb5v-in']);
  assert.deepEqual(lib.problems, []);
});

test('块格式检查：目录名、占位符、端口网络、指标函数、默认值越界都能查出', () => {
  const b = clone(lib.blocks.get('test-555-astable').block);
  assert.deepEqual(validateBlock(b, 'test-555-astable'), []);
  b.parts[1].value = '${rx}';
  b.ports.OUT.net = 'NOPE';
  b.metrics.period.fn = 'ne556.astable';
  b.params.ra.default = '10M';
  const errs = validateBlock(b, 'other-name');
  const want = [/与目录名 "other-name" 不一致/, /占位符 \$\{rx\} 没有对应的参数/, /网络 NOPE 在 parts 的引脚里没有出现/, /不存在的函数 ne556\.astable/, /默认值有问题：参数 ra/];
  for (const re of want) assert.ok(errs.some((e) => re.test(e)), `${re}\n${errs.join('\n')}`);
  assert.match(validateBlock({ id: 'x' })[0], /缺少必填字段/);
});

test('加载：格式有误的块被忽略并报告；同名块取先找到的目录；空目录得到空库', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-blocks-'));
  fs.mkdirSync(path.join(dir, 'broken'));
  fs.writeFileSync(path.join(dir, 'broken', 'block.json'), '{ "id": ');
  fs.mkdirSync(path.join(dir, 'test-usb5v-in'));
  const override = clone(lib.blocks.get('test-usb5v-in').block);
  override.title = '覆盖版';
  fs.writeFileSync(path.join(dir, 'test-usb5v-in', 'block.json'), JSON.stringify(override));
  const l = loadLibrary({ dirs: [dir, BLOCKS_FIXTURE] });
  assert.equal(l.blocks.get('test-usb5v-in').block.title, '覆盖版');
  assert.equal(l.problems[0].id, 'broken');
  assert.equal(loadLibrary({ dirs: [path.join(dir, 'none')] }).blocks.size, 0);
});

test('参数：数字按参数单位、字符串按前缀和单位解析；代入时保留用户写法', () => {
  const b = lib.blocks.get('test-555-astable').block;
  const { values, problems } = resolveParams(b, { rb: 100000, ct: '22u' });
  assert.deepEqual(problems, []);
  assert.equal(values.ra.si, 47000);
  assert.equal(values.rb.text, '100k');
  assert.equal(values.ct.si, 22e-6);
  const parts = substituteText(b.parts, values);
  assert.deepEqual(parts.slice(1, 4).map((p) => p.value), ['47k', '100k', '22u']);
  assert.deepEqual(resolveNumber('${port:VIN}', values, { portVoltage: () => 5 }), { ok: true, si: 5 });
  assert.equal(resolveNumber('${nope}', values).ok, false);
});

test('通过：5 V 输入 + 555 + LED，电压兼容、周期达标；LED 电流由端口电压算出', () => {
  const spec = baseSpec();
  spec.functions.push({ id: 'ind', kind: 'indicator', desc: 'LED', metrics: [{ key: 'led_current', min: 2, max: 4, unit: 'mA' }] });
  const r = run(doc(usb, osc, led), spec);
  assert.deepEqual(errors(r), []);
  assert.deepEqual(r.metrics.map((m) => [m.key, m.instance, m.ok]), [['period', 'osc', true], ['led_current', 'led', true]]);
  assert.ok(Math.abs(r.metrics[1].value - 0.003) < 1e-9, '(5 V − 2 V) / 1 kΩ = 3 mA');
  assert.deepEqual(r.nets.VBUS, ['usb.VBUS', 'osc.VCC', 'led.VIN']);
});

test('功能块不存在（ARCH-B01，提示最接近的块）', () => {
  const r = run(doc(usb, { ...osc, block: 'test-555-astabel' }));
  assert.deepEqual(codes(r), ['ARCH-B01']);
  assert.equal(errors(r)[0].fix, '是不是想写 "test-555-astable"？用 wish blocks list 查看全部');
});

test('参数越界、参数名写错、取值无法理解（ARCH-P02、ARCH-P01）', () => {
  const r = run(doc(usb, { ...osc, params: { rb: '2M', rx: 1 } }, { ...led, params: { color: 'pink', vf: 'abc' } }));
  assert.deepEqual(codes(r).sort(), ['ARCH-P01', 'ARCH-P02', 'ARCH-P02', 'ARCH-P02']);
  const rb = errors(r).find((i) => i.where.endsWith('params.rb'));
  assert.match(rb.msg, /超出允许范围 1 kΩ～1 MΩ/);
});

test('端口未接（ARCH-N01）、端口名写错（ARCH-N02）、电源端口标 NC 给提醒（ARCH-N03）', () => {
  const r = run(doc(usb, { ...osc, ports: { VCC: 'VBUS', GND: 'GND', OUTPUT: 'X' } }));
  assert.deepEqual(codes(r).sort(), ['ARCH-N01', 'ARCH-N02']);
  assert.match(errors(r).find((i) => i.code === 'ARCH-N01').msg, /OUT（信号输出）/);
  const nc = run(doc(usb, { ...osc, ports: { VCC: 'NC', OUT: 'NC', GND: 'GND' } }));
  assert.deepEqual(nc.issues.filter((i) => i.code === 'ARCH-N03').map((i) => i.where), ['instances[1]（osc）.ports.VCC']);
});

test('电压不兼容（ARCH-V01）：5 V 供电接到只允许 2.7～3.6 V 的端口', () => {
  const l = loadLibrary({ dirs: [BLOCKS_FIXTURE] });
  l.blocks.get('test-led-indicator').block.ports.VIN.v_max = 3.6;
  const r = run(doc(usb, led), baseSpec({ functions: [{ id: 'x', kind: 'indicator', desc: 'x' }] }), l);
  assert.deepEqual(codes(r), ['ARCH-V01']);
  assert.match(errors(r)[0].msg, /usb\.VBUS 供电 4\.75 V～5\.25 V，超出 led\.VIN 允许的 2\.7 V～3\.6 V/);
});

test('同一网络两个供电端口（ARCH-V02）；只有用电没有供电（ARCH-V03）；地接到电源网络（ARCH-V04）；电流超限（ARCH-V06）', () => {
  const two = run(doc(usb, { ...usb, id: 'usb2' }, osc));
  assert.deepEqual(codes(two), ['ARCH-V02']);
  assert.match(errors(two)[0].msg, /usb\.VBUS、usb2\.VBUS/);
  const none = run(doc({ ...osc, ports: { VCC: 'V5', OUT: 'NC', GND: 'GND' } }));
  assert.deepEqual(codes(none), ['ARCH-V03']);
  const short = run(doc(usb, { ...led, ports: { VIN: 'VBUS', GND: 'VBUS' } }));
  assert.deepEqual(codes(short), ['ARCH-V04']);
  const l = loadLibrary({ dirs: [BLOCKS_FIXTURE] });
  l.blocks.get('test-led-indicator').block.ports.VIN.current_mA = 495;
  const over = run(doc(usb, osc, led), baseSpec(), l);
  assert.deepEqual(codes(over), ['ARCH-V06']);
});

test('指标不达标（ARCH-M01）：列出差距，建议参数由 calc 算出；建议值代回去后达标', () => {
  const r = run(doc(usb, { ...osc, params: { rb: '100k' } }, led));
  assert.deepEqual(codes(r), ['ARCH-M01']);
  const e = errors(r)[0];
  assert.match(e.msg, /算出 1\.712 s，要求 3 s～6 s，差 -1\.288 s/);
  assert.match(e.fix, /来自 wish calc 555 --period 4\.5 --duty/);
  const params = JSON.parse(/params 改成 (\{.*?\})（/.exec(e.fix)[1]);
  const again = run(doc(usb, { ...osc, params }, led));
  assert.deepEqual(errors(again), []);
});

test('指标没有块能提供（ARCH-M02 提醒）；多个块都能提供（ARCH-M03）；用 metrics 绑定后通过；绑定不存在的指标（ARCH-M04）', () => {
  const spec = baseSpec();
  spec.functions[0].metrics.push({ key: 'charge_current', min: 0.2, max: 0.4, unit: 'A' });
  const m2 = run(doc(usb, osc), spec);
  assert.ok(m2.issues.some((i) => i.code === 'ARCH-M02' && i.level === 'warning'));
  const two = doc(usb, osc, { ...osc, id: 'osc2' });
  assert.deepEqual(codes(run(two)), ['ARCH-M03']);
  two.instances[1].metrics = { period: 'period' };
  assert.deepEqual(codes(run(two)), []);
  two.instances[1].metrics = { period: 'periodx' };
  assert.ok(codes(run(two)).includes('ARCH-M04'));
});

test('格式错误（ARCH-S01）和空库（ARCH-L01）', () => {
  const r = run({ version: 1, instances: [{ id: 'Osc', block: 'x', ports: {} }] });
  assert.deepEqual(r.issues.map((i) => [i.code, i.where]), [['ARCH-S01', 'blocks.json → instances[0].id']]);
  const empty = run(doc(usb), baseSpec(), { blocks: new Map(), problems: [], dirs: ['/nowhere'] });
  assert.deepEqual(codes(empty), ['ARCH-L01']);
});

test('文件级：缺少 blocks.json（ARCH-F01）；接到流水线后 architecture 通过，进入尚未实现的 compose', async () => {
  const work = await workWith(baseSpec());
  assert.deepEqual(checkArchitectureFile(work, { dirs: [BLOCKS_FIXTURE] }).issues.map((i) => i.code), ['ARCH-F01']);
  const s = loadState(work);
  s.steps.spec.status = 'passed';
  s.steps.confirm.status = 'passed';
  saveState(work, s);
  fs.writeFileSync(path.join(work, 'blocks.json'), JSON.stringify(doc(usb, osc)));
  const r = await runCheck(work, { extra: { blockDirs: [BLOCKS_FIXTURE] } });
  assert.equal(r.ok, true, JSON.stringify(r.result.issues));
  assert.equal(loadState(work).current, 'compose');
});
