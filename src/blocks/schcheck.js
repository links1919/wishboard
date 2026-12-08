// 功能块原理图模板的自检（wish block check 的一部分）。
// 引脚位置 = 器件放置点 + 按放置角度逆时针旋转后的几何缓存引脚坐标（geometry.parts[].pins[].at，
// 与官方 build 的引脚连接点一致：连接点就是引脚记录的坐标）。检查：
//   SCH-01 器件没有放置，或几何缓存里没有它的引脚
//   SCH-02 引脚（非 NC）没有落在同网络导线的端点上（官方构建只在端点连接）
//   SCH-03 导线端点悬空：既不在引脚、电源符号上，也不在另一条同网络导线上，导线也不带网络标签
//   SCH-04 不同网络接触：导线端点落在别的网络的导线上，或引脚/电源符号落在别的网络的导线上
//   SCH-05 电源符号不在导线端点上
//   SCH-06 器件、导线或电源符号超出块的原理图框
//   SCH-07 导线、电源符号的网络在块里不存在
const EPS = 1e-6;

function rot([x, y], deg) {
  const d = ((deg % 360) + 360) % 360;
  if (d === 90) return [-y, x];
  if (d === 180) return [-x, -y];
  if (d === 270) return [y, -x];
  return [x, y];
}

const same = (a, b) => Math.abs(a[0] - b[0]) < EPS && Math.abs(a[1] - b[1]) < EPS;

function onSeg(p, a, b) {
  const [px, py] = p; const [ax, ay] = a; const [bx, by] = b;
  const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  if (Math.abs(cross) > EPS) return false;
  return px >= Math.min(ax, bx) - EPS && px <= Math.max(ax, bx) + EPS && py >= Math.min(ay, by) - EPS && py <= Math.max(ay, by) + EPS;
}

const isNC = (n) => /^(D?NC\d*|N\/C)$/i.test(String(n || ''));

/** 块内某器件每个引脚的连接点（块原理图坐标）。 */
export function pinTips(sch, geometry, part) {
  const pl = sch.place && sch.place[part.id];
  const gp = (geometry.parts || []).find((g) => g.ref === part.id);
  if (!pl || !gp) return null;
  return (gp.pins || []).map((pin) => {
    const [dx, dy] = rot(pin.at, pl[2] || 0);
    return { ref: part.id, num: String(pin.num), net: part.pins[String(pin.num)] ?? null, at: [pl[0] + dx, pl[1] + dy] };
  });
}

/**
 * @param {{sch, geometry, parts}} b 实例化后的块（参数已代入）
 * @returns {{problems: Array<{code, msg, at?}>, stats: {pins, wires, flags}}}
 */
export function checkBlockSch(b) {
  const problems = [];
  const sch = b.sch || {};
  const nets = new Set(b.parts.flatMap((p) => Object.values(p.pins)));
  const fr = sch.frame || [-Infinity, -Infinity, Infinity, Infinity];
  const inFrame = ([x, y]) => x >= fr[0] - EPS && x <= fr[2] + EPS && y >= fr[1] - EPS && y <= fr[3] + EPS;
  const pins = [];
  for (const p of b.parts) {
    const t = pinTips(sch, b.geometry || {}, p);
    if (!t) { problems.push({ code: 'SCH-01', msg: `${p.id} 没有原理图放置位置或几何缓存` }); continue; }
    pins.push(...t);
    if (!inFrame(sch.place[p.id])) problems.push({ code: 'SCH-06', msg: `${p.id} 的放置点 ${sch.place[p.id].slice(0, 2)} 在框 ${fr} 外`, at: sch.place[p.id] });
  }
  const wires = (sch.wires || []).map((w, i) => ({ i, net: w.net, label: w.label !== false, pts: w.points, segs: w.points.slice(1).map((q, k) => [w.points[k], q]) }));
  const flags = sch.flags || [];
  for (const w of wires) {
    if (!nets.has(w.net)) problems.push({ code: 'SCH-07', msg: `导线 ${w.i} 的网络 ${w.net} 在块里没有引脚` });
    for (const q of w.pts) if (!inFrame(q)) problems.push({ code: 'SCH-06', msg: `导线 ${w.i}（${w.net}）的点 ${q} 在框外`, at: q });
  }
  for (const f of flags) {
    if (!nets.has(f.net)) problems.push({ code: 'SCH-07', msg: `电源符号 ${f.net} 在块里没有引脚` });
    if (!inFrame(f.at)) problems.push({ code: 'SCH-06', msg: `电源符号 ${f.net} ${f.at} 在框外`, at: f.at });
  }
  const ends = (w) => [w.pts[0], w.pts[w.pts.length - 1]];
  const onWire = (p, w) => w.segs.some(([a, c]) => onSeg(p, a, c));
  // SCH-02 引脚落在同网络导线端点
  for (const p of pins) {
    for (const w of wires) if (w.net !== p.net && onWire(p.at, w)) problems.push({ code: 'SCH-04', msg: `${p.ref}.${p.num}（${p.net}）碰到 ${w.net} 的导线`, at: p.at });
    if (!p.net || isNC(p.net)) continue;
    const ok = wires.some((w) => w.net === p.net && w.segs.some(([a, c]) => same(a, p.at) || same(c, p.at)))
      || pins.some((q) => q !== p && q.net === p.net && same(q.at, p.at));
    if (!ok) {
      const mid = wires.find((w) => w.net === p.net && onWire(p.at, w));
      problems.push({ code: 'SCH-02', msg: `${p.ref}.${p.num}（${p.net}）在 ${p.at} ${mid ? `落在导线 ${mid.i} 的中间，要在这里把导线断开` : '没有接导线'}`, at: p.at });
    }
  }
  // SCH-05 电源符号
  for (const f of flags) {
    if (!wires.some((w) => w.net === f.net && w.segs.some(([a, c]) => same(a, f.at) || same(c, f.at)))) problems.push({ code: 'SCH-05', msg: `电源符号 ${f.net} 在 ${f.at} 不在导线端点上`, at: f.at });
    for (const w of wires) if (w.net !== f.net && onWire(f.at, w)) problems.push({ code: 'SCH-04', msg: `电源符号 ${f.net} 碰到 ${w.net} 的导线`, at: f.at });
  }
  // SCH-03 / SCH-04 导线端点
  for (const w of wires) {
    let dangling = 0;
    for (const e of ends(w)) {
      for (const v of wires) if (v !== w && v.net !== w.net && onWire(e, v)) problems.push({ code: 'SCH-04', msg: `导线 ${w.i}（${w.net}）的端点 ${e} 碰到导线 ${v.i}（${v.net}）`, at: e });
      const hit = pins.some((p) => same(p.at, e)) || flags.some((f) => same(f.at, e))
        || wires.some((v) => v !== w && v.net === w.net && (onWire(e, v)));
      if (!hit) dangling += 1;
    }
    if (dangling && !(w.label && dangling === 1)) problems.push({ code: 'SCH-03', msg: `导线 ${w.i}（${w.net}）有 ${dangling} 个端点悬空${w.label ? '（带网络标签的导线最多允许一端作为标签桩）' : ''}`, at: ends(w)[0] });
  }
  return { problems, stats: { pins: pins.length, wires: wires.length, flags: flags.length } };
}
