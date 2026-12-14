// wish check --step floorplan：展开前的快速检查。每条错误都给出具体的修改建议（往哪个方向移多少 mil，或改 rot）。
//   FP-S01 格式；FP-B01/B02 实例缺位置或多写；FP-D01/D02 板子尺寸没取整或超出 spec 上限；
//   FP-O01 块出板框；FP-G01 块外框重叠或间隙不足；FP-E01/E02 必须贴边的块没贴边或朝外的一侧没对着板边；
//   FP-M01 占用安装孔禁布圆；FP-K01 进入禁布区（天线净空等）；FP-W01 坐标不在 5 mil 网格（提醒）；
//   FP-A01（只是提示，不阻断）同网络锚点差一点没对齐：两个块的同网络锚点在一个方向上只差 0～stepMax（默认 30 mil）；
//   先试布验证（调用方传入 trial，见 src/pipeline/impl/trial.js）：该网络试布后确实有小台阶，才给出“哪个块向哪个方向移多少 mil”的两种挪法，
//   每种挪法先在副本上跑一遍本检查、再在副本上试布，只列“小台阶减少、总弯不增加、非地过孔不增加、drc-lite 0、线长增加 ≤ 2 %”的挪法，选项里写出试布的实际数字。
import { reach, copperAtEdge } from '../geom/overhang.js';
import * as G from '../geom/index.js';
import { issue } from '../pipeline/issues.js';
import { validateWith } from '../schema/index.js';
import { instantiate } from '../blocks/instantiate.js';
import { makeTransform } from './transform.js';
import { boardMil, mountingOf, holeCenters, MOUNTING_BLOCK } from './expand.js';

/** 块与块外框之间至少留的间隙（与 WL-PART-001 的 50 mil 一致）。 */
export const BLOCK_GAP = 50;
/** 必须贴边的块：朝外一侧到板边的距离上限（与 WL-MECH-001 的 20 mil 一致）。 */
export const EDGE_MAX = 20;

const f0 = (v) => String(Math.ceil(Math.abs(v) - 1e-9));
const SIDE_CN = { left: '左', right: '右', top: '上', bottom: '下' };
const MOVE_CN = { '-X': '向左', '+X': '向右', '-Y': '向下', '+Y': '向上' };
const SIDE_DIR = { left: '-X', right: '+X', bottom: '-Y', top: '+Y' };
const rectOf = (b) => ({ x1: b[0], y1: b[1], x2: b[2], y2: b[3] });
const move = (dir, mil) => `${MOVE_CN[dir]}移 ${f0(mil)} mil`;

/**
 * @param {{floorplan, composed, library, spec}} o composed：compose() 的结果（要用块模板的外框）
 * @returns {{issues, notes, placed}}
 */
/**
 * L1 板模板的尺寸超过 spec 的上限时的问题说明（第 3 步 L1-B04 与第 6 步 FP-D02 共用）；没超过时返回 null。
 * L1 的布局来自板模板，模型改不了，所以建议是回去问用户，而不是“改成 ≤ 上限”。
 */
export function templateTooBig(boardId, floorplan, spec) {
  const mech = (spec && spec.mechanical) || {};
  const { width_mm: w, height_mm: h } = floorplan.board;
  const over = (v, lim) => typeof lim === 'number' && v > lim + 1e-9;
  if (!over(w, mech.max_width_mm) && !over(h, mech.max_height_mm)) return null;
  const lim = (v) => (typeof v === 'number' ? String(v) : '不限');
  return {
    msg: `板模板 ${boardId} 需要 ${w} × ${h} mm，超过 spec 的上限 ${lim(mech.max_width_mm)} × ${lim(mech.max_height_mm)} mm`,
    fix: '回到第 2 步问用户能否放宽尺寸；不能放宽时，把错误原文告诉用户：这些功能块在这个尺寸内放不下'
  };
}

/**
 * @param {object} o
 * @param {string|null} [o.boardId] L1：布局来自这个板模板（尺寸超限时的建议不同）
 * @param {object|null} [o.routeBeauty] meta.layout 形状的对象（L1 板模板的 layout-intent.json），FP-A01 读其中的 routeBeauty.stepMax_mil 覆盖值；默认 30 mil
 * @param {boolean} [o.hints] false：不生成 FP-A01 提示
 * @param {((floorplan: object) => object)|null} [o.trial] 试布函数（src/pipeline/impl/trial.js 的 makeTrial）：在内存里展开并布线，返回实测指标。
 *   FP-A01 必须先试布验证；没有提供试布函数时不给 FP-A01 提示，也不会为了提示去布线
 */
