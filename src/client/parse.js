// 客户端输出的解析（任务 04）：客户端 PCB DRC、原理图 DRC、铺铜结果 → 统一的 JSON。
// 不需要客户端：输入是 eda.js 的 { ok, value, error } 信封里的 value（测试用 test/fixtures/client/ 里录制的输出）。
//
// 统一的 DRC 格式：
//   { source: 'client-pcb' | 'client-sch', ok, complete, ruleSet, count, counts: { error, warning, fatal },
//     violations: [{ rule, type, level, net, refs, at, layers, objects }], groups, summary }
//   ok：没有错误级违规、并且检查完整（PCB DRC：0 条违规且 state = passed；原理图 DRC：没有 fatal、error）。

const r1 = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v);

/** 客户端 PCB DRC（src/client/scripts/pcb-drc.js 的返回值）。 */
export function parsePcbDrc(raw) {
  const v = raw || {};
  const d = v.detailed || null;
  const objects = v.objects || {};
  if (!d) {
    const why = v.detailedErr || '没有 checkDetailed 结果';
    return {
      source: 'client-pcb', ok: false, complete: false, ruleSet: v.ruleName || null, count: null, counts: { error: null, warning: null, fatal: null },
      violations: [], groups: {}, error: why, summary: `客户端 PCB DRC 没有完整结果：${why}`
    };
  }
  const violations = (d.violations || []).map((x) => {
    const objs = ['obj1', 'obj2', 'obj3'].filter((k) => x[k]).map((k) => ({ id: String(x[k]), type: x[`${k}Type`] || null, ...(objects[x[k]] || {}) }));
    const nets = [...new Set(objs.map((o) => o.net).filter(Boolean))];
    const refs = [...new Set(objs.map((o) => (o.ref ? (o.num ? `${o.ref}.${o.num}` : o.ref) : null)).filter(Boolean))];
    return {
      rule: x.errorType || x.ruleName || '?',
      type: x.ruleName || null,
      level: 'error',
      net: nets.length === 1 ? nets[0] : nets.length ? nets.join('/') : null,
      refs,
      at: x.position ? [r1(x.position.x), r1(x.position.y)] : null,
      layers: Array.isArray(x.layerIds) ? x.layerIds : [],
      objects: objs,
      text: x.explanation || null
    };
  });
  const count = typeof d.totalCount === 'number' ? d.totalCount : violations.length;
  const complete = d.state !== 'incomplete' && !/INCOMPLETE/i.test(String(v.detailedErr || ''));
  const groups = Object.fromEntries((d.groups || []).map((g) => [g.name, g.count]));
  const ok = complete && count === 0 && d.state === 'passed';
  const byRule = {};
  for (const x of violations) byRule[x.rule] = (byRule[x.rule] || 0) + 1;
  const summary = ok
    ? `客户端 PCB DRC 0 违规（规则集 ${v.ruleName || '?'}）`
    : `客户端 PCB DRC ${count} 条违规（${Object.entries(byRule).map(([k, n]) => `${k} ${n}`).join('，') || d.state}；规则集 ${v.ruleName || '?'}）`;
  return { source: 'client-pcb', ok, complete, state: d.state, ruleSet: v.ruleName || null, count, counts: { error: count, warning: 0, fatal: 0 }, violations, groups, byRule, summary };
}

const SCH_LEVEL = { fatalError: 'fatal', fatal: 'fatal', error: 'error', warn: 'warning', warning: 'warning', info: 'info' };
const refOfName = (s) => (s ? String(s).replace(/\(\$[^)]*\)$/, '').trim() : null);

