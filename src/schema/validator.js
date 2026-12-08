// 自写的 JSON Schema 校验器，只实现 WishBoard 用到的子集（draft 2020-12 的关键字含义）：
//   type（含类型数组）、enum、const、required、properties、additionalProperties（布尔或子模式）、
//   items、minItems、maxItems、uniqueItems、minimum、maximum、exclusiveMinimum、exclusiveMaximum、
//   minLength、maxLength、pattern、anyOf、oneOf、$ref（只支持本文件内的 #/$defs/... 和 #/definitions/...）。
// 注释类关键字（title、description、default、examples、$schema、$id、$comment、x-*）忽略。
// 遇到不认识的关键字直接抛错：宁可报错，也不能悄悄放过没有检查的约束。
// 错误信息用中文，路径写成 power.rails[0].v_max 的形式，方便模型定位。

const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', '$schema', '$id', '$comment', '$defs', 'definitions', 'deprecated', 'readOnly']);
const KEYWORDS = new Set(['type', 'enum', 'const', 'required', 'properties', 'additionalProperties', 'items', 'minItems', 'maxItems',
  'uniqueItems', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'anyOf', 'oneOf', '$ref']);

const TYPE_CN = { string: '字符串', number: '数字', integer: '整数', boolean: '布尔值（true/false）', object: '对象', array: '数组', null: 'null' };

export function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

export function joinPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  if (/^[A-Za-z_$][\w$-]*$/.test(key)) return base ? `${base}.${key}` : key;
  return `${base}[${JSON.stringify(key)}]`;
}

function preview(v) {
  const s = JSON.stringify(v);
  if (s === undefined) return String(v);
  return s.length > 40 ? `${s.slice(0, 37)}...` : s;
}

/** 编辑距离（忽略大小写），用于“是不是想写 …”。 */
export function editDistance(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

/** 在候选里找最接近的一个；差得太远时返回 null。 */
export function closest(word, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = editDistance(String(word), String(c));
    if (d < bestD) { best = c; bestD = d; }
  }
  if (best === null) return null;
  return bestD <= Math.max(2, Math.floor(String(word).length / 3)) ? best : null;
}

function resolveRef(ref, root) {
  const m = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
  if (!m) throw new Error(`schema 校验器只支持本文件内的 $ref（#/$defs/名字），收到 ${ref}`);
  const target = root[m[1]] && root[m[1]][m[2]];
  if (!target) throw new Error(`schema 中找不到 $ref 指向的定义：${ref}`);
  return target;
}

function deref(schema, root) {
  let s = schema;
  for (let i = 0; i < 20 && s && s.$ref; i += 1) s = resolveRef(s.$ref, root);
  return s;
}

function err(path, keyword, msg, fix) {
  return fix ? { path, keyword, msg, fix } : { path, keyword, msg };
}

function typeFix(data, want) {
  if (typeof data === 'string' && want.some((t) => t === 'number' || t === 'integer')) {
    const m = /^\s*([+-]?\d+(?:\.\d+)?)/.exec(data);
    if (m) return `改成数字 ${m[1]}，不要带单位（单位由字段名或说明规定）`;
  }
  if (typeof data === 'string' && want.includes('boolean') && /^(true|false)$/i.test(data)) return `改成不带引号的 ${data.toLowerCase()}`;
  if (want.includes('array') && !Array.isArray(data)) return '用方括号写成数组，例如 [ ... ]';
  return null;
}

