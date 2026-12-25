// 按改图文件改一页原理图，写出新的 .epro2。没动过的记录逐字节保留。
// 客户端的规矩（官方 SCH_SourcePrimitiveWire 说明）：只有线段的端点能接引脚、接别的线，从中间穿过不算连上。
// 所以新线碰到引脚或别的线时，在碰到的点把线段拆开，这样这里算的网络与客户端读到的一致。
import { createHash } from 'node:crypto';
import { liveRecords, parseEpru, splitHead } from '../import/epru.js';
import { readZipEntries } from '../import/zip.js';
import { writeZip } from '../client/zip.js';
import { openSheet, sheetOf, symbolPoints, turn, onLine, samePoint, tidy } from './sheet.js';
import { powerDocs } from './blank.js';
import { partOf } from './library.js';

const key = (type, id) => `${type}\u0001${id}`;
const list = v => v.join('、');
const spot = ([x, y]) => `(${x},${y})`;
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const isPoint = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const GROUND = /^([ADPS]?GND\w*|VSS\w*|VEE|EARTH|PE)$/i;
const SUPPLY = /^(\+.*|V(CC|DD|IN|BUS|BAT|SYS|REF)\w*([+_].*)?|[AD]V(CC|DD)\w*|\d+V\d*|\d+\.\d+V|VCC.*)$/i;
const FIELDS = { add: 'ref part like at rot mirror value', move: 'ref at rot mirror', remove: 'ref id at wires', set: 'ref value newRef part',
  wire: 'net points', label: 'net at', power: 'net at kind', connect: 'net pins', unwire: 'net wire at', nc: 'at off', text: 'text at size color', frame: 'title box size color' };
const plain = { groupId: '', locked: false };
const font = { color: null, fillColor: null, fontFamily: null, fontSize: null, strikeout: null, underline: null, italic: null, fontWeight: null };
const lineStyle = { strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null };

// ---------------------------------------------------------------- 文字和外框
const CHAR = 0.6, TEXT = 10; // 字号缺省时的估计，够用来避让
export const textWidth = (text, size = TEXT) => [...String(text)].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 1 : CHAR), 0) * (size || TEXT);
export function textBox(text, [x, y], rot = 0, align = null, size = TEXT) {
  const w = textWidth(text, size), h = (size || TEXT) * 0.8, [h1, v1] = String(align || 'LEFT_BOTTOM').split('_');
  const x0 = { LEFT: 0, CENTER: -w / 2, RIGHT: -w }[h1] ?? 0, y0 = { BOTTOM: -h, MIDDLE: -h / 2, TOP: 0 }[v1] ?? -h;
  const pts = [[x0, y0], [x0 + w, y0 + h]].map(p => turn(p, rot));
  return [Math.min(pts[0][0], pts[1][0]) + x, Math.min(pts[0][1], pts[1][1]) + y, Math.max(pts[0][0], pts[1][0]) + x, Math.max(pts[0][1], pts[1][1]) + y];
}
const overlap = (a, b, gap = 0) => a[0] < b[2] + gap && b[0] < a[2] + gap && a[1] < b[3] + gap && b[1] < a[3] + gap;
const lineBox = ([a, b, c, d]) => [Math.min(a, c) - 0.5, Math.min(b, d) - 0.5, Math.max(a, c) + 0.5, Math.max(b, d) + 0.5];

/**
 * @param {Buffer|string} source .epro2
 * @param {object[]} edits 改图文件的内容
 * @param {{page?: string, part?: (code: string) => object}} [opts] part 默认从本机器件库取
 * @returns {{bytes?: Buffer, sheet: object, did: string[], errors: string[]}}
 */
export function applyEdits(source, edits, { page, part = partOf } = {}) {
  if (!Array.isArray(edits)) throw Error('改图文件应当是数组：[{"op":"add",…},…]');
  const { bytes, project, stream } = openSheet(source);
  const before = sheetOf(project, stream, { page });
  const did = [], errors = [];
  const ed = editor(project, stream, before, part);
  edits.forEach((e, i) => {
    const where = `第 ${i + 1} 条 ${e?.op ?? ''}`;
    try {
      if (!FIELDS[e?.op]) throw Error(`op 只能是 ${list(Object.keys(FIELDS))}`);
      const extra = Object.keys(e).filter(k => k !== 'op' && k !== 'note' && !FIELDS[e.op].split(' ').includes(k));
      did.push(`${e.op} ${ed.run(e)}`);
      if (extra.length) did.push(`${where} 里的 ${list(extra)} 没用上，这个 op 的字段是 ${FIELDS[e.op].replaceAll(' ', '、')}`);
    } catch (err) { errors.push(`${where}：${err.message}`); }
  });
  if (errors.length) return { sheet: before, did, errors };
  did.push(...ed.finish());
  const text = ed.text();
  const entries = readZipEntries(bytes, { directories: true })
    .map(e => [e.rawName, e.name === project.epruName ? Buffer.from(text) : e.data(), e.utf8]);
  const out = text === stream ? bytes : writeZip(entries);
  const back = openSheet(out);
  if (back.project.parseErrors.length > project.parseErrors.length) throw Error('写出的工程读不回来：' + back.project.parseErrors[0]);
  const sheet = sheetOf(back.project, back.stream, { page: before.pageId });
  did.push(...netChanges(before, sheet, ed.renamed));
  return { bytes: out, sheet, did, errors };
}

