// 摆放阶段的送回、对比、决定和“摆放确认”。流程与布线阶段（responses.js）一致，只是版本换成摆放历史里的快照。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { load } from '../exam/pack.js';
import { renderRouteSvg } from '../route/preview.js';
import { parseJson } from '../util/json.js';
import { locked, read, save } from '../util/atomic.js';
import { queue } from './events.js';
import { makePicker } from './selection.js';
import { latest, choice, text } from './responses.js';
import { appendLog, basePlacement, checkProposal, evaluate, findSnapshot, hasReview, moved,
  readPlacement, readSnapshot, reviewOf, saveSnapshot, writeStep, proposals } from './place.js';
import { createHash } from 'node:crypto';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------- 送回（ui reply / ask --place）
function normalize(ctx, row, type, doc) {
  const dir = ctx.placeDir, base = row.board.key;
  const result = { type, token: randomUUID() };
  const noVersion = item => { if (item.version !== undefined && item.version !== item.placement) throw Error('摆放阶段请用 "placement": "编号"，不要写 version'); };
  if (type === 'ask') {
    result.question = text(doc.question);
    if (!Array.isArray(doc.options) || doc.options.length < 2 || doc.options.length > 4) throw Error('请给 2～4 个方案');
    result.options = doc.options.map(o => {
      noVersion(o);
      if (o.placement !== undefined) checkProposal(dir, row, undefined, o.placement, base);
      return { name: text(o.name, 40), message: text(o.message), version: o.placement, placement: o.placement };
    });
    return result;
  }
  result.message = text(doc.message);
  if (doc.issues !== undefined) {
    if (!Array.isArray(doc.issues) || doc.issues.length !== row.issues.length) throw Error('请按顺序回复每个问题');
    let from = base, last;
    result.issues = doc.issues.map((item, i) => {
      noVersion(item);
      const { no, placement, message } = item;
      if (no !== i + 1) throw Error(`第 ${i + 1} 条应回复问题 ${i + 1}`);
      // 一次改动解决多题时，后面的题可以写同一个编号；其余必须串成一条线。
      if (placement !== undefined && !(placement === last && from !== base)) {
        from = checkProposal(dir, row, no, placement, from).key;
        last = placement;
      }
      return { no, version: placement, placement, message: text(message) };
    });
  }
  return result;
}

export function placeRespond(ctx, type, id, doc) {
  return locked(path.join(ctx.dir, '回复'), () => queue(ctx.dir).write((rows, append) => {
    const row = rows.find(r => r.id === id);
    if (!row || row.kind === 'confirm' || !['taken', 'reply', 'ask'].includes(row.status)) throw Error('消息不存在、尚未领取或用户已经决定');
    append({ type, id, response: normalize(ctx, row, type, doc) });
  }));
}

// ---------------------------------------------------------------- 对比
function ratsnest(ev, margin) {
  const { width, height } = ev.ex.design.board, X = x => +(x + margin).toFixed(1), Y = y => +(margin + height - y).toFixed(1);
  const lines = ev.lines.map(w => {
    const power = ev.ctx.powerUp.has(w.a.net);
    return `<line x1="${X(w.a.at[0])}" y1="${Y(w.a.at[1])}" x2="${X(w.b.at[0])}" y2="${Y(w.b.at[1])}" stroke="${power ? '#dc6900' : '#2165bc'}" stroke-width="${power ? 3 : 1.4}" opacity="${power ? .8 : .55}"/>`;
  });
  return `<g class="ratsnest" pointer-events="none">${lines.join('')}</g>`;
}
function picture(ev) {
  const margin = 56;
  const { svg } = renderRouteSvg({ design: ev.ex.design, geometry: ev.ex.geometry, interactive: true, scale: 1, margin });
  return svg.replace(/<\/svg>\s*$/, ratsnest(ev, margin) + '</svg>');
}
const box = (ev, ref) => ev.ctx.parts.get(ref)?.bbox;
function bounds(boxes) {
  const rects = boxes.filter(Boolean);
  if (!rects.length) return null;
  return [Math.min(...rects.map(r => r.x1)), Math.min(...rects.map(r => r.y1)), Math.max(...rects.map(r => r.x2)), Math.max(...rects.map(r => r.y2))];
}
function numbers(a, b) {
  const row = (label, x, y, worse = true) => ({ label, a: x, b: y, status: x === y ? undefined : (y > x) === worse ? 'worse' : 'better' });
  return [row('非地飞线总长 (mil)', a.stats.wire, b.stats.wire), row('飞线交叉', a.stats.cross, b.stats.cross),
    row('地飞线总长 (mil)', a.stats.ground, b.stats.ground), row('背面器件', a.stats.back, b.stats.back, false),
    { label: '检查', a: a.legal ? '合法' : `错误 ${a.errors.length} 项`, b: b.legal ? '合法' : `错误 ${b.errors.length} 项` }];
}