export function checkFloorplan({ floorplan, composed, library, spec = null, boardId = null, routeBeauty = null, hints = true, trial = null, invalid = null }) {
  const issues = [];
  const notes = [];
  const schemaErrors = validateWith('floorplan', floorplan);
  for (const e of schemaErrors) issues.push(issue('FP-S01', 'error', `floorplan.json → ${e.path || '（根）'}`, e.msg, e.fix || '照 wish schema floorplan 改'));
  if (schemaErrors.length) return { issues, notes: ['格式错误，先改格式；其余检查在格式正确后才运行'], placed: [] };

  // 板子尺寸
  for (const k of ['width_mm', 'height_mm']) {
    const v = floorplan.board[k];
    if (Math.abs(v * 2 - Math.round(v * 2)) > 1e-6) issues.push(issue('FP-D01', 'error', `floorplan.board.${k}`, `板子尺寸 ${v} mm 不是 0.5 mm 的整数倍（WL-OUT-002）`, `改成 ${Math.round(v * 2) / 2} mm`));
  }
  const mech = (spec && spec.mechanical) || {};
  if (boardId) {
    const t = templateTooBig(boardId, floorplan, spec);
    if (t) issues.push(issue('FP-D02', 'error', 'floorplan.board', t.msg, t.fix));
  } else {
    for (const [k, lim] of [['width_mm', mech.max_width_mm], ['height_mm', mech.max_height_mm]]) {
      if (typeof lim === 'number' && floorplan.board[k] > lim + 1e-9) issues.push(issue('FP-D02', 'error', `floorplan.board.${k}`, `板子 ${floorplan.board[k]} mm 超过 spec 的上限 ${lim} mm`, `改成 ≤ ${lim} mm，或回到第 1 步和用户确认尺寸`));
    }
  }
  const { W, H } = boardMil(floorplan);
  const board = { x1: 0, y1: 0, x2: W, y2: H };

  // 实例
  const ids = new Set(composed.ordered.map((x) => x.id));
  for (const id of Object.keys(floorplan.blocks)) {
    if (!ids.has(id)) issues.push(issue('FP-B02', 'error', `floorplan.blocks.${id}`, `blocks.json 里没有实例 ${id}`, `删掉它；实例有：${[...ids].join('、')}`));
  }
  const placed = [];
  for (const x of composed.ordered) {
    const at = floorplan.blocks[x.id];
    if (!at) { issues.push(issue('FP-B01', 'error', `floorplan.blocks`, `实例 ${x.id}（${x.block.id}）没有位置`, `加上 "${x.id}": { "x": 0, "y": 0, "rot": 0 }；块外框 ${JSON.stringify(x.inst.pcb.bbox)}（相对块原点），用 wish blocks show ${x.block.id} 查看`)); continue; }
    if (at.x % 5 !== 0 || at.y % 5 !== 0) issues.push(issue('FP-W01', 'warning', `floorplan.blocks.${x.id}`, `坐标 (${at.x}, ${at.y}) 不在 5 mil 网格上（WL-DFM-004）`, `改成 (${Math.round(at.x / 5) * 5}, ${Math.round(at.y / 5) * 5})`));
    const T = makeTransform({ x: at.x, y: at.y, rot: at.rot || 0 });
    placed.push({ x, at, T, bbox: rectOf(T.rect(x.inst.pcb.bbox)) });
  }

  // 出板框
  for (const p of placed) {
    const b = p.bbox;
    const fx = [];
    if (b.x1 < -1e-6) fx.push(move('+X', -b.x1));
    if (b.x2 > W + 1e-6) fx.push(move('-X', b.x2 - W));
    if (b.y1 < -1e-6) fx.push(move('+Y', -b.y1));
    if (b.y2 > H + 1e-6) fx.push(move('-Y', b.y2 - H));
    if (fx.length) {
      const tooBig = G.rectWidth(b) > W || G.rectHeight(b) > H;
      issues.push(issue('FP-O01', 'error', `floorplan.blocks.${p.x.id}`, `${p.x.id} 块的外框 [${[b.x1, b.y1, b.x2, b.y2].map((v) => Math.round(v)).join(', ')}] 超出板框 ${W} × ${H} mil`,
        tooBig ? `块比板子还大：加大板子，或改 rot` : `把 ${p.x.id} 块${fx.join('、')}`));
    }
  }

  // 重叠与间隙
  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      const a = placed[i]; const b = placed[j];
      const gap = G.rectGap(a.bbox, b.bbox);
      if (gap >= BLOCK_GAP - 1e-6) continue;
      // FP-G01 的 where 只指向后一个块，预览需同时标出另一个。
      invalid?.add(a.x.id);
      // 沿重叠较小的方向分开：把后一个块移开
      const dx1 = a.bbox.x2 + BLOCK_GAP - b.bbox.x1; const dx2 = b.bbox.x2 + BLOCK_GAP - a.bbox.x1;
      const dy1 = a.bbox.y2 + BLOCK_GAP - b.bbox.y1; const dy2 = b.bbox.y2 + BLOCK_GAP - a.bbox.y1;
      const opts = [['+X', dx1], ['-X', dx2], ['+Y', dy1], ['-Y', dy2]].filter(([, v]) => v > 0).sort((p, q) => p[1] - q[1]);
      const best = opts[0];
      const overlap = G.rectsOverlap(a.bbox, b.bbox);
      issues.push(issue('FP-G01', 'error', `floorplan.blocks.${b.x.id}`,
        `${a.x.id} 与 ${b.x.id} 的外框${overlap ? '重叠' : `间隙只有 ${Math.max(0, Math.round(gap))} mil`}（至少 ${BLOCK_GAP} mil，WL-PART-001）`,
        best ? `把 ${b.x.id} 块${move(best[0], best[1])}（或把 ${a.x.id} 块${move(opp(best[0]), best[1])}）` : `把两个块分开 ${BLOCK_GAP} mil`));
    }
  }

  // 贴边
  for (const p of placed) {
    const e = p.x.inst.pcb.edge;
    if (!e || !e.required) continue;
    const outward = p.T.dir(SIDE_DIR[e.side]);
    const side = G.NORMAL_EDGE[outward];
    const ref = p.x.mapRef(e.ref);
    if (e.overhang) {
      // 块 bbox 是板内占位，不包含操作端；独立核对实际轮廓及块内全部铜。
      const { pcb, parts, geometry } = p.x.inst;
      const place = Object.fromEntries(Object.entries(pcb.place).map(([id, at]) => [id, [...p.T.pt(at), p.T.angle(at[2])]]));
      const tracks = (pcb.tracks || []).map((t) => ({ ...t, points: t.points.map(p.T.pt) }));
      const vias = (pcb.vias || []).map((v) => ({ ...v, at: p.T.pt(v.at) }));
      const r = reach(place[e.ref], outward, e.overhang, W, H);
      if (!r.ok || (e.facing && p.T.dir(e.facing) !== outward)) issues.push(issue('FP-E02', 'error', `floorplan.blocks.${p.x.id}`, `${ref}：${r.text}`, '使操作端朝外，本体前沿与板边齐平'));
      if (copperAtEdge({ board: { width: W, height: H }, parts, pcb: { place, tracks, vias } }, geometry)) {
        issues.push(issue('FP-E03', 'error', `floorplan.blocks.${p.x.id}`, `${ref} 所在块的铜离板边过近`, '调整焊盘、走线或过孔；只允许操作端伸出'));
      }
    }
    const b = p.bbox;
    const dist = { left: b.x1, right: W - b.x2, bottom: b.y1, top: H - b.y2 };
    const nearest = Object.entries(dist).sort((u, v) => u[1] - v[1])[0];
    if (dist[side] > EDGE_MAX + 1e-6) {
      const rotFix = nearest[0] !== side ? `；或者改 rot，让朝外的一侧对着最近的${SIDE_CN[nearest[0]]}板边（块未旋转时朝外的是${SIDE_CN[e.side]}侧）` : '';
      issues.push(issue('FP-E01', 'error', `floorplan.blocks.${p.x.id}`,
        `${p.x.id} 块必须贴边（${ref} 朝外），旋转 ${p.at.rot || 0}° 后朝外的一侧对着${SIDE_CN[side]}板边，但离${SIDE_CN[side]}板边还有 ${Math.round(dist[side])} mil（上限 ${EDGE_MAX} mil）`,
        `把 ${p.x.id} 块${move(outward, dist[side])}，使 ${ref} 贴${SIDE_CN[side]}板边${rotFix}`));
    }
  }

  // 安装孔禁布圆
  const mount = mountingOf(floorplan, spec);
  if (mount.type !== 'none') {
    const entry = library.blocks.get(MOUNTING_BLOCK);
    if (entry) {
      const inst = instantiate(entry.block, { screw: mount.screw, type: mount.type });
      if (!inst.problems.length) {
        const g = inst.mounting;
        const half = (inst.pcb.bbox[2] - inst.pcb.bbox[0]) / 2;
        holeCenters(W, H, g.edge).forEach((c, i) => {
          const zone = { x1: c[0] - half, y1: c[1] - half, x2: c[0] + half, y2: c[1] + half };
          for (const p of placed) {
            const hitCircle = G.circleHitsRect(c, g.keepoutR, p.bbox);
            const hitRing = G.rectsOverlap(zone, p.bbox);
            if (!hitCircle && !hitRing) continue;
            const need = [['+X', zone.x2 - p.bbox.x1], ['-X', p.bbox.x2 - zone.x1], ['+Y', zone.y2 - p.bbox.y1], ['-Y', p.bbox.y2 - zone.y1]]
              .filter(([d]) => insideMove(d, p.bbox, board)).sort((u, v) => u[1] - v[1]);
            issues.push(issue('FP-M01', 'error', `floorplan.blocks.${p.x.id}`,
              `${p.x.id} 块占用了第 ${i + 1} 个安装孔（孔心 ${c[0]}, ${c[1]}）的${hitCircle ? `禁布圆（半径 ${g.keepoutR} mil）` : `过孔环（外框 ±${Math.round(half)} mil）`}`,
              need.length ? `把 ${p.x.id} 块${move(need[0][0], need[0][1] + 5)}` : '把这个块移离板角'));
          }
        });
      }
    }
  }

  // 禁布区（floorplan.keepouts 与块自带的天线净空等）
  const kos = (floorplan.keepouts || []).map((k, i) => ({ where: `floorplan.keepouts[${i}]`, rect: rectOf(k.rect), reason: k.reason, owner: null }));
  for (const p of placed) {
    for (const k of p.x.inst.pcb.keepouts || []) {
      if (k.kind === 'antenna' && k.rect) kos.push({ where: `${p.x.id} 块的天线净空`, rect: rectOf(p.T.rect(k.rect)), reason: k.reason || '天线净空', owner: p.x.id });
    }
  }
  for (const k of kos) {
    for (const p of placed) {
      if (p.x.id === k.owner) continue;
      if (!G.rectsOverlap(k.rect, p.bbox)) continue;
      const need = [['+X', k.rect.x2 - p.bbox.x1], ['-X', p.bbox.x2 - k.rect.x1], ['+Y', k.rect.y2 - p.bbox.y1], ['-Y', p.bbox.y2 - k.rect.y1]].sort((u, v) => u[1] - v[1]);
      issues.push(issue('FP-K01', 'error', `floorplan.blocks.${p.x.id}`, `${p.x.id} 块进入了禁布区（${k.where}：${k.reason}）`, `把 ${p.x.id} 块${move(need[0][0], need[0][1] + 5)}`));
    }
  }
  notes.push(`板子 ${floorplan.board.width_mm} × ${floorplan.board.height_mm} mm（${W} × ${H} mil），${placed.length} 个块，安装孔：${mount.type === 'none' ? '不打' : `${mount.screw} ${mount.type === 'grounded' ? '接地' : '绝缘'} × 4`}`);
  if (hints && trial && !issues.some((i) => i.level === 'error')) {
    const a01 = alignHints({ floorplan, composed, library, spec, boardId, routeBeauty, placed, baseline: issues, trial });
    issues.push(...a01.issues);
    notes.push(...a01.notes);
  }
  return { issues, notes, placed };
}

