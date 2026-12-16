const r2 = (v) => Math.round(v * 2) / 2;
const segKey = (net, layer, w, a, b) => { const p = [`${r2(a[0])},${r2(a[1])}`, `${r2(b[0])},${r2(b[1])}`].sort(); return `${net}|${layer}|${r2(w)}|${p[0]}|${p[1]}`; };
const len = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** 模板走线（design.json）与回读线段对照：保留了几段；新增线段按网络汇总。纯函数，方便单独检查。 */
export function compareCopper(template, readback) {
  const tpl = [];
  for (const t of template.pcb.tracks || []) for (let i = 1; i < t.points.length; i += 1) tpl.push(segKey(t.net, t.layer, t.width, t.points[i - 1], t.points[i]));
  const got = (readback.lines || []).map((s) => ({ ...s, key: segKey(s.net, s.layer, s.width, s.from, s.to) }));
  const have = new Set(got.map((s) => s.key));
  const tplSet = new Set(tpl);
  const added = {};
  for (const s of got.filter((x) => !tplSet.has(x.key))) {
    const k = s.net || '（无网络）';
    const a = (added[k] = added[k] || { segments: 0, length: 0, layers: [], widths: [] });
    a.segments += 1; a.length += len(s.from, s.to);
    if (!a.layers.includes(s.layer)) a.layers.push(s.layer);
    if (!a.widths.includes(s.width)) a.widths.push(s.width);
  }
  for (const a of Object.values(added)) a.length = Math.round(a.length * 10) / 10;
  const kept = tpl.filter((k) => have.has(k)).length;
  return { templateSegments: tpl.length, kept, lost: tpl.length - kept, segments: got.length, added };
}