/** 客户端原理图 DRC（`eda.js sch-drc` 的返回值）。 */
export function parseSchDrc(raw) {
  const v = raw || {};
  const c = v.counts || {};
  const violations = (v.violations || []).map((x) => ({
    rule: x.rule || '?',
    type: x.type || null,
    level: SCH_LEVEL[x.type] || 'error',
    net: x.net || null,
    refs: [...new Set((x.primitives || []).map((p) => p.designator || refOfName(p.name)).filter(Boolean))],
    at: null,
    layers: [],
    objects: (x.primitives || []).map((p) => ({ id: p.id || null, name: p.name || null, sheet: p.sheet || null }))
  }));
  const counts = { fatal: c.fatalError || 0, error: c.error || 0, warning: c.warn || 0 };
  const ok = v.passed !== false && counts.fatal === 0 && counts.error === 0;
  const count = typeof v.total === 'number' ? v.total : violations.length;
  const byRule = {};
  for (const x of violations) byRule[x.rule] = (byRule[x.rule] || 0) + 1;
  return {
    source: 'client-sch', ok, complete: true, ruleSet: null, count, counts, violations, groups: {}, byRule,
    summary: `客户端原理图 DRC：致命 ${counts.fatal}、错误 ${counts.error}、警告 ${counts.warning}${count ? `（${Object.entries(byRule).map(([k, n]) => `${k} ${n}`).join('，')}）` : ''}`
  };
}

const sameBox = (a, b, tol = 1) => a.every((x, i) => Math.abs(x - b[i]) <= tol);

/**
 * 铺铜结果（src/client/scripts/pour.js 的返回值）→ 每层的铺铜块数和孤岛数。
 * 孤岛 = 保留孤岛时的填充块里，删除孤岛后不见了的那些（客户端自己的判定）。
 * 连通：铺铜后某网络没有剩余飞线，才算它的焊盘全部连通。
 */
export function parsePour(raw, { nets = null } = {}) {
  const v = raw || {};
  const before = v.before || [];
  const after = v.after || before;
  const layers = after.map((a) => {
    const b = before.find((x) => x.pourId === a.pourId) || before.find((x) => x.layer === a.layer) || { regions: [] };
    const created = (v.created || []).find((c) => c.id === a.pourId) || {};
    const removed = b.regions.filter((r) => !a.regions.some((q) => sameBox(q.bbox, r.bbox)));
    return {
      net: created.net || a.net || null,
      layer: a.layer,
      regions: a.regions.length,
      regionsWithIslands: b.regions.length,
      islands: Math.max(0, b.regions.length - a.regions.length),
      islandsRemaining: v.removeIslands === false ? null : 0,
      islandAt: removed.map((r) => ({ bbox: r.bbox, area: r.area }))
    };
  });
  const rat = v.ratlines || {};
  const byNet = rat.byNet || {};
  const pourNets = nets || [...new Set(layers.map((l) => l.net).filter(Boolean))];
  const connected = Object.fromEntries(pourNets.map((n) => [n, rat.error ? null : !byNet[n]]));
  const errors = [...(v.errors || [])];
  if (rat.error) errors.push(`读飞线失败：${rat.error}`);
  const emptyLayers = layers.filter((l) => l.regions === 0);
  const ok = !errors.length && layers.length > 0 && !emptyLayers.length && Object.values(connected).every((x) => x === true);
  const parts = layers.map((l) => `${l.net} 第 ${l.layer} 层 ${l.regions} 块（删除孤岛 ${l.islands} 块）`);
  const conn = Object.entries(connected).map(([n, c]) => `${n} ${c === true ? '全部连通' : c === false ? `未全部连通（剩 ${byNet[n]} 条飞线）` : '连通情况未知'}`);
  return {
    ok, layers, ratlines: { total: rat.total ?? null, byNet }, connected, errors, fillUnit: v.fillUnit || null,
    board: v.board || null, border: (v.created || [])[0] ? v.created[0].border : null,
    summary: `${parts.join('；') || '没有铺铜'}；${conn.join('；')}${emptyLayers.length ? `；铺不出铜的层：${emptyLayers.map((l) => l.layer).join('、')}` : ''}`
  };
}

/** eda.js 的信封 → value；失败时抛出带日志编号的错误说明。 */
export function envelopeValue(env, what) {
  if (env && env.ok) return env.value;
  const e = env && env.error;
  const msg = e && typeof e === 'object' ? e.message || e.code || JSON.stringify(e) : e || '未知错误';
  return { __failed: true, what, message: String(msg), log: env && env.log };
}