/** FP-A01 用的步长上限：meta.layout.routeBeauty.stepMax_mil（或 meta.layout.stepMax_mil）覆盖，默认 30 mil（WishBoard 默认值，待校准）。 */
export function stepMaxOf(layoutLike) {
  const l = layoutLike && typeof layoutLike === 'object' ? layoutLike : {};
  const rb = l.routeBeauty && typeof l.routeBeauty === 'object' ? l.routeBeauty : {};
  for (const o of [rb, l]) for (const k of ['stepMax_mil', 'stepMax']) if (Number(o[k]) > 0) return Number(o[k]);
  return 30;
}

/** 各块锚点的板坐标：[{ inst, port, net, at }]。 */
function anchorList(placed) {
  const out = [];
  for (const p of placed) {
    for (const [port, a] of Object.entries(p.x.inst.pcb.anchors || {})) {
      const net = p.x.it.ports[port];
      if (net) out.push({ inst: p.x.id, port, net, at: p.T.pt(a) });
    }
  }
  return out;
}

/** 同网络、不同块的锚点对中“差一点没对齐”的：一个方向相差 0 < d ≤ stepMax，另一个方向相距大于 d。 */
export function nearMisses(placed, stepMax) {
  const list = anchorList(placed);
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i]; const b = list[j];
      if (a.net !== b.net || a.inst === b.inst) continue;
      const dx = Math.abs(a.at[0] - b.at[0]); const dy = Math.abs(a.at[1] - b.at[1]);
      for (const [axis, d, other, k] of [['x', dx, dy, 0], ['y', dy, dx, 1]]) {
        if (d > 1e-6 && d <= stepMax + 1e-9 && other > d + 1e-9) {
          out.push({ key: `${a.net}|${a.inst}.${a.port}|${b.inst}.${b.port}|${axis}`, net: a.net, axis, k, d, other, a, b });
        }
      }
    }
  }
  return out;
}

