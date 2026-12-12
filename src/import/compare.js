// 位号对应表（按 Unique ID）和网表比对（原理图 vs PCB 的 PAD_NET，按“成员集合”比，不按网络名比）。
//
// 为什么按成员集合：同一个网络在原理图和 PCB 里可以叫不同的名字（标签别名、自动网络名），名字不同不算错；
// 真正的差别是“哪些引脚连在一起”。两边成员集合完全相同才算一致，不一致就列出差别，由人判断哪一边是旧的。

const natural = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });

/**
 * 原理图位号 ↔ PCB 位号。优先用 Unique ID（gge…，原理图和 PCB 里同一个器件的 Unique ID 相同），没有 ID 时才按位号相同对应。
 * @returns {{rows: object[], schOnly: string[], pcbOnly: string[], schToPcb: Map, pcbToSch: Map}}
 */
export function buildRefMap(schParts, pcbComps) {
  const rows = [];
  const schToPcb = new Map();
  const pcbToSch = new Map();
  const pcbByUid = new Map();
  for (const c of pcbComps) if (c.uid) { if (!pcbByUid.has(c.uid)) pcbByUid.set(c.uid, []); pcbByUid.get(c.uid).push(c); }
  const pcbByRef = new Map(pcbComps.map((c) => [c.designator, c]));
  const taken = new Set();
  for (const p of [...schParts].sort((a, b) => natural(a.ref, b.ref))) {
    let c = null;
    let how = null;
    const cand = p.uid ? (pcbByUid.get(p.uid) || []).filter((x) => !taken.has(x.id)) : [];
    if (cand.length) { c = cand.find((x) => x.designator === p.ref) || cand[0]; how = 'Unique ID'; }
    else {
      const byRef = pcbByRef.get(p.ref);
      if (byRef && !taken.has(byRef.id) && !(byRef.uid && p.uid && byRef.uid !== p.uid)) { c = byRef; how = '位号相同'; }
    }
    if (!c) continue;
    taken.add(c.id);
    schToPcb.set(p.ref, c);
    pcbToSch.set(c.designator, p.ref);
    rows.push({ sch: p.ref, pcb: c.designator, same: p.ref === c.designator, how, uid: p.uid || null, side: c.side });
  }
  rows.sort((a, b) => natural(a.sch, b.sch));
  return {
    rows,
    schOnly: schParts.filter((p) => !schToPcb.has(p.ref)).map((p) => p.ref).sort(natural),
    pcbOnly: pcbComps.filter((c) => !taken.has(c.id)).map((c) => c.designator).sort(natural),
    schToPcb, pcbToSch
  };
}

/** PCB 的 PAD_NET → 网络表：[{ name, pins: ["原理图位号.焊盘号"…] }]。找不到原理图位号的器件用 PCB 位号并记在 unmapped。 */
export function pcbNetlist(pcb, refmap) {
  const byNet = new Map();
  const unmapped = new Set();
  for (const pn of pcb.padNets) {
    if (!pn.net) continue;
    const comp = pcb.compById.get(pn.comp);
    if (!comp) continue;
    let ref = refmap.pcbToSch.get(comp.designator);
    if (!ref) { ref = comp.designator; unmapped.add(ref); }
    if (!byNet.has(pn.net)) byNet.set(pn.net, new Set());
    byNet.get(pn.net).add(`${ref}.${pn.num}`);
  }
  const nets = [...byNet.entries()].map(([name, set]) => ({ name, pins: [...set].sort(natural) })).sort((a, b) => natural(a.name, b.name));
  return { nets, unmapped: [...unmapped].sort(natural) };
}

const keyOf = (pins) => pins.join('\u0001');

/**
 * 比对两个网表。
 * @param {Array<{name, pins}>} schNets
 * @param {Array<{name, pins}>} pcbNets
 * @param {{ignoreRefs?: Set<string>}} [opt] ignoreRefs：只在一边出现的器件（如没有放进 PCB 的原理图器件），它们的引脚不参与比对
 * @returns {{ok: boolean, matched: number, renamed: object[], differences: object[], stats: object}}
 *   differences：每一组互相牵连的不一致网络 { sch: [{name, pins}], pcb: [{name, pins}], onlySch: [引脚…], onlyPcb: [引脚…] }
 */