/** 把消息发出时的摆放与某个快照对比；高亮整条链的改动，但定位到当前这一步。 */
export function placeDifference(dir, request, snapshotNo, pictures = false) {
  const data = load(dir);
  const baseRows = parseJson(fs.readFileSync(basePlacement(dir, request), 'utf8'));
  const toRows = readSnapshot(dir, snapshotNo).rows;
  const a = evaluate(data, baseRows), b = evaluate(data, toRows);
  const all = moved(baseRows, toRows).map(m => m.ref);
  const rec = proposals(dir).filter(p => p.request === request && p.snapshot === snapshotNo).at(-1);
  let stepRows = baseRows;
  if (rec && rec.fromKey !== a.key && /^\d{3,}$/.test(rec.from)) stepRows = readSnapshot(dir, rec.from).rows;
  const step = moved(stepRows, toRows).map(m => m.ref);
  const wire = b.stats.wire - a.stats.wire, cross = b.stats.cross - a.stats.cross;
  const lines = [];
  if (all.length) lines.push(`${all.join('、')} 位置或方向改变`);
  if (wire) lines.push(`非地飞线总长${wire < 0 ? '少了 ' : '多了 '}${+Math.abs(wire).toFixed(2)} mil`);
  if (cross) lines.push(`飞线交叉${cross < 0 ? '少了 ' : '多了 '}${Math.abs(cross)}`);
  if (wire > 0 || cross > 0) lines.push('变差：' + [wire > 0 && `非地飞线 ${a.stats.wire} → ${b.stats.wire}`, cross > 0 && `交叉 ${a.stats.cross} → ${b.stats.cross}`].filter(Boolean).join('、'));
  const result = { summary: lines.join('；') || '器件位置相同', numbers: numbers(a, b) };
  if (!pictures) return { ...result, moved: all, a, b };
  const boxes = all.map(ref => box(a, ref)).filter(Boolean);
  return { ...result, moved: all, boxes, bounds: bounds([...step.map(ref => box(a, ref)), ...step.map(ref => box(b, ref))]),
    before: { ids: [], svg: picture(a) }, after: { ids: [], svg: picture(b) } };
}

export function placeComparison(ctx, body) {
  const row = latest(queue(ctx.dir).list(), body);
  const { version } = choice(row, body.no);
  if (!version) throw Error('这一步没有版本');
  const { a, b, ...rest } = placeDifference(ctx.placeDir, row.id, version, true);
  return rest;
}

// ---------------------------------------------------------------- 决定
function currentPlacement(dir) {
  const { raw, rows } = readPlacement(dir);
  const ev = evaluate(load(dir), rows);
  return { raw, rows, ev };
}
export function boardOf(dir, current) {
  const { raw, rows, ev } = current;
  return { version: 'p' + sha(raw).slice(0, 8), routesHash: 'place', boardHash: sha(raw).slice(0, 16),
    placement: ev.legal ? saveSnapshot(dir, rows, raw) : null, key: ev.key, stats: ev.stats, legal: ev.legal };
}
function followup(ctx, rows, row, summary, comment) {
  const dir = ctx.placeDir, id = `r${rows.length + 1}`, current = currentPlacement(dir);
  const pick = makePicker(current.ev.ex.design, current.ev.ex.geometry);
  const issues = row.issues.slice(row.decision?.no || 0).map((issue, i) => {
    const missing = [];
    const selection = pick({ type: 'restore', missing }, issue.selection);
    return { ...issue, no: i + 1, selection, missing, hotspots: missing.length ? ['原选区有对象已变动：' + missing.join('、')] : [] };
  });
  const request = { schema: row.schema, id, relatedTo: row.id, feedback: summary, comment, board: boardOf(dir, current), image: row.image, issues };
  save(basePlacement(dir, id), current.raw);
  save(path.join(ctx.dir, 'requests', `${id}.json`), request);
  return request;
}
function conflict(dir, row, version) {
  const base = parseJson(fs.readFileSync(basePlacement(dir, row.id), 'utf8'));
  const { rows: now } = readPlacement(dir), { rows: mine } = { rows: readSnapshot(dir, version).rows };
  const touched = moved(base, now).map(m => m.ref), changes = moved(now, mine).map(m => m.ref);
  const overlap = changes.filter(ref => touched.includes(ref));
  return `你在 AI 改的期间挪过 ${touched.join('、') || '一些器件'}；` +
    `采用后会改动 ${changes.slice(0, 8).join('、')}${changes.length > 8 ? ' 等' : ''}${overlap.length ? `，其中 ${overlap.join('、')} 会被覆盖` : ''}`;
}