const f1 = (v) => String(Math.round(v * 10) / 10);

const sumOf = (m, nets) => nets.reduce((x, n) => x + (m[n] || 0), 0);

/**
 * FP-A01：同网络锚点差一点没对齐——先试布，有效才提示（任务 03g 审核意见二）。
 * 只比较锚点坐标会误报：布线器优先直接接焊盘，常常根本不走锚点，锚点差几 mil 不等于真有小台阶。
 * 所以：
 *   1. 没有“差一点”的候选就不试布（平时不多花时间）；
 *   2. 有候选时先按当前平面布局试布一次（trial：expand + wish route，不写文件），该网络没有 WL-RTE-016 的小台阶就不继续；
 *      （可简化项不用单独判断：只有小台阶能让“小台阶数减少”，没有小台阶的网络不可能有挪法通过下面的条件）
 *   3. 每个挪法先在副本上跑 checkFloorplan（不引出新的 FP 问题、不制造新的“差一点”），再在副本上试布，同时满足才列出：
 *      该网络小台阶数减少、整板总弯数不增加、非地过孔不增加、drc-lite 0 错误且全部连通、线长增加不超过 2 %；
 *   4. 选项里写出试布得到的实际数字；两个挪法都不满足就不提示。
 */
const LENGTH_TOLERANCE = 0.02;

