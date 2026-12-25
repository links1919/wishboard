// 原理图检查和改前改后对比。输入是 readSheet 的结果。errors 只放确定的错，其余都是提醒。
import { parseEpru, liveRecords } from '../import/epru.js';
import { onLine, samePoint } from './sheet.js';
import { layout } from './render.js';

const natural = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const xy = (p) => `(${p[0]}, ${p[1]})`;
const GROUND = /GND|VSS/i;
const SUPPLY_PIN = /^(VCC|VDD|AVCC|AVDD|DVDD|VDDIO|VDDA|VIN|VBAT|3V3|5V)\d*$/i;
const list = (items, n = 8) => (items.length > n ? `${items.slice(0, n).join('、')} 等 ${items.length} 处` : items.join('、'));
const ends = (l) => [[l[0], l[1]], [l[2], l[3]]];
const overlap = (a, b, by) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > by && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > by;
const center = (b) => [Math.round((b[0] + b[2]) / 2), Math.round((b[1] + b[3]) / 2)];
const inBox = (p, b, m = 0.5) => p[0] >= b[0] - m && p[0] <= b[2] + m && p[1] >= b[1] - m && p[1] <= b[3] + m;
/** 横平竖直的线段是否穿过框的内部。 */
const crosses = (l, [x1, y1, x2, y2], s = 1) => overlap([Math.min(l[0], l[2]) - 0.5, Math.min(l[1], l[3]) - 0.5, Math.max(l[0], l[2]) + 0.5, Math.max(l[1], l[3]) + 0.5], [x1 + s, y1 + s, x2 - s, y2 - s], 0);

/** 电源符号上写的原名（sheet.powers[].net 是合并以后的网络名，看不出短接）。 */
function powerNames(sheet, docs) {
  const own = new Map();
  if (docs) {
    for (const page of docs.filter((d) => d.docType === 'SCH_PAGE')) {
      for (const a of liveRecords(page, 'ATTR')) {
        if ((a.body.key === 'Global Net Name' || a.body.key === 'Name') && a.body.value && (a.body.key === 'Global Net Name' || !own.has(a.body.parentId))) own.set(a.body.parentId, String(a.body.value));
      }
    }
  }
  return new Map(sheet.powers.map((p) => [p.id, own.get(p.id) || p.source || p.net]));
}

