// 自写 JSON Schema 校验器：类型、必填、枚举、范围、additionalProperties、anyOf、$ref，以及中文错误路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, formatSchemaError, closest } from '../src/schema/validator.js';

const S = {
  type: 'object',
  required: ['version', 'power'],
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    name: { type: 'string', minLength: 1, pattern: '^[a-z][a-z0-9-]*$' },
    count: { type: 'integer', minimum: 1, maximum: 9 },
    ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
    flag: { type: 'boolean' },
    kind: { enum: ['boost', 'buck', 'ldo'] },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3, uniqueItems: true },
    power: {
      type: 'object',
      required: ['rails'],
      additionalProperties: false,
      properties: {
        input: { anyOf: [{ type: 'null' }, { $ref: '#/$defs/input' }] },
        rails: { type: 'array', items: { $ref: '#/$defs/rail' } }
      }
    },
    map: { type: 'object', additionalProperties: { type: 'number' } }
  },
  $defs: {
    input: { type: 'object', required: ['v_min'], additionalProperties: false, properties: { v_min: { type: 'number' }, v_max: { type: 'number' } } },
    rail: { type: 'object', required: ['name', 'v_max'], properties: { name: { type: 'string' }, v_max: { type: 'number', description: '最高电压，V' } } }
  }
};

const ok = { version: 1, power: { rails: [] } };
const errs = (data) => validate(S, data);
const one = (data) => {
  const e = errs(data);
  assert.equal(e.length, 1, JSON.stringify(e, null, 1));
  return e[0];
};

test('合法数据没有错误', () => {
  assert.deepEqual(errs(ok), []);
  assert.deepEqual(errs({ ...ok, name: 'a-1', count: 3, ratio: 0.5, flag: false, kind: 'ldo', tags: ['x'], map: { a: 1 }, power: { input: null, rails: [{ name: 'V', v_max: 5 }] } }), []);
});

test('类型：中文类型名、数组下标路径、带单位的字符串给出修改建议', () => {
  const e = one({ version: 1, power: { rails: [{ name: 'VBUS', v_max: '5V' }] } });
  assert.equal(e.path, 'power.rails[0].v_max');
  assert.equal(e.keyword, 'type');
  assert.match(e.msg, /应为数字，实际是字符串 "5V"/);
  assert.match(e.fix, /改成数字 5/);
  assert.equal(one({ ...ok, count: 1.5 }).msg, '应为整数，实际是数字 1.5');
  assert.match(one({ ...ok, flag: 'true' }).fix, /不带引号的 true/);
  assert.match(one({ ...ok, tags: 'x' }).msg, /应为数组/);
});

test('必填：路径指向父对象，修改建议引用字段说明', () => {
  const e = one({ version: 1, power: { rails: [{ name: 'V' }] } });
  assert.equal(e.path, 'power.rails[0]');
  assert.equal(e.msg, '缺少必填字段 "v_max"');
  assert.match(e.fix, /最高电压，V/);
  const root = errs({ version: 1 });
  assert.equal(root[0].path, '');
  assert.match(formatSchemaError(root[0]), /^（根）：缺少必填字段 "power"/);
});

test('枚举和 const：列出可选值，拼写接近时提示“是不是想写”', () => {
  const e = one({ ...ok, kind: 'bost' });
  assert.match(e.msg, /不在可选范围内：boost \/ buck \/ ldo/);
  assert.equal(e.fix, '是不是想写 "boost"？');
  assert.match(one({ ...ok, version: 2 }).msg, /必须是 1/);
});

test('范围：minimum、maximum、exclusive*、长度、pattern、数组项数和重复', () => {
  assert.match(one({ ...ok, count: 0 }).msg, /应 ≥ 1，实际是 0/);
  assert.match(one({ ...ok, count: 10 }).msg, /应 ≤ 9/);
  assert.match(one({ ...ok, ratio: 0 }).msg, /应 > 0/);
  assert.match(one({ ...ok, ratio: 1 }).msg, /应 < 1/);
  assert.equal(errs({ ...ok, name: '' }).map((x) => x.keyword).join(','), 'minLength,pattern');
  assert.match(one({ ...ok, name: 'Abc' }).msg, /不符合/);
  assert.match(one({ ...ok, tags: [] }).msg, /至少需要 1 项/);
  assert.match(one({ ...ok, tags: ['a', 'b', 'c', 'd'] }).msg, /最多 3 项/);
  const dup = one({ ...ok, tags: ['a', 'a'] });
  assert.equal(dup.path, 'tags[1]');
});

test('additionalProperties：false 时报未知字段并猜测原意；为子模式时逐个校验', () => {
  const e = one({ ...ok, nmae: 'x' });
  assert.equal(e.path, 'nmae');
  assert.equal(e.msg, '未知字段 "nmae"');
  assert.equal(e.fix, '是不是想写 "name"？');
  const far = one({ ...ok, zzzzzz: 1 });
  assert.match(far.fix, /允许的字段：version、name/);
  const m = one({ ...ok, map: { a: 1, b: 'x' } });
  assert.equal(m.path, 'map.b');
  const q = one({ ...ok, map: { 'has space': 'x' } });
  assert.equal(q.path, 'map["has space"]');
});

test('anyOf + $ref：只有一种写法的类型对得上时，直接报那种写法里的错误', () => {
  const e = one({ version: 1, power: { input: { v_min: '4.75' }, rails: [] } });
  assert.equal(e.path, 'power.input.v_min');
  const e2 = one({ version: 1, power: { input: { v_min: 1, vmax: 2 }, rails: [] } });
  assert.equal(e2.fix, '是不是想写 "v_max"？');
  const e3 = one({ version: 1, power: { input: 5, rails: [] } });
  assert.equal(e3.keyword, 'anyOf');
});

test('oneOf：同时符合多种写法也算错', () => {
  const s = { oneOf: [{ type: 'number' }, { type: 'integer' }] };
  assert.equal(validate(s, 1.5).length, 0);
  assert.match(validate(s, 2)[0].msg, /同时符合 2 种写法/);
});

test('不认识的关键字直接抛错，不悄悄放过', () => {
  assert.throws(() => validate({ type: 'object', propertyNames: { pattern: 'x' } }, {}), /不支持关键字 propertyNames/);
  assert.throws(() => validate({ $ref: 'other.json#/x' }, {}), /只支持本文件内的 \$ref/);
});

test('closest：编辑距离太大时不乱猜', () => {
  assert.equal(closest('capacity_mah', ['capacity_mAh', 'cells']), 'capacity_mAh');
  assert.equal(closest('xyz', ['chemistry', 'cells']), null);
});