function editor(project, stream, first, part) {
  const eol = stream.includes('\r\n') ? '\r\n' : '\n';
  const lines = stream.split(/(?<=\n)/);
  const doc = project.docs.find(d => d.docType === 'SCH_PAGE' && d.uuid === first.pageId);
  const start = doc.lineIndex + 1, end = project.docs[project.docs.indexOf(doc) + 1]?.lineIndex ?? lines.length;
  const own = [], notes = [], gone = new Set(), changed = new Set(), libs = [], renamed = new Map();
  let ticket = 0, z = 0, serial = 0, gge = 0, cache = first;
  const seed = createHash('sha256').update(stream).digest('hex');
  for (let i = start; i < end; i++) {
    const head = lines[i].trim() && splitHead(lines[i].trim());
    if (head) { const h = JSON.parse(head[0]); own[i] = key(h.type, h.id ?? ''); ticket = Math.max(ticket, Number(h.ticket) || 0); }
  }
  for (const r of doc.records.values()) z = Math.max(z, Number(r.body?.zIndex) || 0);
  for (const m of stream.matchAll(/"gge(\d+)"/g)) gge = Math.max(gge, Number(m[1]));

  // ------------------------------------------------ 记录
  const sheet = () => cache ??= sheetOf(project, stream, { page: first.pageId });
  const get = (type, id) => doc.records.get(key(type, id))?.body;
  const newId = () => createHash('sha256').update(seed + ++serial).digest('hex').slice(0, 16);
  function add(type, body, id = newId()) {
    const k = key(type, id);
    doc.records.set(k, { type, id, ticket: ++ticket, body }); doc.order.push(k);
    cache = null;
    return id;
  }
  function change(type, id, fields) {
    const k = key(type, id), r = doc.records.get(k);
    doc.records.set(k, { ...r, body: { ...r.body, ...fields } }); changed.add(k);
    cache = null;
  }
  function drop(type, id) {
    const k = key(type, id);
    doc.records.delete(k); doc.order = doc.order.filter(o => o !== k); gone.add(k);
    cache = null;
  }
  const attrsOf = id => liveRecords(doc, 'ATTR').filter(a => a.body.parentId === id);
  const attrOf = (id, name) => attrsOf(id).find(a => a.body.key === name);
  const addAttr = (parentId, name, value, more = {}) => add('ATTR', { ...plain, zIndex: ++z, parentId, key: name, value, keyVisible: null, valueVisible: null,
    x: null, y: null, rotation: null, ...font, align: null, ...more });
  function setAttr(parentId, name, value) {
    const a = attrOf(parentId, name);
    if (a) change('ATTR', a.id, { value }); else addAttr(parentId, name, value);
  }
  function dropWith(type, id) {
    for (const a of liveRecords(doc, 'ATTR')) if (a.body.parentId === id || a.body.parentId.startsWith(id + '-')) drop('ATTR', a.id);
    drop(type, id);
  }

  // ------------------------------------------------ 查找
  const partsOf = ref => {
    const found = sheet().parts.filter(p => p.ref === ref || p.id === ref);
    if (!found.length) {
      const near = sheet().parts.map(p => p.ref).filter(r => r.toUpperCase() === String(ref).toUpperCase());
      throw Error(`图里没有 ${ref}${near.length ? `，是不是 ${near[0]}` : ''}`);
    }
    return found;
  };
  function pinOf(name) {
    const cut = name.indexOf('.'), units = partsOf(name.slice(0, cut)), want = name.slice(cut + 1);
    if (cut < 1) throw Error(`“${name}”不是引脚，写法是 "U1.3"`);
    const pins = units.flatMap(u => u.pins.map(pin => ({ ...pin, part: u, label: `${u.ref}.${pin.num}` })));
    const hit = pins.find(p => p.num === want);
    if (hit) return hit;
    const named = pins.filter(p => p.name === want);
    if (named.length === 1) return named[0];
    throw Error(named.length ? `${name} 有多个同名引脚，请用编号：${list(named.map(p => p.num))}`
      : `${units[0].ref} 没有引脚 ${want}，有 ${list(pins.slice(0, 60).map(p => p.num))}`);
  }
  /** 坐标或 "U1.3" → { at, pin }。坐标正好落在某个引脚上时也认出那个引脚。 */
  function place(at, what = 'at') {
    if (typeof at === 'string') { const pin = pinOf(at); return { at: pin.at, pin, text: pin.label }; }
    if (!isPoint(at)) throw Error(`${what} 要写成 [x,y] 或 "U1.3"`);
    const pin = allPins().find(p => samePoint(p.at, at));
    return { at, pin, text: pin ? pin.label : spot(at) };
  }
  const allPins = () => sheet().parts.flatMap(p => p.pins.map(pin => ({ ...pin, part: p, label: `${p.ref}.${pin.num}` })));
  const segs = () => liveRecords(doc, 'LINE').filter(l => get('WIRE', l.body.lineGroup))
    .map(({ id, body: b }) => ({ id, wire: b.lineGroup, l: [b.startX, b.startY, b.endX, b.endY].map(Number) }));
  const ends = s => [s.l.slice(0, 2), s.l.slice(2)];
  const offGrid = at => at.some(v => v % 5) ? '；坐标不在 5 的格点上，引脚可能对不上线' : '';
  const needNet = net => { if (typeof net !== 'string' || !net.trim()) throw Error('缺少网络名 net'); return net.trim(); };

  // ------------------------------------------------ 线
  function addLines(points, wire = add('WIRE', { ...plain, zIndex: ++z })) {
    const made = [];
    for (let i = 1; i < points.length; i++) if (!samePoint(points[i - 1], points[i])) {
      const [a, b] = [points[i - 1], points[i]];
      made.push(add('LINE', { lineGroup: wire, startX: a[0], startY: a[1], endX: b[0], endY: b[1], ...lineStyle }));
    }
    return { wire, made: new Set(made) };
  }
  /** 长度为 0 的导线（客户端在符号直接贴着引脚时留下的）：别的线再接到这一点，客户端会当成断开，所以碰到就去掉。 */
  function dropDots(points) {
    const all = segs(), zero = g => samePoint(...ends(g));
    for (const wire of new Set(all.filter(g => zero(g) && points.some(p => samePoint(p, ends(g)[0]))).map(g => g.wire))) {
      const group = all.filter(g => g.wire === wire), name = nameOf(wire), at = ends(group[0])[0];
      if (!group.every(zero)) { for (const g of group.filter(zero)) drop('LINE', g.id); continue; }
      const next = segs().find(g => g.wire !== wire && ends(g).some(p => samePoint(p, at)));
      if (name && !sheet().powers.some(p => p.net === name.body.value && samePoint(p.at, at))) {
        if (!next || nameOf(next.wire)) continue;
        nameWire(next.wire, name.body.value, next.l);
      }
      for (const g of group) drop('LINE', g.id);
      dropWith('WIRE', wire);
    }
  }
  /** 在引脚、线端碰到线段中间的地方拆开。只处理和这次改动有关的线段（lines）和点（points）。 */
  function knit(lines = new Set(), points = []) {
    dropDots([...points, ...segs().filter(g => lines.has(g.id)).flatMap(ends)]);
    const s = sheet(), all = segs();
    const hold = [...allPins().map(p => p.at), ...s.powers.map(p => p.at), ...all.flatMap(ends)];
    const mine = [...points, ...all.filter(g => lines.has(g.id)).flatMap(ends)];
    for (const g of all) {
      const cuts = (lines.has(g.id) ? hold : mine).filter(p => onLine(p, g.l) && !ends(g).some(e => samePoint(e, p)));
      if (!cuts.length) continue;
      const [a, b] = ends(g), far = p => Math.hypot(p[0] - a[0], p[1] - a[1]);
      const path = [a, ...cuts.sort((p, q) => far(p) - far(q)).filter((p, i, l) => !i || !samePoint(p, l[i - 1])), b];
      change('LINE', g.id, { endX: path[1][0], endY: path[1][1] });
      const more = addLines(path.slice(1), g.wire).made;
      if (lines.has(g.id)) more.forEach(id => lines.add(id));
    }
    // 和已有的线完全重合的新线段不要，客户端会报悬空。
    const touched = new Set();
    for (const g of segs().filter(g => lines.has(g.id))) {
      const twin = segs().find(o => o.id !== g.id && ends(g).every(p => ends(o).some(q => samePoint(p, q))));
      if (!twin) continue;
      const name = nameOf(g.wire);
      if (name && twin.wire !== g.wire && !nameOf(twin.wire) && segs().filter(o => o.wire === g.wire).length === 1) nameWire(twin.wire, name.body.value, twin.l);
      drop('LINE', g.id); touched.add(g.wire);
    }
    settle(touched);
    for (const wire of new Set(segs().filter(g => lines.has(g.id)).map(g => g.wire))) join(wire);
    if (touched.size) notes.push('有一段和已有的线重合，没有重复画');
  }
  /** 客户端只认同一组（WIRE）里的线相连，两组线端点重合也算断开，所以碰上的线要并成一组。一组线只能有一个网名。 */
  function join(wire) {
    for (;;) {
      const all = segs(), mine = all.filter(g => g.wire === wire).flatMap(ends);
      const other = all.find(g => g.wire !== wire && ends(g).some(p => mine.some(q => samePoint(p, q))))?.wire;
      if (!other) return;
      const a = nameOf(wire), b = nameOf(other), [va, vb] = [a, b].map(n => n?.body.value);
      let keep = a ?? b;
      if (a && b && va !== vb) {
        const powers = island([mine[0]]).powers.map(p => p.net);
        keep = powers.includes(vb) && !powers.includes(va) ? b : a;
        notes.push(`这根线把 ${va} 和 ${vb} 接在了一起，统一叫 ${keep.body.value}；别处还叫 ${keep === a ? vb : va} 的线没有动`);
      } else if (a && b && b.body.valueVisible) keep = b;
      for (const g of all.filter(g => g.wire === wire)) change('LINE', g.id, { lineGroup: other });
      if (keep && keep === a) change('ATTR', a.id, { parentId: other });
      if (a && b) drop('ATTR', (keep === a ? b : a).id);
      dropWith('WIRE', wire);
      wire = other;
    }
  }
  /** 引脚直接叠在引脚或电源符号上、之间没有线的点。 */
  function contacts(s) {
    const at = new Map();
    for (const p of [...s.parts.flatMap(p => p.pins.map(q => ({ at: q.at, text: `${p.ref}.${q.num}` }))), ...s.powers.map(p => ({ at: p.at, text: p.net + ' 符号' }))]) {
      const k = p.at.join();
      if (!at.has(k)) at.set(k, { at: p.at, on: [] });
      at.get(k).on.push(p.text);
    }
    return [...at.values()].filter(c => c.on.length > 1 && !s.wires.some(w => w.lines.some(l => onLine(c.at, l))));
  }
  /** 直接叠在一起客户端不算连通。它自己的画法是在那一点补一根长度为 0 的导线，照做。 */
  function finish() {
    const old = new Set(contacts(first).map(c => c.at.join() + c.on)), out = [];
    for (const { at, on } of contacts(sheet())) {
      if (old.has(at.join() + on)) continue;
      add('LINE', { lineGroup: add('WIRE', { ...plain, zIndex: ++z }), startX: at[0], startY: at[1], endX: at[0], endY: at[1], ...lineStyle });
      if (on.every(t => !t.endsWith('符号'))) out.push(`注意：${list(on)} 叠在同一点 ${spot(at)}，按相连处理`);
    }
    return out;
  }
  /** 从一点出发，沿线能走到的导线、引脚和电源符号（只看几何，不看网络名）。 */
  function island(points) {
    const s = sheet(), all = segs(), wires = new Set(), seen = [...points];
    for (let grew = true; grew;) {
      grew = false;
      for (const g of all) {
        if (wires.has(g.wire)) continue;
        const group = all.filter(o => o.wire === g.wire);
        if (!group.some(o => seen.some(p => onLine(p, o.l)) || ends(o).some(e => all.some(t => wires.has(t.wire) && onLine(e, t.l))))) continue;
        wires.add(g.wire); seen.push(...group.flatMap(ends)); grew = true;
      }
    }
    const on = p => points.some(q => samePoint(p, q)) || all.some(g => wires.has(g.wire) && onLine(p, g.l));
    return { wires, pins: allPins().filter(p => on(p.at)), powers: s.powers.filter(p => on(p.at)) };
  }
  const nameOf = wire => liveRecords(doc, 'ATTR').find(a => a.body.parentId === wire && a.body.key === 'NET' && a.body.value);
  /** 从一个空出来的线头往回删，到引脚、电源符号或分叉为止。 */
  function trim(p, touched) {
    for (;;) {
      const s = sheet(), power = s.powers.find(o => samePoint(o.at, p)), pin = allPins().some(o => samePoint(o.at, p));
      const near = segs().filter(g => onLine(p, g.l));
      if (power && !pin && !near.length) { dropWith('COMPONENT', power.id); return; }
      if (power || pin || near.length !== 1) return;
      const g = near[0], tip = ends(g).findIndex(e => samePoint(e, p));
      if (tip < 0) return;
      const far = ends(g)[1 - tip];
      // 线上有网络名、另一头还接着引脚：留最后一段，否则那个引脚会丢掉网络名。
      if (nameOf(g.wire)?.body.valueVisible && segs().filter(o => o.wire === g.wire).length === 1 && allPins().some(o => samePoint(o.at, far))) return;
      drop('LINE', g.id); touched.add(g.wire); p = far;
    }
  }
  /** 删过线之后：空的导线组删掉；断成几截的拆成几组；跟着电源符号写上去的隐藏网名，符号没了就清掉。 */
  function settle(touched) {
    for (const wire of touched) {
      const left = segs().filter(g => g.wire === wire);
      if (!left.length) { if (get('WIRE', wire)) dropWith('WIRE', wire); continue; }
      const groups = [];
      for (const g of left) {
        const near = groups.filter(set => set.some(o => ends(o).some(e => onLine(e, g.l)) || ends(g).some(e => onLine(e, o.l))));
        const merged = [g, ...near.flat()];
        for (const set of near) groups.splice(groups.indexOf(set), 1);
        groups.push(merged);
      }
      const name = nameOf(wire), at = name && [name.body.x, name.body.y];
      const holds = set => !name ? 0 : name.body.valueVisible ? set.some(g => onLine(at, g.l)) : sheet().powers.some(p => p.net === name.body.value && set.some(g => onLine(p.at, g.l)));
      groups.sort((a, b) => holds(b) - holds(a) || b.length - a.length);
      for (const set of groups.slice(1)) {
        const id = add('WIRE', { ...plain, zIndex: ++z });
        for (const g of set) change('LINE', g.id, { lineGroup: id });
      }
      if (!name) continue;
      if (!name.body.valueVisible && !island(groups[0].flatMap(ends)).powers.some(p => p.net === name.body.value)) drop('ATTR', name.id);
      else if (!groups[0].some(g => onLine(at, g.l))) change('ATTR', name.id, labelSpot(groups[0][0].l));
    }
  }
  const labelSpot = ([a, b, c, d]) => b === d ? { x: Math.min(a, c), y: b, rotation: 0 } : { x: a, y: Math.max(b, d), rotation: 90 };
  const nameWire = (wire, net, l) => addAttr(wire, 'NET', net, { keyVisible: false, valueVisible: true, ...labelSpot(l) });
  function clearNc(pin) {
    const a = pin && liveRecords(doc, 'ATTR').find(o => o.body.parentId === `${pin.part.id}-${pin.id}` && o.body.key === 'NO_CONNECT');
    if (a) drop('ATTR', a.id);
    return a ? '，去掉了原来的不连接标记' : '';
  }

  // ------------------------------------------------ 避让：给几种画法打分，取最好的
  function obstacles(skip) {
    const s = sheet(), texts = [];
    for (const { body: a } of liveRecords(doc, 'ATTR')) {
      if (!a.valueVisible || a.x == null || a.parentId === skip) continue;
      const text = a.key === 'Name' ? shownName(a.parentId) : a.value;
      if (text) texts.push(named(textBox(text, [a.x, a.y], a.rotation || 0, a.align, a.fontSize), `文字 ${text}`));
    }
    for (const p of s.powers) {
      if (/^GND$/i.test(p.net)) continue;
      const down = /ground|gnd/i.test(p.name), text = turn([0, down ? 24 : -15], p.rot);
      texts.push(named(textBox(p.net, [p.at[0] + text[0], p.at[1] + text[1]], p.rot % 180 ? p.rot : 0, 'CENTER_MIDDLE'), `${p.net} 符号`));
    }
    for (const t of s.texts) {
      const rows = String(t.text ?? '').split(/\r?\n/), size = t.size || TEXT, wide = rows.reduce((a, b) => textWidth(b, size) > textWidth(a, size) ? b : a, '');
      // 多行文字按最宽一行估宽，按行数估高。
      const box = textBox(wide, t.at, t.rot, t.align, size), more = (rows.length - 1) * size * 1.2;
      if (wide) texts.push(named(t.rot % 180 ? box : [box[0], box[1] - (/BOTTOM/.test(t.align) ? more : 0), box[2], box[3] + (/BOTTOM/.test(t.align) ? 0 : more)], `文字 ${wide.slice(0, 12)}`));
    }
    const pins = allPins(), lines = segs().map(g => named([...g.l], '导线'));
    // 还空着的引脚，外面留出引线的位置。
    const free = pins.filter(p => p.part.id !== skip && !p.nc && !lines.some(l => onLine(p.at, l))).map(p => ({ at: p.at, l: [...step(p.at, p.out, 2), ...step(p.at, p.out, 40)], far: [...step(p.at, p.out, 40), ...step(p.at, p.out, 110)] }));
    return { boxes: [...s.parts, ...s.powers].filter(p => p.id !== skip).map(p => named([...p.box], p.ref ?? `${p.net} 符号`)), texts, lines, pins, free, powers: s.powers };
  }
  const named = (box, who) => Object.assign(box, { who });
  const shownName = id => {
    const p = sheet().parts.find(o => o.id === id), name = attrOf(id, 'Name')?.body.value ?? defaults(p?.device).Name;
    return /^=\{Value\}$/.test(name ?? '') ? p?.value : /^=/.test(name ?? '') ? p?.name : name ?? p?.name;
  };
  /** symbol：boxes[0] 是电源符号，挨着别的线看起来就像接上了，也算压到。hits 收集压到了谁。 */
  function cost(o, from, path, boxes, symbol = false, hits = new Set()) {
    let n = 0;
    const tip = path.at(-1) ?? from, hit = (x, add) => { hits.add(x.who); n += add; };
    for (let i = 1; i < path.length; i++) {
      const l = [...path[i - 1], ...path[i]];
      // 碰到别的引脚、线端会短路，绝对避开。
      for (const p of [...o.pins, ...o.powers]) if (!samePoint(p.at, from) && onLine(p.at, l)) n += 1000;
      for (const w of o.lines) {
        const touch = [w.slice(0, 2), w.slice(2)].some(p => onLine(p, l) && !samePoint(p, from)) || path.slice(i - 1, i + 1).some(p => onLine(p, w) && !samePoint(p, from));
        n += touch ? 1000 : overlap(lineBox(w), lineBox(l)) && ![w.slice(0, 2), w.slice(2)].some(p => samePoint(p, from)) ? 8 : 0;
      }
      for (const b of [...o.boxes, ...o.texts]) if (overlap(lineBox(l), b, -1)) hit(b, symbol ? 30 : 15);
    }
    for (const [i, b] of boxes.entries()) {
      const gap = symbol && !i ? 1 : -0.6;
      for (const x of o.boxes) if (overlap(b, x, -0.5)) hit(x, 40);
      for (const x of o.texts) if (overlap(b, x, -1)) hit(x, 25);
      for (const x of o.lines) if (overlap(b, lineBox(x), tip && onLine(tip, x) ? -0.6 : gap)) hit(x, symbol && !i ? 30 : 12);
      for (const x of o.free) if (!(from && samePoint(x.at, from))) n += overlap(b, lineBox(x.l), gap) ? 14 : overlap(b, lineBox(x.far), gap) ? 6 : 0;
    }
    return n;
  }
  const best = options => options.reduce((a, b) => b.cost < a.cost ? b : a);
  const step = (at, [dx, dy], n) => [tidy(at[0] + dx * n), tidy(at[1] + dy * n)];

  // ------------------------------------------------ 器件文档
  const metaOf = uuid => project.docs.find(d => d.docType === 'DEVICE' && d.uuid === uuid)?.records.get(key('META', 'META'))?.body;
  const defaults = uuid => metaOf(uuid)?.attributes ?? {};
  function embed(docs) {
    for (const d of docs) {
      if (project.docs.some(o => o.docType === d.type && o.uuid === d.uuid)) continue;
      const text = d.text.trimEnd().split(/\r?\n/).join(eol) + eol, parsed = parseEpru(text);
      if (parsed.errors.length || parsed.docs.length !== 1) throw Error(`器件库里 ${d.type} ${d.uuid} 的内容不对，请重新 wish part get`);
      project.docs.push(parsed.docs[0]); libs.push(text); cache = null;
    }
  }
  function deviceOf(code) {
    if (typeof code !== 'string' || !code) throw Error('part 要写立创编号，例如 "C2286"');
    // 工程里已经有这个编号的器件就直接用，不重复嵌入。
    const had = project.docs.find(d => d.docType === 'DEVICE' && d.records.get(key('META', 'META'))?.body?.attributes?.['Supplier Part'] === code);
    if (had) return had.uuid;
    if (!part) throw Error(`工程里没有 ${code}，需要器件库：wish part get ${code}`);
    const p = part(code);
    embed(p.docs);
    if (!metaOf(p.device)) throw Error(`${code} 的器件文档没有取全，请重新 wish part get ${code}`);
    return p.device;
  }
  const symbolOf = uuid => project.docs.find(d => d.docType === 'SYMBOL' && d.uuid === uuid);
  const firstPart = symbol => liveRecords(symbol, 'PART')[0]?.id ?? '';

  /** 位号和参数的位置：离器件近，不压引线、别的器件和文字。 */
  function placeTexts(id) {
    const p = sheet().parts.find(o => o.id === id), o = obstacles(id), [x1, y1, x2, y2] = p.box;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, upright = p.pins.length && p.pins.every(q => q.out[0] === 0);
    const reach = p.pins.map(q => lineBox([...q.at, ...step(q.at, q.out, 20)]));
    const spots = { top: [cx, y1 - 2, 'CENTER_BOTTOM'], under: [cx, y2 + 2, 'CENTER_TOP'], topLeft: [x1, y1 - 2, 'LEFT_BOTTOM'], underLeft: [x1, y2 + 2, 'LEFT_TOP'],
      right: [x2 + 3, cy - 1, 'LEFT_BOTTOM'], rightLow: [x2 + 3, cy + 1, 'LEFT_TOP'], left: [x1 - 3, cy - 1, 'RIGHT_BOTTOM'], leftLow: [x1 - 3, cy + 1, 'RIGHT_TOP'], high: [cx, y1 - 13, 'CENTER_BOTTOM'], low: [cx, y2 + 13, 'CENTER_TOP'] };
    const order = { Designator: upright ? ['right', 'left', 'top', 'topLeft'] : ['top', 'topLeft', 'right', 'high'],
      Name: upright ? ['rightLow', 'leftLow', 'under', 'underLeft'] : ['under', 'underLeft', 'rightLow', 'low'] };
    for (const [name, names] of Object.entries(order)) {
      const a = attrOf(id, name), text = name === 'Name' ? shownName(id) : p.ref;
      if (!a || !text) continue;
      const pick = best(names.map((n, i) => {
        const [x, y, align] = spots[n], box = textBox(text, [x, y], 0, align);
        return { x: tidy(x), y: tidy(y), align, box, cost: i + cost(o, null, [], [box]) + reach.filter(r => overlap(box, r)).length * 10 };
      }));
      change('ATTR', a.id, { x: pick.x, y: pick.y, align: pick.align, rotation: 0, valueVisible: true });
      o.texts.push(pick.box);
    }
  }
  const nextRef = prefix => { let n = 1; while (sheet().parts.some(p => p.ref === prefix + n)) n++; return prefix + n; };
  const pose = e => {
    const out = {};
    if (e.rot !== undefined) { if (![0, 90, 180, 270].includes(((e.rot % 360) + 360) % 360)) throw Error('rot 只能是 0、90、180、270'); out.rotation = ((e.rot % 360) + 360) % 360; }
    if (e.mirror !== undefined) out.isMirror = !!e.mirror;
    return out;
  };

  // ------------------------------------------------ 电源符号
  function powerDevice(net, kind) {
    const down = d => {
      const symbol = symbolOf(defaults(d.uuid).Symbol);
      if (!symbol || symbol.records.get(key('META', 'META'))?.body.docType !== 18 || liveRecords(symbol, 'PIN').length !== 1) return null;
      if (!defaults(d.uuid)['Global Net Name']) return null; // 网络端口不是电源符号
      const ys = symbolPoints(symbol).map(p => p[1]);
      return Math.max(...ys) > -Math.min(...ys);
    };
    const fits = project.docs.filter(d => d.docType === 'DEVICE' && down(d) === (kind === 'down'));
    const named = d => defaults(d.uuid)['Global Net Name'];
    // 借用“+5V”这类具体电压的符号写 VCC，导入 PCB 流程时会被当成 +5V，所以只借通用的。
    const pick = fits.find(d => named(d) === net) ?? fits.find(d => kind === 'down' ? named(d) === 'GND' : /^(VCC|VDD)$/.test(named(d)));
    if (pick) return pick.uuid;
    const own = powerDocs(kind);
    embed(own.docs);
    return own.device;
  }
  function addPower(net, target, kind) {
    const { at, pin } = target, o = obstacles(), device = powerDevice(net, kind);
    const symbol = symbolOf(defaults(device).Symbol), shape = symbolPoints(symbol);
    const near = segs().filter(g => onLine(at, g.l));
    const body = kind === 'down' ? [0, 1] : [0, -1], tall = Math.max(...shape.map(p => Math.abs(p[1])));
    const shown = kind === 'up' || !/^GND$/i.test(net);
    // 引脚上已经有线：符号直接落在引脚上；否则从引脚引出一小段。
    const dirs = near.length ? [body, [1, 0], [-1, 0], [0, -body[1]]] : [pin.out], options = [];
    // 已有的线上：同一根线的拐点和线头都可以放，挑离得近又不挡的。
    const spots = near.length ? [at, ...segs().filter(g => near.some(o => o.wire === g.wire)).flatMap(ends)
      .filter((p, i, all) => !o.pins.some(q => samePoint(q.at, p)) && all.findIndex(q => samePoint(p, q)) === i)] : [at];
    // 从引脚直着引出 n，挤的时候再拐 m（正负是两个方向）。
    const runs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 5, 0].map(n => [n, 0]).concat([10, 20, 30].flatMap(n => [10, -10, 20, -20].map(m => [n, m])));
    for (const from of spots) for (const dir of dirs) for (const [n, m] of near.length ? [[0, 0]] : runs) for (const rot of [0, 90, 180, 270]) {
      const face = turn(body, rot);
      const turned = m ? [dir[1] * Math.sign(m), dir[0] * Math.sign(m)] : dir;
      if (m ? face.join() !== turned.join() : face[0] === -dir[0] && face[1] === -dir[1]) continue; // 不往回朝着线画
      const knee = step(from, dir, n), tip = step(knee, turned, Math.abs(m)), box = shape.map(p => turn(p, rot));
      const xs = box.map(p => p[0] + tip[0]), ys = box.map(p => p[1] + tip[1]);
      const name = step(tip, face, tall + 5), boxes = [[Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]];
      if (shown) boxes.push(textBox(net, name, rot % 180 ? rot : 0, 'CENTER_MIDDLE'));
      const path = m ? [at, knee, tip] : n ? [at, tip] : [], hits = new Set();
      const tidyRun = near.length ? 0 : m ? 3 + (n + Math.abs(m)) / 10 : Math.abs(n - (face.join() === dir.join() ? 10 : 20)) / 10;
      options.push({ tip, path, rot, hits, cost: cost(o, at, path, boxes, true, hits) + Math.hypot(from[0] - at[0], from[1] - at[1]) / 20 + (rot === 180 ? 8 : rot ? 6 : 0) + tidyRun });
    }
    const pick = best(options);
    if (pick.path.length) knit(addLines(pick.path).made);
    const crowd = [...pick.hits].filter(w => !(near.length && w === '导线'));
    if (crowd.length) notes.push(`${net} 符号 ${spot(pick.tip)} 周围太挤，和 ${list(crowd)} 有重叠，可以挪开器件或自己画线引出去`);
    const id = add('COMPONENT', { ...plain, zIndex: ++z, partId: firstPart(symbol), x: pick.tip[0], y: pick.tip[1], rotation: pick.rot, isMirror: false,
      attrs: { Devices: '[]', Footprints: '[]', DeviceName: null, FootprintName: null } });
    addAttr(id, 'Symbol', symbol.uuid, { rotation: 0 });
    addAttr(id, 'Global Net Name', net, { valueVisible: shown, align: 'CENTER_MIDDLE' });
    addAttr(id, 'Name', net, { valueVisible: false });
    addAttr(id, 'Device', device); addAttr(id, 'Relevance', '[]');
    knit(new Set(), [pick.tip]);
  }
  function addLabel(net, target) {
    const { at, pin } = target, near = segs().filter(g => onLine(at, g.l));
    if (near.length) {
      const g = near[0], had = near.map(n => nameOf(n.wire)).find(Boolean);
      if (!had) { nameWire(g.wire, net, g.l); return '，写在已有的线上'; }
      if (had.body.value === net) { if (!had.body.valueVisible) change('ATTR', had.id, { valueVisible: true, ...labelSpot(segs().find(s => s.wire === had.body.parentId).l) }); return '，线上本来就是这个名字'; }
      change('ATTR', had.id, { value: net, valueVisible: true });
      return `，这根线原来叫 ${had.body.value}，已改名`;
    }
    if (!pin) throw Error(`${spot(at)} 上没有引脚也没有线，网络标签没处放`);
    const o = obstacles(), right = pin.out[0] > 0, need = Math.max(20, Math.ceil((textWidth(net) + (right ? 8 : 4)) / 5) * 5);
    const pick = best([0, 10, 20, 30, 40, -5, -10].map((more, i) => {
      const n = Math.max(10, need + more), tip = step(at, pin.out, n), l = [...right ? step(at, pin.out, 5) : at, ...tip], s = labelSpot(l);
      return { tip, l, cost: i + cost(o, at, [at, tip], [textBox(net, [s.x, s.y - 1], s.rotation)]) + (more < 0 ? 20 : 0) };
    }));
    const { wire, made } = addLines([at, pick.tip]);
    nameWire(wire, net, pick.l);
    knit(made);
    return pick.cost >= 1000 ? '；引脚外面很挤，引出线碰到了别的线或引脚，请看下面的网络变化' : '';
  }
  const kindOf = net => {
    const had = sheet().powers.find(p => p.net === net);
    if (had) return /ground|gnd/i.test(had.name) ? 'down' : 'up';
    return GROUND.test(net) ? 'down' : SUPPLY.test(net) ? 'up' : null;
  };

  // ------------------------------------------------ 每个 op
  const ops = {
    add(e) {
      let ref = e.ref;
      if (typeof ref !== 'string' || !ref) throw Error('缺少位号 ref');
      if (/^[A-Za-z]+\?$/.test(ref)) ref = nextRef(ref.slice(0, -1));
      if (sheet().parts.some(p => p.ref === ref)) throw Error(`位号 ${ref} 已经有了，可以用 ${nextRef(ref.replace(/\d+$/, '') || 'U')}`);
      if (!e.part === !e.like) throw Error('part（立创编号）和 like（照图里哪个器件）写一个');
      const { at } = place(e.at), id = newId();
      let warn = '';
      if (e.like) {
        const from = partsOf(e.like)[0], c = get('COMPONENT', from.id), body = { ...c, ...pose(e), x: at[0], y: at[1], zIndex: ++z, locked: false };
        add('COMPONENT', body, id);
        const same = body.rotation === c.rotation && body.isMirror === c.isMirror;
        for (const { body: a } of attrsOf(from.id)) add('ATTR', { ...a, parentId: id, zIndex: ++z,
          ...(a.x == null ? {} : { x: tidy(a.x + at[0] - c.x), y: tidy(a.y + at[1] - c.y) }),
          ...(a.key === 'Designator' ? { value: ref } : a.key === 'Unique ID' ? { value: 'gge' + ++gge } : {}) });
        if (!attrOf(id, 'Unique ID')) addAttr(id, 'Unique ID', 'gge' + ++gge);
        if (e.value !== undefined) setAttr(id, 'Value', String(e.value));
        if (!same || String(ref).length > e.like.length + 1) placeTexts(id);
      } else {
        const device = deviceOf(e.part), symbol = symbolOf(defaults(device).Symbol);
        if (!symbol) throw Error(`${e.part} 没有符号，放不进原理图`);
        add('COMPONENT', { ...plain, zIndex: ++z, partId: firstPart(symbol), x: at[0], y: at[1], rotation: 0, isMirror: false, ...pose(e),
          attrs: { Devices: '[]', Footprints: '[]', DeviceName: null, FootprintName: null, pinClass: {}, differentialPairClass: {}, Symbols: '[]' } }, id);
        addAttr(id, 'Symbol', symbol.uuid, { rotation: 0 }); addAttr(id, 'Device', device);
        addAttr(id, 'Designator', ref, { valueVisible: true }); addAttr(id, 'Name', null, { valueVisible: true });
        addAttr(id, 'Unique ID', 'gge' + ++gge);
        for (const k of ['Reuse Block', 'Group ID', 'Channel ID']) addAttr(id, k, null);
        if (e.value !== undefined) warn = setValue(id, device, String(e.value));
        placeTexts(id);
      }
      const p = sheet().parts.find(o => o.id === id);
      knit(new Set(), p.pins.map(q => q.at));
      return `${ref}（${[p.value, p.name].filter(Boolean).join(' ')}）放在 ${spot(at)}${p.rot ? ` 转 ${p.rot}°` : ''}，引脚 ${list(p.pins.slice(0, 8).map(q => `${q.num}${spot(q.at)}`))}${p.pins.length > 8 ? '…' : ''}${offGrid(at)}${warn}`;
    },
    move(e) {
      const p = partsOf(e.ref)[0], c = get('COMPONENT', p.id), at = e.at === undefined ? p.at : place(e.at).at, turned = pose(e);
      change('COMPONENT', p.id, { x: at[0], y: at[1], ...turned });
      for (const a of attrsOf(p.id)) if (a.body.x != null) change('ATTR', a.id, { x: tidy(a.body.x + at[0] - p.at[0]), y: tidy(a.body.y + at[1] - p.at[1]) });
      const now = sheet().parts.find(o => o.id === p.id);
      for (const q of now.pins) {
        const a = liveRecords(doc, 'ATTR').find(o => o.body.parentId === `${p.id}-${q.id}` && o.body.x != null);
        if (a) change('ATTR', a.id, { x: q.at[0], y: q.at[1] });
      }
      if ((turned.rotation ?? c.rotation) !== c.rotation || (turned.isMirror ?? c.isMirror) !== c.isMirror) placeTexts(p.id);
      knit(new Set(), [...p.pins, ...now.pins].map(q => q.at));
      const off = p.pins.filter((q, i) => q.net && !now.pins[i].net).map(q => `${p.ref}.${q.num}（原 ${q.net}）`);
      return `${p.ref} 从 ${spot(p.at)} 到 ${spot(at)}${now.rot !== p.rot ? `，转到 ${now.rot}°` : ''}${off.length ? `；断开 ${list(off)}` : ''}${offGrid(at)}`;
    },
    remove(e) {
      const s = sheet(), touched = new Set();
      let points, said;
      if (e.ref) {
        const units = partsOf(e.ref);
        points = units.flatMap(p => p.pins.map(q => q.at));
        for (const p of units) dropWith('COMPONENT', p.id);
        said = `${units[0].ref} 已删${/"docType":"PCB"/.test(stream) && stream.includes(`"Unique ID":"${units[0].uid}"`) ? '（PCB 里还有它，要在客户端从原理图更新 PCB）' : ''}`;
      } else {
        const at = e.at && place(e.at).at, item = s.powers.find(p => p.id === e.id || at && samePoint(p.at, at));
        const mark = e.id && [...s.texts, ...s.frames].find(t => t.id === e.id);
        if (!item && !mark) throw Error('写 ref，或用 id、at 指明电源符号、文字、分区框');
        if (mark) { drop(s.texts.includes(mark) ? 'TEXT' : 'RECT', mark.id); return `${mark.text ?? '分区框'} 已删`; }
        points = [item.at]; dropWith('COMPONENT', item.id); said = `${item.net} 符号 ${spot(item.at)} 已删`;
        for (const g of segs()) if (onLine(item.at, g.l)) touched.add(g.wire);
      }
      const count = segs().length;
      if (e.wires) for (const p of points) trim(p, touched);
      settle(touched);
      return said + (e.wires ? `，连带删了 ${count - segs().length} 段线` : '');
    },
    set(e) {
      const units = partsOf(e.ref), p = units[0], said = [];
      if (e.value === undefined && !e.newRef && !e.part) throw Error('写 value、newRef 或 part');
      if (e.part) {
        const device = deviceOf(e.part), symbol = symbolOf(defaults(device).Symbol);
        if (!symbol) throw Error(`${e.part} 没有符号，放不进原理图`);
        if (units.length > 1) throw Error(`${p.ref} 由 ${units.length} 个部分组成，暂不能整体换型号`);
        const keep = new Set(['Designator', 'Name', 'Unique ID', 'Reuse Block', 'Group ID', 'Channel ID', 'Relevance', 'Device', 'Symbol']);
        for (const a of attrsOf(p.id)) if (!keep.has(a.body.key)) drop('ATTR', a.id);
        for (const a of liveRecords(doc, 'ATTR')) if (a.body.parentId.startsWith(p.id + '-')) drop('ATTR', a.id);
        const c = get('COMPONENT', p.id);
        change('COMPONENT', p.id, { partId: firstPart(symbol), attrs: { ...c.attrs, ...('DeviceName' in (c.attrs ?? {}) ? { DeviceName: null, FootprintName: null } : {}) } });
        setAttr(p.id, 'Device', device); setAttr(p.id, 'Symbol', symbol.uuid);
        if (attrOf(p.id, 'Name')?.body.value) setAttr(p.id, 'Name', null);
        const now = sheet().parts.find(o => o.id === p.id);
        knit(new Set(), now.pins.map(q => q.at));
        const moved = p.pins.filter(q => q.net && !now.pins.some(o => o.num === q.num && samePoint(o.at, q.at))).map(q => q.num);
        said.push(`型号 ${p.name} → ${now.name}${moved.length ? `；新符号的引脚 ${list(moved)} 位置变了，要重新接线` : ''}`);
      }
      if (e.value !== undefined) {
        const warn = units.map(u => setValue(u.id, sheet().parts.find(o => o.id === u.id).device, String(e.value)))[0];
        said.push(`值 ${p.value || '空'} → ${e.value}${warn}`);
      }
      if (e.newRef) {
        if (sheet().parts.some(o => o.ref === e.newRef)) throw Error(`位号 ${e.newRef} 已经有了`);
        for (const u of units) setAttr(u.id, 'Designator', e.newRef);
        for (const q of p.pins) renamed.set(`${p.ref}.${q.num}`, `${e.newRef}.${q.num}`);
        said.push(`位号改成 ${e.newRef}`);
      }
      return `${p.ref} ${said.join('，')}`;
    },
    wire(e) {
      if (!Array.isArray(e.points) || e.points.length < 2) throw Error('points 至少两个点');
      const pts = e.points.map(p => place(p, 'points 里的点')), path = [pts[0].at];
      let bent = 0;
      for (let i = 1; i < pts.length; i++) {
        const a = path.at(-1), b = pts[i].at;
        if (a[0] !== b[0] && a[1] !== b[1]) {
          // 斜线补一个拐点：引脚朝哪边就先往哪边走，那条路会碰到别的引脚或线就走另一边。
          const flat = pts[i - 1].pin ? pts[i - 1].pin.out[0] !== 0 : pts[i].pin ? pts[i].pin.out[0] === 0 : true;
          const o = obstacles(), turns = [[b[0], a[1]], [a[0], b[1]]].map((p, k) => ({ p, cost: cost(o, a, [a, p, b], []) + (flat === !k ? 0 : 10) }));
          path.push(best(turns).p); bent++;
        }
        path.push(b);
      }
      if (path.every(p => samePoint(p, path[0]))) throw Error('这根线长度是 0');
      const freed = pts.map(p => clearNc(p.pin)).find(Boolean) ?? '', { wire, made } = addLines(path);
      if (e.net) {
        const long = path.slice(1).map((b, i) => [...path[i], ...b]).sort((p, q) => Math.hypot(q[0] - q[2], q[1] - q[3]) - Math.hypot(p[0] - p[2], p[1] - p[3]))[0];
        nameWire(wire, needNet(e.net), long);
      }
      knit(made);
      return `${pts.map(p => p.text).join(' → ')}${e.net ? `，写名 ${e.net}` : ''}${bent ? `，斜的地方补了 ${bent} 个拐点` : ''}${freed}${path.some(p => offGrid(p)) ? '；有点不在 5 的格点上' : ''}`;
    },
    label(e) {
      const net = needNet(e.net), target = place(e.at), freed = clearNc(target.pin);
      return `${net} 标在 ${target.text}${addLabel(net, target)}${freed}`;
    },
    power(e) {
      const net = needNet(e.net), target = place(e.at), freed = clearNc(target.pin);
      if (e.kind !== undefined && !['up', 'down'].includes(e.kind)) throw Error('kind 只能是 up（电源）或 down（地）');
      const kind = e.kind ?? kindOf(net) ?? 'up';
      if (!target.pin && !segs().some(g => onLine(target.at, g.l))) throw Error(`${spot(target.at)} 上没有引脚也没有线`);
      addPower(net, target, kind);
      return `${net} ${kind === 'down' ? '地' : '电源'}符号接在 ${target.text}${freed}`;
    },
    connect(e) {
      const net = needNet(e.net);
      if (!Array.isArray(e.pins) || !e.pins.length) throw Error('pins 写成 ["U1.3","R1.2"]');
      const kind = kindOf(net), done = [], had = [], notes = new Set();
      const pins = e.pins.map(p => pinOf(String(p)));
      for (const { label } of pins) {
        const pin = pinOf(label);
        if (pin.net === net) { had.push(label); continue; }
        const freed = clearNc(pin), target = { at: pin.at, pin, text: label };
        if (kind) addPower(net, target, kind); else { const said = addLabel(net, target); if (/改名|很挤/.test(said)) notes.add(`${label}${said}`); }
        if (freed) notes.add(label + freed);
        done.push(label);
      }
      return `${net}：${done.length ? `${list(done)} 各加一个${kind ? (kind === 'down' ? '地符号' : '电源符号') : '标签'}` : ''}${had.length ? `${done.length ? '；' : ''}${list(had)} 本来就在这个网络上` : ''}${[...notes].map(n => '；' + n).join('')}`;
    },
    unwire(e) {
      const touched = new Set(), count = segs().length, s = sheet();
      let points = [], said;
      if (e.net || e.wire) {
        const hit = s.wires.filter(w => e.net ? w.net === e.net : w.id === e.wire);
        if (!hit.length) throw Error(e.net ? `没有属于 ${e.net} 的线` : `没有导线 ${e.wire}`);
        for (const g of segs().filter(g => hit.some(w => w.id === g.wire))) { points.push(...ends(g)); drop('LINE', g.id); touched.add(g.wire); }
        said = e.net ?? e.wire;
      } else {
        const { at, text } = place(e.at), near = segs().filter(g => onLine(at, g.l));
        if (!near.length) throw Error(`${text} 上没有线`);
        for (const g of near) { points.push(...ends(g).filter(p => !samePoint(p, at))); drop('LINE', g.id); touched.add(g.wire); }
        said = text;
      }
      points = points.filter((p, i) => points.findIndex(q => samePoint(p, q)) === i);
      for (const p of points) trim(p, touched);
      settle(touched);
      return `${said}：删了 ${count - segs().length} 段线`;
    },
    nc(e) {
      const { pin, text } = place(e.at);
      if (!pin) throw Error(`${text} 上没有引脚`);
      if (e.off) return clearNc(pin) ? `${text} 去掉不连接标记` : `${text} 本来就没有不连接标记`;
      if (pin.nc) return `${text} 本来就标了不连接`;
      addAttr(`${pin.part.id}-${pin.id}`, 'NO_CONNECT', 'yes', { keyVisible: false, valueVisible: true, x: pin.at[0], y: pin.at[1], rotation: 0, align: 'LEFT_BOTTOM' });
      return `${text} 标为不连接${pin.net ? `；它现在接着 ${pin.net}，请确认` : ''}`;
    },
    text(e) {
      if (!e.text || !isPoint(e.at)) throw Error('写 text 和 at:[x,y]');
      add('TEXT', { ...plain, zIndex: ++z, x: e.at[0], y: e.at[1], rotation: 0, value: String(e.text), ...font, fontSize: e.size ?? 10, color: e.color ?? null, align: 'LEFT_BOTTOM' });
      return `“${e.text}”写在 ${spot(e.at)}`;
    },
    frame(e) {
      if (!Array.isArray(e.box) || e.box.length !== 4 || !e.box.every(Number.isFinite)) throw Error('box 写成 [x1,y1,x2,y2]');
      const [x1, y1, x2, y2] = [Math.min(e.box[0], e.box[2]), Math.min(e.box[1], e.box[3]), Math.max(e.box[0], e.box[2]), Math.max(e.box[1], e.box[3])];
      add('RECT', { ...plain, zIndex: ++z, dotX1: x1, dotY1: y1, dotX2: x2, dotY2: y2, radiusX: 0, radiusY: 0, rotation: 0, ...lineStyle, strokeColor: e.color ?? null });
      if (e.title) add('TEXT', { ...plain, zIndex: ++z, x: x1 + 5, y: y1 + 5, rotation: 0, value: String(e.title), ...font, fontSize: e.size ?? 14, color: e.color ?? null, align: 'LEFT_TOP' });
      return `分区框 ${e.title ?? ''} ${spot([x1, y1])}–${spot([x2, y2])}`;
    }
  };
  /** 写参数。器件默认显示型号的（多数立创器件），改成显示这个值。 */
  function setValue(id, device, value) {
    const d = defaults(device), told = d.Value || (/^=\{(.+)\}$/.exec(d.Name ?? '') ? d[/^=\{(.+)\}$/.exec(d.Name)[1]] : '');
    setAttr(id, 'Value', value);
    if (!/^=\{Value\}$/.test(attrOf(id, 'Name')?.body.value ?? defaults(device).Name ?? '')) setAttr(id, 'Name', '={Value}');
    return d['Supplier Part'] && told && told !== value ? `；编号 ${d['Supplier Part']} 的参数是 ${told}，按编号买料会买错，换参数最好换编号` : '';
  }

  return {
    renamed, finish,
    run(e) {
      notes.length = 0;
      const said = ops[e.op](e);
      return said + [...new Set(notes)].map(n => '；' + n).join('');
    },
    text() {
      const out = [], line = (r, i) => `${i === undefined ? JSON.stringify({ type: r.type, ticket: r.ticket, id: r.id }) : splitHead(lines[i].trim())[0]}||${JSON.stringify(r.body)}|${eol}`;
      const at = project.docs.find(d => ['BOARD', 'SCH', 'SCH_PAGE'].includes(d.docType)).lineIndex, had = new Set();
      for (let i = 0; i < lines.length; i++) {
        if (i === at) out.push(...libs);
        if (i === end) flush();
        const k = own[i], r = k && doc.records.get(k);
        if (k) had.add(k);
        if (k && gone.has(k) && !r) continue;
        out.push(k && changed.has(k) && r.lineIndex === i ? line(r, i) : lines[i]);
      }
      if (end >= lines.length) flush();
      return out.join('');
      function flush() {
        const more = doc.order.filter(k => !had.has(k) && doc.records.get(k).lineIndex === undefined);
        if (more.length && out.length && !out.at(-1).endsWith('\n')) out.push(eol);
        for (const k of more) out.push(line(doc.records.get(k)));
      }
    }
  };
}