export function placeDecide(ctx, body) {
  const { id, action, no, confirmVersion } = body, dir = ctx.placeDir;
  return locked(path.join(ctx.dir, '回复'), () => queue(ctx.dir).write((rows, append) => {
    const row = latest(rows, body), ask = row.response.type === 'ask';
    if (confirmVersion !== undefined && typeof confirmVersion !== 'string') throw Error('确认的版本不存在');
    if (row.decision && !(row.decision.partial && action === 'feedback')) throw Error('已经决定，请刷新');
    let decision, next;
    if (action === (ask ? 'choose' : 'adopt')) {
      const { name, version } = choice(row, no);
      if (!ask && !version) throw Error('这一步没有版本');
      let through = no;
      while (!ask && row.response.issues[through]?.version === version) through++;
      if (version) {
        const current = currentPlacement(dir);
        // 用户在 AI 改的期间自己动过摆放：不悄悄覆盖，先给差异让他决定。
        if (current.ev.key !== row.board.key && current.ev.key !== confirmVersion) return { current: current.ev.key, conflict: conflict(dir, row, version) };
        normalize(ctx, row, row.response.type, row.response);
        const { raw, rows: target } = readSnapshot(dir, version);
        if (!current.raw.equals(raw)) writeStep(dir, { type: 'edit', raw });
        const original = row.issues.slice(0, ask ? undefined : through).map(i => i.text);
        appendLog(dir, { 命令: '看板采用', 说明: '用户在看板上采用', 来源: 'ui', 请求: id, 问题: ask ? null : through, 摆放历史: version,
          SHA256: sha(raw), 原话: [...original, row.comment].filter(Boolean).join('；'), 器件数: target.length });
      }
      const partial = !ask && through < row.issues.length;
      const label = ask ? `选择了「${name}」` : `采用到问题 ${through}`;
      const rest = partial ? '，没要问题 ' + row.issues.slice(through).map(i => i.no).join('、') : '';
      decision = { no: through, version, partial, label: '已' + label, summary: `${id}：用户${label}${version ? `（摆放历史/${version}）` : ''}${rest}` };
    } else if (['return', 'feedback', 'redo'].includes(action)) {
      const summary = row.decision?.summary || `${id}：用户${ask ? '没有选择任何方案' : '退回了回复'}`;
      decision = { ...row.decision, partial: false, label: row.decision?.label || '已退回', summary };
      if (action !== 'return') {
        const comment = action === 'redo' ? '请在最新摆放上重做' : text(body.text, 500);
        decision.summary += '，并说：' + comment;
        next = followup(ctx, rows, row, decision.summary, comment);
        decision.label += ' · 已发说明';
      }
    } else throw Error('请选择有效的操作');
    append({ type: ask ? 'answer' : 'decision', id, decision, followup: next });
    return { decision };
  }));
}

// ---------------------------------------------------------------- 摆放确认
/** 布线目录里 v0 的摆放是否与当前 placement.json 一致。 */
export function reviewMatches(dir, rows) {
  const file = path.join(reviewOf(dir), 'v0', 'design.json');
  if (!fs.existsSync(file)) return false;
  let design;
  try { design = read(file); } catch { return false; }
  const place = design.pcb?.place || {}, bottom = design.meta?.wishboard?.bottomParts || {};
  return rows.every(r => {
    const p = place[r.ref];
    return Array.isArray(p) && Math.abs(p[0] - r.x) < 0.01 && Math.abs(p[1] - r.y) < 0.01 && (p[2] || 0) === (r.rot || 0) && !!bottom[r.ref] === (r.side === 'bottom');
  });
}
// AI 方案还没决定、或消息还没回复，都不能确认。只说话不带方案的回复不拦。
function blockers(list) {
  const out = [];
  for (const r of list) {
    if (r.kind === 'confirm' || r.status === 'withdraw') continue;
    const proposals = [...(r.response?.issues || []), ...(r.response?.options || [])].some(i => i.version);
    if (['request', 'taken'].includes(r.status)) out.push(`${r.id} 还在等 AI 回复`);
    else if (proposals && !r.decision) out.push(`${r.id} 里 AI 的方案还没有决定`);
  }
  return out;
}
export function placeStatus(ctx, messages, ev, raw) {
  const dir = ctx.placeDir, list = messages.list();
  const review = hasReview(dir), match = review && reviewMatches(dir, ev.rows);
  const confirm = list.filter(r => r.kind === 'confirm').at(-1);
  const waiting = !!confirm && confirm.board.key === ev.key;
  const phase = match ? 'ready' : waiting ? 'waiting' : review ? 'stale' : 'edit';
  const block = blockers(list);
  const reason = !ev.legal ? `还有 ${ev.errors.length} 处错误，改好才能确认` : block.length ? block[0] + '，先处理再确认' : '';
  return { phase, legal: ev.legal, snapshot: ev.legal ? findSnapshot(dir, ev.rows) : null, canConfirm: !reason && phase !== 'waiting' && phase !== 'ready',
    reason, review, sha: sha(raw).slice(0, 16) };
}

export function confirmPlacement(ctx, messages) {
  const dir = ctx.placeDir, current = currentPlacement(dir);
  const status = placeStatus(ctx, messages, current.ev, current.raw);
  if (!status.canConfirm) throw Error(status.reason || '现在不能确认摆放');
  const no = saveSnapshot(dir, current.rows, current.raw);
  return queue(ctx.dir).notify(`用户确认摆放（摆放历史/${no}），请运行 route review start`, boardOf(dir, current)).then(request => {
    appendLog(dir, { 命令: '看板确认摆放', 说明: '用户在看板上确认摆放', 来源: 'ui', 摆放历史: no, SHA256: sha(current.raw) });
    return request;
  });
}