function alignHints({ floorplan, composed, library, spec, boardId, routeBeauty, placed, baseline, trial }) {
  const stepMax = stepMaxOf(routeBeauty);
  const misses = nearMisses(placed, stepMax);
  if (!misses.length) return { issues: [], notes: [] };
  const missKeys = new Set(misses.map((m) => m.key));
  const baseKeys = new Set(baseline.map((i) => `${i.code}|${i.where}`));
  const memo = new Map();
  let runs = 0;
  const tryFp = (fp) => {
    const k = JSON.stringify(fp);
    if (!memo.has(k)) {
      runs += 1;
      let r;
      try { r = trial(fp); } catch (e) { r = { ok: false, why: e.message }; }
      memo.set(k, r || { ok: false });
    }
    return memo.get(k);
  };
  const base = tryFp(floorplan);
  if (!base.ok) return { issues: [], notes: [`FP-A01：有 ${misses.length} 处同网络锚点差一点没对齐，但当前布局试布没有布通，不提示（试布 ${runs} 次）`] };
  const group = new Map();
  for (const m of misses) {
    const delta = m.a.at[m.k] - m.b.at[m.k]; // b 所在的块移动 delta 就对齐到 a
    const gk = `${m.a.inst}|${m.b.inst}|${m.axis}|${f1(delta)}`;
    if (!group.has(gk)) group.set(gk, { ...m, delta, nets: [] });
    group.get(gk).nets.push(m.net);
  }
  const issues = [];
  for (const g of group.values()) {
    const nets = [...new Set(g.nets)].filter((n) => (base.steps[n] || 0) > 0);
    if (!nets.length) continue; // 试布里这些网络没有小台阶：锚点差几 mil 并没有变成小台阶
    const stepsBefore = sumOf(base.steps, nets);
    const options = [];
    for (const [inst, delta] of [[g.b.inst, g.delta], [g.a.inst, -g.delta]]) {
      const copy = JSON.parse(JSON.stringify(floorplan));
      const key = g.axis === 'x' ? 'x' : 'y';
      const from = copy.blocks[inst][key];
      copy.blocks[inst][key] = from + delta;
      const r = checkFloorplan({ floorplan: copy, composed, library, spec, boardId, hints: false });
      const fresh = r.issues.filter((i) => !baseKeys.has(`${i.code}|${i.where}`));
      if (fresh.length) continue;
      if (nearMisses(r.placed, stepMax).some((m) => !missKeys.has(m.key))) continue;
      const t = tryFp(copy);
      if (!t.ok || t.unconnected > 0 || t.drc !== 0) continue;
      const stepsAfter = sumOf(t.steps, nets);
      if (!(stepsAfter < stepsBefore)) continue;
      if (t.bends > base.bends || t.vias > base.vias) continue;
      if (t.length > base.length * (1 + LENGTH_TOLERANCE) + 1e-9) continue;
      options.push({ inst, delta, key, from, to: from + delta, stepsBefore, stepsAfter, bendsAfter: t.bends, lengthAfter: t.length, viasAfter: t.vias });
    }
    if (!options.length) continue;
    const d = Math.abs(g.delta);
    const netText = nets.join('、');
    const optText = (o) => `${o.inst} 的 ${o.key} 由 ${f1(o.from)} 改为 ${f1(o.to)}（试布：小台阶 ${o.stepsBefore}→${o.stepsAfter}，总弯 ${base.bends}→${o.bendsAfter}，线长 ${f1(base.length)}→${f1(o.lengthAfter)}，${o.viasAfter === base.vias ? '过孔不变' : `过孔 ${base.vias}→${o.viasAfter}`}）`;
    issues.push(issue('FP-A01', 'info', `floorplan.blocks.${g.a.inst} / ${g.b.inst}`,
      `试布显示 ${netText} 有 ${stepsBefore} 个小台阶（WL-RTE-016）；${g.a.inst} 与 ${g.b.inst} 的 ${netText} 锚点在 ${g.axis} 方向只差 ${f1(d)} mil（另一方向相距 ${f1(g.other)} mil），平面布局挪一下就能对齐`,
      `选一个：${options.map((o, i) => `${'ABC'[i]}. ${optText(o)}`).join('；')}；${'ABC'[options.length]}. 不改（接受这个小台阶）。选 ${options.map((_, i) => 'ABC'[i]).join('、')} 要改 floorplan.json 并重新运行 check`));
  }
  return {
    issues,
    notes: [issues.length
      ? `FP-A01：${issues.length} 处同网络锚点差一点没对齐，试布验证有好处（试布 ${runs} 次；只是提示，不阻断；阈值 stepMax = ${stepMax} mil）`
      : `FP-A01：有 ${misses.length} 处同网络锚点差一点没对齐，试布验证没有好处（没有小台阶，或挪法不能减少小台阶），不提示（试布 ${runs} 次）`]
  };
}

function opp(d) {
  return { '+X': '-X', '-X': '+X', '+Y': '-Y', '-Y': '+Y' }[d];
}

/** 往这个方向移，块会不会更靠近板内（避开孔时不建议往板外移）。 */
function insideMove(dir, b, board) {
  const cx = (b.x1 + b.x2) / 2; const cy = (b.y1 + b.y2) / 2;
  const bx = (board.x1 + board.x2) / 2; const by = (board.y1 + board.y2) / 2;
  if (dir === '+X') return cx < bx;
  if (dir === '-X') return cx > bx;
  if (dir === '+Y') return cy < by;
  return cy > by;
}