function check(schema, data, path, root, out) {
  if (schema === true || schema === undefined) return;
  if (schema === false) { out.push(err(path, 'false', '这里不允许出现任何值')); return; }
  for (const k of Object.keys(schema)) {
    if (!KEYWORDS.has(k) && !ANNOTATIONS.has(k) && !k.startsWith('x-')) throw new Error(`schema 校验器不支持关键字 ${k}（位置 ${path || '根'}）`);
  }
  if (schema.$ref) {
    check(resolveRef(schema.$ref, root), data, path, root, out);
  }

  if (schema.type !== undefined) {
    const want = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!want.some((t) => matchesType(data, t))) {
      out.push(err(path, 'type', `应为${want.map((t) => TYPE_CN[t] || t).join('或')}，实际是${TYPE_CN[typeOf(data)]} ${preview(data)}`, typeFix(data, want)));
      return; // 类型不对时，其余约束没有意义
    }
  }
  if (schema.const !== undefined && JSON.stringify(data) !== JSON.stringify(schema.const)) {
    out.push(err(path, 'const', `必须是 ${preview(schema.const)}，实际是 ${preview(data)}`));
  }
  if (schema.enum !== undefined && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(data))) {
    const near = typeof data === 'string' ? closest(data, schema.enum.filter((e) => typeof e === 'string')) : null;
    out.push(err(path, 'enum', `取值 ${preview(data)} 不在可选范围内：${schema.enum.map((e) => (e === null ? 'null' : e)).join(' / ')}`,
      near ? `是不是想写 "${near}"？` : '从可选值中选一个'));
  }

  const t = typeOf(data);
  if (t === 'number' || t === 'integer') {
    if (schema.minimum !== undefined && data < schema.minimum) out.push(err(path, 'minimum', `应 ≥ ${schema.minimum}，实际是 ${data}`));
    if (schema.maximum !== undefined && data > schema.maximum) out.push(err(path, 'maximum', `应 ≤ ${schema.maximum}，实际是 ${data}`));
    if (schema.exclusiveMinimum !== undefined && data <= schema.exclusiveMinimum) out.push(err(path, 'exclusiveMinimum', `应 > ${schema.exclusiveMinimum}，实际是 ${data}`));
    if (schema.exclusiveMaximum !== undefined && data >= schema.exclusiveMaximum) out.push(err(path, 'exclusiveMaximum', `应 < ${schema.exclusiveMaximum}，实际是 ${data}`));
  }
  if (t === 'string') {
    const len = [...data].length;
    if (schema.minLength !== undefined && len < schema.minLength) {
      out.push(err(path, 'minLength', schema.minLength === 1 ? '不能是空字符串' : `长度应 ≥ ${schema.minLength}，实际是 ${len}`));
    }
    if (schema.maxLength !== undefined && len > schema.maxLength) out.push(err(path, 'maxLength', `长度应 ≤ ${schema.maxLength}，实际是 ${len}`));
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(data)) {
      out.push(err(path, 'pattern', `格式不对：${preview(data)} 不符合 ${schema.pattern}`, schema.description ? `说明：${schema.description}` : null));
    }
  }
  if (t === 'array') {
    if (schema.minItems !== undefined && data.length < schema.minItems) out.push(err(path, 'minItems', `至少需要 ${schema.minItems} 项，实际 ${data.length} 项`));
    if (schema.maxItems !== undefined && data.length > schema.maxItems) out.push(err(path, 'maxItems', `最多 ${schema.maxItems} 项，实际 ${data.length} 项`));
    if (schema.uniqueItems) {
      const seen = new Map();
      data.forEach((v, i) => {
        const k = JSON.stringify(v);
        if (seen.has(k)) out.push(err(joinPath(path, i), 'uniqueItems', `与第 ${seen.get(k)} 项重复（从 0 数）`));
        else seen.set(k, i);
      });
    }
    if (schema.items !== undefined) data.forEach((v, i) => check(schema.items, v, joinPath(path, i), root, out));
  }
  if (t === 'object') {
    const props = schema.properties || {};
    for (const k of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(data, k)) {
        const sub = props[k] ? deref(props[k], root) : null;
        out.push(err(path, 'required', `缺少必填字段 "${k}"`, sub && sub.description ? `加上 "${k}"：${sub.description}` : `加上 "${k}"`));
      }
    }
    for (const [k, v] of Object.entries(data)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        check(props[k], v, joinPath(path, k), root, out);
      } else if (schema.additionalProperties === false) {
        const near = closest(k, Object.keys(props));
        out.push(err(joinPath(path, k), 'additionalProperties', `未知字段 "${k}"`,
          near ? `是不是想写 "${near}"？` : `删掉它；允许的字段：${Object.keys(props).join('、')}`));
      } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        check(schema.additionalProperties, v, joinPath(path, k), root, out);
      }
    }
  }

  for (const kw of ['anyOf', 'oneOf']) {
    if (!schema[kw]) continue;
    const results = schema[kw].map((s) => { const e = []; check(s, data, path, root, e); return e; });
    const okCount = results.filter((e) => e.length === 0).length;
    if (kw === 'oneOf' && okCount > 1) {
      out.push(err(path, 'oneOf', `同时符合 ${okCount} 种写法，只能符合一种`));
    } else if (okCount === 0) {
      // 只有一种写法的类型与数据相同时，直接报那一种写法的错误，信息更具体
      const typed = schema[kw].map((s, i) => ({ s: deref(s, root), i })).filter(({ s }) => {
        if (!s || s.type === undefined) return true;
        const want = Array.isArray(s.type) ? s.type : [s.type];
        return want.some((ty) => matchesType(data, ty));
      });
      if (typed.length === 1) {
        out.push(...results[typed[0].i]);
      } else {
        const ways = schema[kw].map((s) => deref(s, root)).map((s) => s.description || s.title || (s.type ? `${[].concat(s.type).map((x) => TYPE_CN[x] || x).join('或')}` : '另一种写法'));
        const first = results.map((e) => e[0]).filter(Boolean)[0];
        out.push(err(path, kw, `不符合任何一种允许的写法（${ways.join('；')}）`, first ? `最接近的问题：${first.path || '（根）'} ${first.msg}` : null));
      }
    }
  }
}

/**
 * 校验 data 是否符合 schema。返回错误数组（空数组表示通过）：
 * [{ path: 'power.rails[0].v_max', keyword: 'type', msg: '应为数字，实际是字符串 "5V"', fix?: '...' }]
 */
export function validate(schema, data) {
  const out = [];
  check(schema, data, '', schema, out);
  return out;
}

/** 把一条错误写成一行中文。 */
export function formatSchemaError(e) {
  return `${e.path || '（根）'}：${e.msg}${e.fix ? `。修改：${e.fix}` : ''}`;
}