export function compareNetlists(schNets, pcbNets, opt = {}) {
  const ignore = opt.ignoreRefs || new Set();
  const strip = (n) => ({ name: n.name, pins: n.pins.filter((p) => !ignore.has(p.split('.')[0])) });
  const S = schNets.map(strip).filter((n) => n.pins.length);
  const P = pcbNets.map(strip).filter((n) => n.pins.length);
  const pByKey = new Map(P.map((n) => [keyOf(n.pins), n]));
  const sByKey = new Map(S.map((n) => [keyOf(n.pins), n]));
  let matched = 0;
  const renamed = [];
  for (const s of S) {
    const p = pByKey.get(keyOf(s.pins));
    if (!p) continue;
    matched += 1;
    if (p.name !== s.name) renamed.push({ sch: s.name, pcb: p.name, pins: s.pins.length });
  }
  const sRest = S.filter((n) => !pByKey.has(keyOf(n.pins)));
  const pRest = P.filter((n) => !sByKey.has(keyOf(n.pins)));
  // 把互相有共同引脚的不一致网络归成组（并查集）
  const parent = new Map();
  const find = (x) => { if (!parent.has(x)) parent.set(x, x); while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const pinOwner = new Map(); // 引脚 → 第一个出现它的网络节点
  const node = (side, n) => `${side}:${n.name}`;
  for (const [side, list] of [['s', sRest], ['p', pRest]]) {
    for (const n of list) {
      find(node(side, n));
      for (const pin of n.pins) { if (pinOwner.has(pin)) union(pinOwner.get(pin), node(side, n)); else pinOwner.set(pin, node(side, n)); }
    }
  }
  const groups = new Map();
  const add = (side, n) => { const r = find(node(side, n)); if (!groups.has(r)) groups.set(r, { sch: [], pcb: [] }); groups.get(r)[side === 's' ? 'sch' : 'pcb'].push(n); };
  sRest.forEach((n) => add('s', n));
  pRest.forEach((n) => add('p', n));
  const differences = [];
  for (const g of groups.values()) {
    const sPins = new Set(g.sch.flatMap((n) => n.pins));
    const pPins = new Set(g.pcb.flatMap((n) => n.pins));
    differences.push({
      sch: g.sch.map((n) => ({ name: n.name, pins: n.pins })), pcb: g.pcb.map((n) => ({ name: n.name, pins: n.pins })),
      onlySch: [...sPins].filter((p) => !pPins.has(p)).sort(natural), onlyPcb: [...pPins].filter((p) => !sPins.has(p)).sort(natural),
      kind: g.sch.length > 1 && g.pcb.length === 1 ? 'PCB 把原理图的多个网络并成了一个' : g.sch.length === 1 && g.pcb.length > 1 ? 'PCB 把原理图的一个网络拆成了多个'
        : !g.pcb.length ? '原理图有、PCB 没有' : !g.sch.length ? 'PCB 有、原理图没有' : '成员不同'
    });
  }
  differences.sort((a, b) => natural((a.sch[0] || a.pcb[0]).name, (b.sch[0] || b.pcb[0]).name));
  return {
    ok: differences.length === 0, matched, renamed, differences,
    stats: { schNets: S.length, pcbNets: P.length, matched, renamedCount: renamed.length, differing: differences.length, schUnmatched: sRest.length, pcbUnmatched: pRest.length }
  };
}

/** 比对结果 → 人能读的几行文字（错误信息用）。 */
export function describeDifferences(cmp, limit = 12) {
  const lines = [];
  for (const d of cmp.differences.slice(0, limit)) {
    const s = d.sch.map((n) => `${n.name}(${n.pins.length} 脚)`).join('、') || '—';
    const p = d.pcb.map((n) => `${n.name}(${n.pins.length} 脚)`).join('、') || '—';
    lines.push(`${d.kind}：原理图 ${s} ↔ PCB ${p}`);
  }
  if (cmp.differences.length > limit) lines.push(`…另有 ${cmp.differences.length - limit} 组，见 import-report`);
  return lines;
}