export function checkSheet(sheet) {
  const errors = []; const advice = [];
  const err = (text, refs = [], at = null) => errors.push({ text, refs, at });
  const tip = (text, refs = [], at = null) => advice.push({ text, refs, at });
  const docs = sheet.stream ? parseEpru(sheet.stream).docs : null;
  const parts = sheet.parts; const wires = sheet.wires;
  const segs = wires.flatMap((w) => w.lines.map((line) => ({ line, w })));
  const pins = parts.flatMap((p) => p.pins.map((pin) => ({ ...pin, ref: p.ref })));

  // 位号缺、重
  const byRef = new Map();
  for (const p of parts) {
    if (/\?$/.test(p.ref)) err(`器件 ${p.ref} ${xy(p.at)} 还没有位号`, [p.ref], p.at);
    else byRef.set(p.ref, [...(byRef.get(p.ref) || []), p]);
  }
  for (const [ref, same] of byRef) {
    const nums = same.flatMap((p) => p.pins.map((n) => n.num));
    // 多部件器件共用位号、引脚号不重复，不算错
    if (same.length > 1 && (new Set(nums).size < nums.length || !nums.length)) err(`位号 ${ref} 重复：${same.map((p) => xy(p.at)).join('、')}`, [ref], same[1].at);
  }
  for (const s of sheet.shorts || []) {
    const symbol = docs?.find((d) => d.docType === 'SYMBOL' && d.uuid === s.symbol);
    if (symbol?.records.get('META\u0001META')?.body?.docType === 2) err(`${s.name || '器件'} ${xy(s.at)} 没有位号`, [], s.at);
  }

  // 电源短接：一个网络上出现两个不同的电源名
  const names = powerNames(sheet, docs);
  const rails = new Set(names.values());
  const groups = new Map();
  const note = (net, name, at) => {
    if (!net || !name) return;
    if (!groups.has(net)) groups.set(net, new Map());
    if (!groups.get(net).has(name)) groups.get(net).set(name, at);
  };
  for (const p of sheet.powers) note(p.net, names.get(p.id), p.at);
  for (const w of wires) for (const l of w.labels) if (rails.has(l.net)) note(w.net, l.net, l.at || w.lines[0]?.slice(0, 2));
  for (const found of groups.values()) {
    if (found.size < 2) continue;
    err(`电源短接：${[...found].map(([n, at]) => `${n} ${xy(at)}`).join(' 和 ')} 连在了一起`, [...found.keys()], [...found.values()][1]);
  }

  // 悬空线头
  const solid = [...pins.map((p) => p.at), ...sheet.powers.map((p) => p.at)];
  for (const w of wires) {
    if (w.labels.length) continue;
    const loose = [];
    w.lines.forEach((l, i) => {
      for (const p of ends(l)) {
        if (solid.some((q) => samePoint(p, q)) || (sheet.shorts || []).some((s) => inBox(p, s.box))) continue;
        if (segs.some((s) => !(s.w === w && s.line === w.lines[i]) && onLine(p, s.line))) continue;
        loose.push(p);
      }
    });
    if (loose.length) err(`导线 ${w.net || w.id} 的线头 ${loose.map(xy).join('、')} 悬空，接到引脚、加标签或删掉`, w.net ? [w.net] : [], loose[0]);
  }

  // 悬空引脚
  const floating = new Map();
  for (const p of pins) {
    if (p.net || p.nc) continue;
    if (segs.some((s) => onLine(p.at, s.line)) || solid.filter((q) => samePoint(q, p.at)).length > 1) continue;
    floating.set(p.ref, [...(floating.get(p.ref) || []), p]);
  }
  for (const [ref, loose] of floating) tip(`${ref} 有 ${loose.length} 个引脚悬空且没打不连接标记：${list(loose.map((p) => `${p.num}${p.name && p.name !== p.num ? `(${p.name})` : ''}`))}`, [ref], loose[0].at);

  // 只有一个引脚的网络
  const powered = new Set(sheet.powers.map((p) => p.net));
  const lonely = Object.entries(sheet.nets).filter(([net, m]) => m.length === 1 && !powered.has(net));
  if (lonely.length) {
    const at = pins.find((p) => `${p.ref}.${p.num}` === lonely[0][1][0])?.at ?? null;
    tip(`只接了一个引脚的网络：${list(lonely.map(([net, m]) => `${net}(${m[0]}${(() => { const q = pins.find((p) => `${p.ref}.${p.num}` === m[0]); return q ? ` ${xy(q.at)}` : ''; })()})`))}`, lonely.map(([net]) => net), at);
  }

  // 压住和穿过
  let drawn = null;
  if (docs) { try { drawn = layout(docs, sheet.pageId); } catch { drawn = null; } }
  const bodyOf = new Map((drawn?.parts || []).map((p) => [p.id, p.body]));
  const bodies = parts.map((p) => ({ ref: p.ref, box: bodyOf.get(p.id) || p.box }));
  const hits = []; const through = [];
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      if (overlap(bodies[i].box, bodies[j].box, 1)) hits.push({ a: bodies[i].ref, b: bodies[j].ref, at: center(bodies[j].box) });
    }
    const bad = segs.find((s) => crosses(s.line, bodies[i].box));
    if (bad) through.push({ ref: bodies[i].ref, net: bad.w.net || bad.w.id, at: center(bodies[i].box) });
  }
  if (drawn) {
    const texts = [
      ...drawn.parts.flatMap((p) => p.texts.filter((t) => !t.pin).map((t) => ({ ...t, of: p.ref, name: `${p.ref} 的文字“${t.value}”` }))),
      ...drawn.wires.flatMap((w) => w.labels.map((t) => ({ ...t, name: `标签 ${t.value}` }))),
      ...drawn.texts.map((t) => ({ ...t, name: `文字“${t.value}”` }))
    ].filter((t) => t.value);
    // 电源、地符号叠在别的符号或器件上，读图时分不清接的是哪个
    const marks = drawn.powers.map((p) => ({ ...p, name: `${p.net} 符号` }));
    marks.forEach((p, i) => {
      for (const q of marks.slice(i + 1)) if (overlap(p.box, q.box, 1)) hits.push({ a: p.name, b: q.name, at: center(q.box) });
      for (const b of bodies) if (overlap(p.box, b.box, 1)) hits.push({ a: p.name, b: b.ref, at: center(p.box) });
      for (const t of p.texts) texts.push({ ...t, name: `${p.net} 的名字`, of: p.id });
    });
    for (let i = 0; i < texts.length; i += 1) {
      const t = texts[i];
      for (const p of marks) if (p.id !== t.of && overlap(t.box, p.box, 2)) hits.push({ a: t.name, b: p.name, at: center(t.box) });
      for (let j = i + 1; j < texts.length; j += 1) if (overlap(t.box, texts[j].box, 2)) hits.push({ a: t.name, b: texts[j].name, at: center(t.box) });
      for (const b of bodies) if (b.ref !== t.of && overlap(t.box, b.box, 2)) hits.push({ a: t.name, b: b.ref, at: center(t.box) });
    }
  }
  if (hits.length) tip(`互相压住：${list(hits.map((h) => `${h.a}和${h.b} ${xy(h.at)}`), 6)}`, [...new Set(hits.flatMap((h) => [h.a, h.b]).filter((n) => byRef.has(n)))], hits[0].at);
  if (through.length) tip(`导线穿过器件：${list(through.map((t) => `${t.net} 穿过 ${t.ref} ${xy(t.at)}`), 6)}`, through.map((t) => t.ref), through[0].at);

  // 格点
  const off = (p) => p.some((v) => Math.abs(v / 5 - Math.round(v / 5)) > 0.002);
  const stray = [
    ...parts.filter((p) => off(p.at) || p.pins.some((n) => off(n.at))).map((p) => ({ name: p.ref, at: p.at })),
    ...wires.filter((w) => w.lines.some((l) => ends(l).some(off))).map((w) => ({ name: `导线 ${w.net || w.id}`, at: w.lines.flatMap(ends).find(off) }))
  ];
  if (stray.length) tip(`不在格点 5 上：${list(stray.map((s) => `${s.name} ${xy(s.at)}`), 6)}`, stray.map((s) => s.name), stray[0].at);

  // 去耦电容：芯片电源脚 200 以内要有一个跨在该网络和地之间的电容
  const caps = parts.filter((p) => /^C\d/.test(p.ref) && p.pins.length === 2);
  for (const chip of parts.filter((p) => /^(U|IC)\d/.test(p.ref))) {
    const bare = new Map();
    for (const pin of chip.pins) {
      if (!pin.net || !SUPPLY_PIN.test(pin.name) || GROUND.test(pin.net)) continue;
      const ok = caps.some((c) => c.pins.some((a, i) => a.net === pin.net && GROUND.test(c.pins[1 - i].net || '') && Math.hypot(a.at[0] - pin.at[0], a.at[1] - pin.at[1]) <= 200));
      if (!ok && !bare.has(pin.net)) bare.set(pin.net, pin);
    }
    for (const [net, pin] of bare) tip(`${chip.ref} 的电源脚 ${pin.num}(${pin.name}) ${xy(pin.at)} 附近没有接 ${net} 到地的去耦电容`, [chip.ref], pin.at);
  }
  return { errors, advice };
}

