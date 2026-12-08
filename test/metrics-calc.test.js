// 指标计算：单位解析、E 系列取值、各电路公式的已知值（基线 555 与 TP4056 取自 RUN.md），以及 wish calc 的退出码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './helpers.js';
import { parseValue, formatHuman, formatPart, formatIn, toSI } from '../src/metrics/units.js';
import { SERIES, nearestE, isInSeries, seriesBetween } from '../src/metrics/eseries.js';
import {
  SOURCES, ne555Astable, ne555Design, tp4056Charge, tp4056Design, ledCurrent, ledDesign,
  rcFilter, rcDesign, ldoThermal, batteryLife, batteryDesign, BATTERY_USABLE_DEFAULT
} from '../src/metrics/circuits.js';
import { FUNCS, evaluate, suggestFor } from '../src/metrics/registry.js';

const near = (a, b, rel = 1e-3) => assert.ok(Math.abs(a - b) <= Math.abs(b) * rel, `${a} ≉ ${b}`);
const run = (args) => spawnSync(process.execPath, [path.join('bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT });

test('单位：常见写法换算到 SI，没有浮点尾数', () => {
  const si = (s, d) => parseValue(s, d).si;
  assert.equal(si('47k', 'resistance'), 47000);
  assert.equal(si('4k7', 'resistance'), 4700);
  assert.equal(si('4R7', 'resistance'), 4.7);
  assert.equal(si('150R', 'resistance'), 150);
  assert.equal(si('10uF', 'capacitance'), 10e-6);
  assert.equal(si('100n', 'capacitance'), 100e-9);
  assert.equal(si('500mAh', 'charge'), 0.5);
  assert.equal(si('53%', 'ratio'), 0.53);
  assert.equal(si('300mA', 'current'), 0.3);
  assert.equal(si('1m', 'current'), 0.001, '单独的 m 按“毫”理解');
  assert.equal(si('2min', 'time'), 120);
  assert.equal(parseValue('5V', 'current').ok, false);
  assert.match(parseValue('5 furlongs').error, /无法识别的单位/);
  assert.equal(toSI(300, 'mA'), 0.3);
  assert.equal(formatHuman(47000, 'resistance'), '47 kΩ');
  assert.equal(formatHuman(0.2041, 'frequency'), '0.2041 Hz', '低于 1 Hz 不写 mHz');
  assert.equal(formatPart(3900, 'resistance'), '3.9k');
  assert.equal(formatPart(150, 'resistance'), '150R');
  assert.equal(formatPart(1e-5, 'capacitance'), '10uF');
  assert.equal(formatIn(0.30769, 'mA'), '307.7 mA');
});

test('E 系列：表值（IEC 60063）、最接近 / 向上 / 向下取值', () => {
  assert.equal(SERIES.E24.length, 24);
  assert.equal(SERIES.E96.length, 96);
  for (const v of [2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 8.2]) assert.ok(SERIES.E24.includes(v), `E24 应包含 ${v}`);
  assert.equal(nearestE(3430, 'E96').value, 3400);
  assert.equal(nearestE(3430, 'E96', 'up').value, 3480);
  assert.equal(nearestE(4000, 'E24').value, 3900);
  assert.equal(nearestE(4000, 'E24', 'up').value, 4300);
  assert.equal(nearestE(4000, 'E96').value, 4020);
  assert.equal(nearestE(0.95, 'E12').value, 1.0, '跨十倍程');
  assert.ok(isInSeries(47000, 'E24'));
  assert.ok(!isInSeries(50000, 'E24'));
  assert.equal(seriesBetween('E6', 1e-9, 100e-6).length, 31);
  assert.throws(() => nearestE(-1), /正数/);
});

test('555 无稳态：基线 47k / 330k / 10µF → 周期约 4.90 s、占空比 53.3 %（RUN.md）；反向推荐回到同一组值', () => {
  const r = ne555Astable({ ra: 47e3, rb: 330e3, c: 10e-6 });
  near(r.period, 4.8995);
  near(r.duty, 0.5332);
  near(r.frequency, 0.20410);
  const d = ne555Design({ period: 4.9, duty: 0.533 });
  assert.deepEqual([d.best.ra, d.best.rb, d.best.c], [47000, 330000, 10e-6]);
  const withC = ne555Design({ period: 4.5, duty: 0.595, c: 10e-6 });
  assert.deepEqual([withC.best.ra, withC.best.rb], [120000, 270000]);
  assert.throws(() => ne555Design({ period: 1, duty: 0.4 }), /50 %～100 %/);
  assert.match(SOURCES.ne555, /待核实/);
});

test('TP4056：3.9 kΩ → 约 0.308 A；反向 E24 / E96；超过 1 A 给出提示', () => {
  near(tp4056Charge({ rprog: 3900 }).charge_current, 0.30769);
  const d = tp4056Design({ current: 0.3 });
  assert.equal(d.nearest.rprog, 3900);
  assert.equal(d.not_above.rprog, 4300);
  assert.equal(tp4056Design({ current: 0.3, series: 'E96' }).nearest.rprog, 4020);
  assert.match(tp4056Design({ current: 1.2 }).notes[0], /超过 TP4056 的最大充电电流 1 A/);
  assert.match(SOURCES.tp4056, /待核实/);
});

test('LED、RC、LDO、电池：自构造的已知值', () => {
  const led = ledCurrent({ vs: 5, vf: 2, r: 1000 });
  near(led.led_current, 0.003); near(led.r_power, 0.009);
  assert.equal(ledCurrent({ vs: 1.8, vf: 2, r: 100 }).led_current, 0);
  const ld = ledDesign({ vs: 5, vf: 2.1, current: 0.003 });
  assert.equal(ld.r, 1000, '966.7 Ω 向上取 E24 的 1 kΩ，电流不超过目标');
  const rc = rcFilter({ r: 10e3, c: 100e-9 });
  near(rc.time_constant, 1e-3); near(rc.cutoff_freq, 159.155);
  assert.equal(rcDesign({ fc: 1000, r: 10e3 }).c, 15e-9);
  assert.equal(rcDesign({ tau: 1e-3, c: 100e-9 }).r, 10e3);
  const ldo = ldoThermal({ vin: 5, vout: 3.3, i: 0.2, theta: 180 });
  near(ldo.ldo_dissipation, 0.34); near(ldo.temp_rise, 61.2); near(ldo.tj, 86.2);
  assert.throws(() => ldoThermal({ vin: 3, vout: 3.3, i: 0.1 }), /不能升压/);
  assert.equal(BATTERY_USABLE_DEFAULT, 0.8);
  near(batteryLife({ capacity: 0.5, current: 0.02 }).battery_life / 3600, 20);
  near(batteryDesign({ hours: 24, current: 0.02 }).capacity, 0.6);
  assert.match(SOURCES.battery, /WishBoard 的默认值/);
});

test('指标函数登记表：每个函数有出处、参数量纲和输出；evaluate 解析字符串参数；suggestFor 给出可代回的参数', () => {
  for (const [name, f] of Object.entries(FUNCS)) {
    assert.ok(f.source && f.title && f.forward, name);
    assert.ok(Object.keys(f.outputs).length > 0, name);
  }
  const r = evaluate('ne555.astable', { ra: '47k', rb: '330k', c: '10uF' });
  near(r.outputs.period, 4.8995);
  assert.match(evaluate('ne555.astable', { ra: '47k', rb: '330k' }).error, /缺少参数 c/);
  assert.match(evaluate('nope', {}).error, /没有名为 nope/);
  const s = suggestFor('tp4056.charge', 'charge_current', 0.3, { rprog: 2000 });
  assert.equal(s.args.rprog, 3900);
  assert.equal(s.calc, 'calc rprog --current 0.3');
});

test('wish calc：正向、反向、--json 退出码 0；超出器件限制为 1；参数错误为 2；trace-width 与原命令一致', () => {
  const f = run(['calc', '555', '--ra', '47k', '--rb', '330k', '--c', '10uF']);
  assert.equal(f.status, 0, f.stderr);
  assert.match(f.stdout, /周期 4\.9 s，频率 0\.2041 Hz，占空比 53\.3 %/);
  assert.match(f.stdout, /出处：TI《LM555 Timer》/);
  const rev = run(['calc', '555', '--period', '4.9', '--duty', '53.3%']);
  assert.match(rev.stdout, /推荐：RA = 47k，RB = 330k，C = 10uF/);
  const j = JSON.parse(run(['calc', 'rprog', '--r', '3.9k', '--json']).stdout);
  near(j.outputs.charge_current, 0.30769);
  assert.equal(JSON.parse(run(['calc', 'rprog', '--current', '300mA', '--series', 'E96', '--json']).stdout).nearest.rprog, 4020);
  for (const args of [['led', '--vs', '5', '--vf', '2', '--r', '1k'], ['rc', '--fc', '1kHz', '--r', '10k'], ['ldo', '--vin', '5', '--vout', '3.3', '--i', '200mA'],
    ['battery', '--capacity', '500mAh', '--current', '20mA'], ['battery', '--hours', '24', '--current', '20mA'], ['series', '--value', '3.43k', '--series', 'E96']]) {
    const r = run(['calc', ...args]);
    assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
  }
  const ser = run(['calc', 'series', '--value', '3.43k', '--series', 'E96']);
  assert.match(ser.stdout, /最接近 3\.4k（-0\.87 %），向上 3\.48k/);
  assert.equal(JSON.parse(run(['calc', 'series', '--value', '2.2uF', '--json']).stdout).nearest.value, 2.2e-6);
  const over = run(['calc', 'rprog', '--r', '1k']);
  assert.equal(over.status, 1);
  assert.match(over.stdout, /^! 1\.2 A 超过 TP4056 的最大充电电流 1 A/m);
  assert.match(over.stdout, /出处：[^\n]*\n! /, '先输出完整结果和出处，最后写超限说明');
  const oj = JSON.parse(run(['calc', 'rprog', '--r', '1k', '--json']).stdout);
  assert.equal(oj.ok, false);
  assert.deepEqual(Object.keys(oj.violations[0]).sort(), ['actual', 'limit', 'message', 'source']);
  assert.match(oj.violations[0].limit, /TP4056 最大充电电流 1 A/);
  assert.match(oj.violations[0].source, /TP4056 数据手册/);
  assert.equal(JSON.parse(run(['calc', 'rprog', '--r', '3.9k', '--json']).stdout).ok, true);
  const hot = JSON.parse(run(['calc', 'ldo', '--vin', '5', '--vout', '3.3', '--i', '0.5', '--theta', '250', '--json']).stdout);
  assert.equal(hot.ok, false);
  assert.match(hot.violations[0].limit, /结温上限 125 °C/);
  assert.match(hot.violations[0].source, /WishBoard 默认值/);
  const hot2 = JSON.parse(run(['calc', 'ldo', '--vin', '5', '--vout', '3.3', '--i', '0.5', '--theta', '250', '--tj-max', '150', '--json']).stdout);
  assert.match(hot2.violations[0].source, /命令行 --tj-max/);
  assert.equal(run(['calc', 'ldo', '--vin', '5', '--vout', '3.3', '--i', '0.5', '--theta', '250']).status, 1, '结温超过 125 °C');
  assert.equal(run(['calc', 'led', '--vs', '1.8', '--vf', '2', '--r', '100']).status, 1, 'LED 不亮');
  for (const bad of [['calc'], ['calc', 'foo'], ['calc', '555', '--ra', '47k'], ['calc', '555', '--period', '4', '--duty', '40%'], ['calc', 'rprog', '--r', '3.9k', '--current', '1'],
    ['calc', 'rprog', '--r', 'abc'], ['calc', 'series', '--value', '3k', '--series', 'E7']]) {
    assert.equal(run(bad).status, 2, bad.join(' '));
  }
  const a = run(['calc', 'trace-width', '--current', '0.31']);
  const b = run(['trace-width', '--current', '0.31']);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
});