/** 改前改后，哪些引脚接上、断开、换了网络。没起名的网络按引脚认，名字变了不算变化。 */
function netChanges(before, after, renamed) {
  const pinNet = s => new Map(Object.entries(s.nets).flatMap(([net, pins]) => pins.map(p => [p, net])));
  const was = new Map([...pinNet(before)].map(([p, n]) => [renamed.get(p) ?? p, n])), now = pinNet(after);
  const members = map => { const m = new Map(); for (const [p, n] of map) m.set(n, [...m.get(n) ?? [], p]); return m; };
  const old = members(was), fresh = members(now), exists = new Set(after.parts.flatMap(p => p.pins.map(q => `${p.ref}.${q.num}`)));
  const show = l => list([...l].sort(natural).slice(0, 12)) + (l.length > 12 ? ` 等 ${l.length} 个` : '');
  const out = [], joined = new Map(), quiet = new Set();
  // 一个旧网络整个变成一个新网络：改名或并网，不逐脚说。
  for (const [net, pins] of old) {
    const left = pins.filter(p => exists.has(p)), to = new Set(left.map(p => now.get(p) ?? null));
    if (to.size !== 1 || left.length < 2 && !left.length) continue;
    const [name] = to;
    if (name === net || name === null) continue;
    const others = [...old].filter(([n, l]) => n !== net && l.some(p => now.get(p) === name)).map(([n]) => n);
    if (others.length) out.push(`注意：${net} 和 ${list(others)} 连成了一个网络 ${name}`);
    else if (!/^N_/.test(name)) out.push(`网络 ${net} 现在叫 ${name}`);
    for (const p of left) quiet.add(p);
  }
  const lost = [], moved = [];
  for (const p of exists) {
    const a = was.get(p), b = now.get(p);
    if (a === b || quiet.has(p)) continue;
    if (b === undefined) lost.push(`${p}（原 ${a}）`);
    else if (a !== undefined) {
      // 没起名的网络换了代表引脚
      if (/^N_/.test(a) && /^N_/.test(b) && old.get(a).some(q => q !== p && now.get(q) === b)) continue;
      moved.push(`${p}：${a} → ${b}`);
    } else joined.set(b, [...joined.get(b) ?? [], p]);
  }
  for (const [net, pins] of joined) if (fresh.get(net).length > 1) out.push(`接上 ${net}：${show(pins)}${old.has(net) ? '' : `（新网络，共 ${fresh.get(net).length} 个引脚）`}`);
  if (moved.length) out.push(`换了网络：${show(moved)}`);
  if (lost.length) out.push(`断开：${show(lost)}`);
  const single = [...fresh].filter(([n, l]) => l.length === 1 && !(old.get(n)?.length === 1)).map(([n, l]) => `${n}（${l[0]}）`);
  if (single.length) out.push(`只接了一个引脚的网络：${show(single)}`);
  if (!out.length) out.push('网络没有变化');
  return [...new Set(out)];
}