/** 改前改后：器件按位号对（改了位号的按 Unique ID 认回来），网络比引脚。 */
export function compareSheets(before, after) {
  const oldBy = new Map(before.parts.map((p) => [p.ref, p]));
  const newBy = new Map(after.parts.map((p) => [p.ref, p]));
  const renamed = new Map(); // 旧位号 → 新位号
  const byUid = new Map(after.parts.filter((p) => p.uid).map((p) => [p.uid, p.ref]));
  for (const p of before.parts) {
    const now = p.uid && byUid.get(p.uid);
    if (now && now !== p.ref && !oldBy.has(now)) renamed.set(p.ref, now);
  }
  const added = [...newBy.keys()].filter((r) => !oldBy.has(r) && ![...renamed.values()].includes(r)).sort(natural);
  const removed = [...oldBy.keys()].filter((r) => !newBy.has(r) && !renamed.has(r)).sort(natural);
  const changed = []; const notes = []; const moved = [];
  for (const [ref, a] of oldBy) {
    const name = renamed.get(ref) || ref; const b = newBy.get(name);
    if (!b) continue;
    const what = [];
    if (name !== ref) what.push(`位号 ${ref} → ${name}`);
    if (a.value !== b.value) what.push(`值 ${a.value || '（空）'} → ${b.value || '（空）'}`);
    if (a.device !== b.device || a.code !== b.code) what.push(`型号 ${a.code || a.name} → ${b.code || b.name}`);
    else if (a.footprint !== b.footprint) what.push('换了封装');
    const shifted = a.at[0] !== b.at[0] || a.at[1] !== b.at[1] || a.rot !== b.rot || a.mirror !== b.mirror;
    if (what.length) notes.push(`${name}：${what.join('，')}`);
    if (shifted) moved.push(`${name} → ${xy(b.at)}`);
    if (what.length || shifted) changed.push(name);
  }

  // 网络：同名先对上；剩下的（自动起名、改了名）按共同引脚最多的对
  const newPin = (p) => { const i = p.lastIndexOf('.'); const ref = p.slice(0, i); return (renamed.get(ref) || ref) + p.slice(i); };
  const olds = new Map(Object.entries(before.nets).map(([n, m]) => [n, m.map(newPin)]));
  const news = new Map(Object.entries(after.nets));
  const pairs = []; const usedOld = new Set();
  const rest = [];
  for (const [net, pins] of news) {
    if (olds.has(net) && !net.startsWith('N_')) { pairs.push([net, olds.get(net), pins]); usedOld.add(net); } else rest.push([net, pins]);
  }
  const renames = [];
  for (const [net, pins] of rest) {
    let best = null; let n = 0;
    for (const [name, m] of olds) {
      if (usedOld.has(name)) continue;
      const share = m.filter((p) => pins.includes(p)).length;
      if (share > n) { best = name; n = share; }
    }
    if (best) {
      usedOld.add(best); pairs.push([net, olds.get(best), pins]);
      if (best !== net && !(best.startsWith('N_') && net.startsWith('N_'))) renames.push(`${best} → ${net}`);
    } else pairs.push([net, [], pins]);
  }
  for (const [net, pins] of olds) if (!usedOld.has(net)) pairs.push([net, pins, []]);
  const nets = pairs.map(([net, a, b]) => ({ net, 加: b.filter((p) => !a.includes(p)).sort(natural), 减: a.filter((p) => !b.includes(p)).sort(natural) }))
    .filter((x) => x.加.length || x.减.length).sort((a, b) => natural(a.net, b.net));

  const lines = [];
  const describe = (p) => `${p.ref}${p.value || p.name ? `(${p.value || p.name})` : ''}`;
  if (added.length) lines.push(`加了：${added.map((r) => `${describe(newBy.get(r))} ${xy(newBy.get(r).at)}`).join('、')}`);
  if (removed.length) lines.push(`删了：${removed.map((r) => describe(oldBy.get(r))).join('、')}`);
  if (notes.length) lines.push(`改了：${notes.join('；')}`);
  if (moved.length) lines.push(`挪了：${list(moved, 12)}`);
  if (renames.length) lines.push(`网络改名：${renames.join('、')}`);
  for (const x of nets) lines.push(`网络 ${x.net}：${[x.加.length && `多了 ${list(x.加, 12)}`, x.减.length && `少了 ${list(x.减, 12)}`].filter(Boolean).join('，')}`);
  return { parts: { added, removed, changed: changed.sort(natural) }, nets, text: lines.join('\n') || '器件和连接都没有变化' };
}
