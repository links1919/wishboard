// 摆放阶段：看板直接读写摆放目录（考场格式）。合法性、飞线长度和交叉数都来自 place check 的同一套代码
// （exam/placement.js 的 check、frame 和 exam/metrics.js 的 wireDetails），这里不另写规则。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as G from '../geom/index.js';
import { load, json } from '../exam/pack.js';
import { layoutChecks } from '../placement/checks.js';
import { check, positionedFrame } from '../exam/placement.js';
import { snapshot, placementKey } from '../exam/run.js';
import { wireDetails } from '../exam/metrics.js';
import { placementView, writePlacement } from '../placement/view.js';
import { buildContext } from '../lint/context.js';
import { renderRouteSvg } from '../route/preview.js';
import { parseJson } from '../util/json.js';
import { ensureDir, lockedSync, plain, read, save } from '../util/atomic.js';
import { queue } from './events.js';

export const NEED = ['器件.json', '网络.json', '板子.json', 'placement.json'];
const rnd = x => +x.toFixed(3);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const short = text => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** 摆放目录必须有四个文件；缺什么说什么。 */
export function checkPlaceDir(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw Error('摆放目录不存在：' + dir);
  const missing = NEED.filter(name => !fs.existsSync(path.join(dir, name)));
  if (missing.length) throw Error(`摆放目录缺少 ${missing.join('、')}（需要 ${NEED.join('、')}）`);
  for (const name of NEED) plain(path.join(dir, name));
  return dir;
}
export const isPlaceDir = dir => !!dir && NEED.every(name => fs.existsSync(path.join(dir, name)));
export const reviewOf = dir => path.join(dir, 'review');
export const hasReview = dir => fs.existsSync(path.join(reviewOf(dir), 'review.json'));
export const placeName = dir => read(path.join(dir,'进度.json'))?.板名 || path.basename(path.resolve(dir));

export function readPlacement(dir) {
  const file = path.join(dir, 'placement.json');
  const raw = fs.readFileSync(file);
  let rows;
  try { rows = parseJson(raw.toString('utf8')); } catch (e) { throw Error('placement.json 不是合法的 JSON：' + e.message); }
  if (!Array.isArray(rows)) throw Error('placement.json 必须是器件数组');
  return { raw, rows, sha: sha(raw) };
}

/** 同一套检查：错误清单、每条错误涉及的器件、非地飞线、交叉和展开后的几何。 */
export function evaluate(data, rows, groups) {
  const invalid = new Set(), notes = [];
  const errors = check(data, rows, invalid, notes);
  const { parts, missing, ex } = positionedFrame(data, rows);
  const { failures, totals } = layoutChecks(ex, groups);
  const ctx = buildContext(ex);
  const groundLines = [];
  const { stats, lines } = wireDetails(ctx, { ground: groundLines });
  return { rows, errors, notes, invalid, parts, missing, ex, ctx, lines, groundLines, layout: { failures, totals },
    legal: !errors.length, key: short(placementKey(rows)),
    stats: { wire: stats.非地飞线, ground: stats.地飞线, cross: stats.飞线交叉, back: stats.背面器件 } };
}
export const statsOf = (data, rows) => evaluate(data, rows).stats;

// ---------------------------------------------------------------- 页面数据
const point = at => [rnd(at[0]), rnd(at[1])];
const wire = (ctx, w) => ({ net: w.a.net, pair: [point(w.a.at), point(w.b.at)], length: rnd(w.d), power: ctx.powerUp.has(w.a.net),
  from: `${w.a.ref}.${w.a.num}`, to: `${w.b.ref}.${w.b.num}` });

export function pageOf(dir, data, ev, { snapshotNo = null, rawSha, history } = {}) {
  const { ctx, ex } = ev;
  const margin = 56, { width, height } = ex.design.board;
  const { svg } = renderRouteSvg({ design: ex.design, geometry: ex.geometry, interactive: true, scale: 1, margin });
  const parts = ctx.partList.filter(p => p.bbox && p.kind !== 'mountingHole').map(p => ({ ref: p.id, bbox: p.bbox, at: p.place }));
  const center = ref => { const b = parts.find(p => p.ref === ref)?.bbox; return b ? [rnd((b.x1 + b.x2) / 2), rnd((b.y1 + b.y2) / 2)] : null; };
  const seen = new Set(), errors = [];
  for (const n of ev.notes) {
    if (seen.has(n.text)) continue;
    seen.add(n.text);
    errors.push({ text: n.text, refs: n.refs, at: n.refs.map(center).find(Boolean) || null });
  }
  const version = 'p' + rawSha.slice(0, 8);
  return { place: true, work: false, name: placeName(dir), svg, margin, width, height,
    board: { version, routesHash: 'place', boardHash: rawSha.slice(0, 16) },
    snapshot: snapshotNo, legal: ev.legal, stats: ev.stats, missing: ev.missing,
    status: { dirty: history.cursor > 0, redo: history.cursor < history.states.length - 1, exportable: false },
    info: { total: ev.rows.length, layout: ev.layout, pads: ctx.pads.map(p => ({ ref: p.ref, id: `${p.ref}.${p.num}`, net: p.net, at: point(p.at), layers: [] })),
      parts, nets: [], errors, bad: [...ev.invalid], unconnected: [],
      lines: ev.lines.map(w => wire(ctx, w)), ground: ev.groundLines.map(w => wire(ctx, w)),
      groundNets: [...new Set(ctx.pads.filter(p => p.net && ctx.isGround(p.net)).map(p => p.net))] } };
}

// ---------------------------------------------------------------- 快照
export function snapshotFile(dir, no) {
  if (!/^\d{3,}$/.test(String(no))) throw Error('摆放编号无效：' + no);
  return path.join(dir, '摆放历史', no + '.json');
}
export function readSnapshot(dir, no) {
  const file = snapshotFile(dir, no);
  if (!plain(file)) throw Error(`摆放历史/${no}.json 不存在`);
  return { raw: fs.readFileSync(file), rows: parseJson(fs.readFileSync(file, 'utf8')) };
}
/** 只查不建：合法摆放已有的快照编号。 */
export function findSnapshot(dir, rows) {
  const history = path.join(dir, '摆放历史');
  if (!fs.existsSync(history)) return null;
  const key = placementKey(rows);
  for (const name of fs.readdirSync(history)) {
    if (!/^\d{3,}\.json$/.test(name)) continue;
    try { if (placementKey(parseJson(fs.readFileSync(path.join(history, name), 'utf8'))) === key) return name.slice(0, -5); } catch { /* 坏文件不参与 */ }
  }
  return null;
}
const stateLock = dir => { fs.mkdirSync(path.join(dir, 'ui'), { recursive: true }); return path.join(dir, 'ui', '摆放'); };
/** 合法的摆放存进 摆放历史/（沿用 place check 的编号规则），返回编号。 */
export function saveSnapshot(dir, rows, raw = Buffer.from(json(rows))) {
  ensureDir(path.join(dir, 'ui'));
  return lockedSync(stateLock(dir), () => snapshot(dir, rows, raw));
}
export function appendLog(dir, entry) {
  const log = path.join(dir, '记录.jsonl');
  return lockedSync(log, () => fs.appendFileSync(log, JSON.stringify({ 时间: new Date().toISOString(), ...entry }) + '\n'));
}

// ---------------------------------------------------------------- 差异
export function moved(a, b) {
  const by = new Map(a.map(r => [r.ref, r]));
  const out = [];
  for (const r of b) {
    const o = by.get(r.ref);
    if (!o || ![o.x,o.y,r.x,r.y].every(Number.isFinite) || rnd(o.x) !== rnd(r.x) || rnd(o.y) !== rnd(r.y) || o.rot !== r.rot || o.side !== r.side) out.push({ ref: r.ref, from: o, to: r });
  }
  return out;
}
const fmt = r => Number.isFinite(r?.x) ? `(${rnd(r.x)}, ${rnd(r.y)})${r.rot ? ' ' + r.rot + '°' : ''}${r.side === 'bottom' ? ' 背面' : ''}` : '未摆';
export const describeMove = m => `${m.ref} ${fmt(m.from)} → ${fmt(m.to)}`;
const signed = n => (n > 0 ? '+' : '') + rnd(n);
export const statLine = (a, b) => `非地飞线总长 ${a.wire} → ${b.wire}（${signed(b.wire - a.wire)}）；交叉 ${a.cross} → ${b.cross}（${signed(b.cross - a.cross)}）`;

// ---------------------------------------------------------------- 改摆放（用户在看板上拖、转、翻）
export function applyEdit(data, rows, action) {
  const refs = new Set(action.refs);
  if (!refs.size) throw Error('请先选中器件');
  const known = new Set(rows.map(r => r.ref));
  for (const ref of refs) {
    if (!known.has(ref)) throw Error(ref + ' 不在摆放里，不能移动');
  }
  if (action.type === 'move') {
    const d = action.delta;
    if (!Array.isArray(d) || d.length !== 2 || !d.every(x => Number.isFinite(x) && Math.abs(x) < 1e6)) throw Error('移动量无效');
    if (!d.some(Boolean)) return null;
  }
  return rows.map(row => {
    if (!refs.has(row.ref)) return row;
    if (action.type === 'move') return { ...row, x: rnd(row.x + action.delta[0]), y: rnd(row.y + action.delta[1]) };
    if (action.type === 'rotate') return { ...row, rot: ((row.rot || 0) + 90) % 360 };
    if (action.type === 'flip') return { ...row, side: row.side === 'bottom' ? 'top' : 'bottom' };
    throw Error('不支持的操作');
  });
}

// ---------------------------------------------------------------- 撤销、重做：每一步存 placement.json 的原始字节
const historyFile = dir => path.join(dir, 'ui', 'place-history.json');
const MAX_STEPS = 200;
export function historyOf(dir, raw) {
  const saved = read(historyFile(dir));
  const current = raw.toString('base64');
  if (saved?.states?.[saved.cursor] === current) return saved;
  // 别处改过 placement.json（AI、命令行或另一页）：旧记录作废，从当前字节重新开始。
  return { cursor: 0, states: [current] };
}
export function saveHistory(dir, history) {
  ensureDir(path.join(dir, 'ui'));
  save(historyFile(dir), history);
}
/** 把新字节写进 placement.json 并记入历史；`step` 为 undo、redo 时只移动游标。 */
export function writeStep(dir, step) {
  return lockedSync(stateLock(dir), () => {
    const file = path.join(dir, 'placement.json');
    const raw=fs.readFileSync(file);
    if (step.expected && !raw.equals(step.expected)) throw Error('摆放已变，请刷新');
    const history = historyOf(dir, raw);
    let next;
    if (step.type === 'undo' || step.type === 'redo') {
      const cursor = history.cursor + (step.type === 'undo' ? -1 : 1);
      if (cursor < 0 || cursor >= history.states.length) throw Error('没有更多记录');
      next = { ...history, cursor };
    } else {
      const states = [...history.states.slice(0, history.cursor + 1), step.raw.toString('base64')];
      const drop = Math.max(0, states.length - MAX_STEPS);
      next = { states: states.slice(drop), cursor: states.length - 1 - drop };
    }
    const bytes = Buffer.from(next.states[next.cursor], 'base64');
    next.manual = step.type!=='ai' || history.manual===true;
    save(file, bytes);
    saveHistory(dir, next);
    return { bytes, history: next };
  });
}

// ---------------------------------------------------------------- AI 的新摆放（place propose）
const proposalFile = dir => path.join(dir, 'ui', 'proposals.json');
export const proposals = dir => read(proposalFile(dir), []);
export const basePlacement = (dir, id) => path.join(dir, 'ui', 'requests', id + '.placement.json');
export function activeProposal(dir) {
  return proposals(dir).filter(p=>p.request==='ai' && !p.decision).at(-1);
}

function checkLocks(data,current,rows) {
  const locked=new Set(data.parts.filter(p=>p.locked).map(p=>p.位号));
  for (const row of current) if (locked.has(row.ref) || row.locked || row.锁定) {
    const target=rows.find(r=>r.ref===row.ref);
    if (!target || ['x','y','rot','side','locked','锁定'].some(k=>row[k]!==target[k])) throw Error(row.ref+' 已锁定');
  }
}

export function decideActive(dir,seq,action) {
  return lockedSync(path.join(dir,'ui','来历'),()=>{
    const list=proposals(dir), p=list.find(p=>p.seq===seq && p.request==='ai' && !p.decision);
    if (!p || !['accept','reject','view'].includes(action)) throw Error('方案已变化');
    if (action==='view') return {image:fs.readFileSync(path.join(dir,'ui','proposals',`ai-1-${p.snapshot}.svg`),'base64')};
    const now=readPlacement(dir);
    if (action==='accept' || (p.auto && keyOf(now.rows)===p.toKey)) {
      const rows=action==='accept'?readSnapshot(dir,p.snapshot).rows:p.previous;
      const data=load(dir);
      checkLocks(data,now.rows,rows);
      if (action==='accept' && !evaluate(data,rows).legal) throw Error('方案已不合法');
      writeStep(dir,{type:'decision',raw:Buffer.from(json(rows)),expected:now.raw});
    }
    p.decision=action;
    save(proposalFile(dir),list);
    return {};
  });
}

/** 这个问题的出发摆放：本消息里上一个问题已有的方案，没有就取消息发出时的摆放。 */
export function startOf(dir, request, issue) {
  const prior = proposals(dir).filter(p => p.request === request && p.issue < issue)
    .sort((a, b) => b.issue - a.issue || b.seq - a.seq)[0];
  if (prior) return { rows: readSnapshot(dir, prior.snapshot).rows, label: prior.snapshot, key: prior.toKey };
  const rows = parseJson(fs.readFileSync(basePlacement(dir, request), 'utf8'));
  return { rows, label: '消息发出时', key: short(placementKey(rows)) };
}

function comparisonImage(dir, name, before, after) {
  const draw = ev => placementView(ev.ex, { parts: ev.parts, missing: ev.missing, invalid: ev.invalid, errors: ev.errors.length }).image;
  const a = draw(before), b = draw(after);
  const title = 70, width = a.width + b.width, height = Math.max(a.height, b.height) + title;
  const inner = (img, x, label) => `<svg x="${x}" y="${title}" width="${img.width}" height="${img.height}" viewBox="0 0 ${img.width} ${img.height}">${img.svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')}</svg>` +
    `<text x="${x + 22}" y="44" font-size="26" font-weight="700" fill="#163348">${label}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, Microsoft YaHei, sans-serif">` +
    `<rect width="100%" height="100%" fill="#fff"/>${inner(a, 0, '改前 · ' + before.label)}${inner(b, a.width, '改后 · ' + after.label)}</svg>\n`;
  const folder = path.join(dir, 'ui', 'proposals');
  ensureDir(path.join(dir, 'ui')); ensureDir(folder);
  const note = writePlacement({ svg, width, height }, path.join(folder, name));
  return { svg: path.join(folder, name + '.svg'), png: note ? null : path.join(folder, name + '.png'), note };
}

// 简单位移由 AI 给出方向，沿指定方向搜索，仍经 propose 校验、建快照，等用户采用。
export function moveReply(dir,id,answer) {
  let action;
  try { action=JSON.parse(answer.replace(/^```(?:json)?|```$/g,'').trim()); } catch { return null; }
  if (!action || typeof action.move!=='string') return null;
  const rows=read(basePlacement(dir,id)), data=load(dir);
  const source=rows.find(r=>r.ref===action.move), target=rows.find(r=>r.ref===action.toward);
  if (!source || source.x==null || source.locked || source.锁定) throw Error('不能移动这个器件');
  let candidate;
  if (target && target.x!=null) {
    const distance=p=>Math.hypot(target.x-p.x,target.y-p.y);
    const before=distance(source);
    let best=before;
    for (const step of [100,50,25,10,5]) {
      for (const dx of [-step,0,step]) for (const dy of [-step,0,step]) {
        const d=distance({x:source.x+dx,y:source.y+dy});
        if (d>=best) continue;
        const trial=applyEdit(data,rows,{type:'move',refs:[source.ref],delta:[dx,dy]});
        if (!check(data,trial,new Set(),[]).length) { candidate=trial; best=d; }
      }
    }
  } else if (action.delta) candidate=applyEdit(data,rows,{type:'move',refs:[source.ref],delta:action.delta});
  if (!candidate) return {message:'没有找到符合要求的合法位置，请调整要求。'};
  const file=path.join(dir,'ui','requests',id+'.candidate.json');
  save(file,candidate);
  propose(dir,{request:id,issue:1,file});
  const placement=proposals(dir).findLast(r=>r.request===id && r.issue===1).snapshot;
  const dest=candidate.find(r=>r.ref===source.ref);
  const message=source.ref+' 从 ('+source.x+', '+source.y+') 移至 ('+dest.x+', '+dest.y+') mil，检查合法。';
  return {message:'已生成摆放方案，请看对比。',issues:[{no:1,message,placement}]};
}

export function propose(dir, { request, issue, file, reason, free }) {
  checkPlaceDir(dir);
  const active = request===undefined;
  if (active) request='ai';
  const no = active ? 1 : Number(issue);
  if ((!active && !/^r[1-9]\d*$/.test(request)) || !Number.isInteger(no) || no<1 || !file) throw Error('需要 --place、--file，回复时加 --request 和 --issue');
  if (fs.statSync(file).size > 1048576) throw Error('新摆放文件过大');
  let rows;
  try { rows = parseJson(fs.readFileSync(file, 'utf8')); } catch (e) { throw Error('无法读取新摆放文件：' + e.message); }
  const row = queue(path.join(dir, 'ui')).list().find(r => r.id === request);
  if (!active && (!row || !['taken', 'reply', 'ask'].includes(row.status))) throw Error('消息不存在、尚未领取或用户已经决定');
  if (!active && !row.issues.some(i => i.no === no)) throw Error('请用 --issue 指定这条消息中的问题编号');
  const used = proposals(dir).filter(p => p.request === request && p.issue === no).length;
  if (!Array.isArray(rows)) throw Error('新摆放不合法，没有保存（不计次数）：\n新摆放必须是器件数组');
  const data = load(dir);
  const after = evaluate(data, rows);
  if (!after.legal) {
    const shown = after.errors.slice(0, 12);
    throw Error(['新摆放不合法，没有保存（不计次数）：', ...shown, ...(after.errors.length > shown.length ? [`……另有 ${after.errors.length - shown.length} 条`] : [])].join('\n'));
  }
  const current=readPlacement(dir);
  checkLocks(data,current.rows,rows);
  const start = active ? {...current,key:keyOf(current.rows),label:'当前摆放'} : startOf(dir, request, no);
  const changes = moved(start.rows, rows);
  if (!changes.length) throw Error('新摆放和出发摆放（' + start.label + '）相同，没有挪动任何器件（不计次数）');
  const before = evaluate(data, start.rows);
  const number = saveSnapshot(dir, rows, Buffer.from(json(rows)));
  const picture = comparisonImage(dir, `${request}-${no}-${number}`,
    { ...before, label: String(start.label) }, { ...after, label: number });
  const record = lockedSync(path.join(dir, 'ui', '来历'), () => {
    const list = proposals(dir);
    const rec = { seq: list.length + 1, request, issue: no, snapshot: number, fromKey: start.key, toKey: after.key,
      from: start.label, at: new Date().toISOString(), moved: changes.map(c => c.ref) };
    const prev=list.filter(p=>p.request===request && p.issue===no).at(-1);
    rec.stats=after.stats;
    const baseline=prev?.stats ?? before.stats;
    rec.streak=after.stats.wire<baseline.wire || after.stats.cross<baseline.cross ? 0 : (prev?.streak??0)+1;
    if (active) {
      const progress=read(path.join(dir,'进度.json'));
      const h=read(historyFile(dir));
      const manual=h ? h.manual!==false || h.states[h.cursor]!==current.raw.toString('base64')
        : progress?.初始摆放 && progress.初始摆放!==current.sha;
      // 第 3 步本来就是挪小件，主件没动就直接生效，仍可退回。
      const mains=read(path.join(dir,'分组.json'))?.主件 ?? [];
      const small=progress?.当前===3 && !changes.some(c=>mains.includes(c.ref));
      // free：用户选了一口气画完，已过关的摆放也可以改；用户自己动过的仍要等采用。
      const open=free && progress?.当前<=3;
      const confirmed=!open && !small && (progress?.当前>2 || progress?.步骤?.[1]?.过关时间 ||
        queue(path.join(dir,'ui')).list().some(r=>r.kind==='confirm' && r.board?.stage!==1 && !r.board?.sketch));
      rec.auto=progress?.当前!==1 && !manual && !confirmed && (open || !hasReview(dir));
      rec.previous=current.rows;
      rec.description=[reason,changes.map(describeMove).join('，'),statLine(before.stats,after.stats)].filter(Boolean).join(' · ');
      if (rec.auto) writeStep(dir,{type:'ai',raw:Buffer.from(json(rows)),expected:current.raw});
    }
    save(proposalFile(dir), [...list, rec]);
    return rec;
  });
  const shown = changes.slice(0, 10).map(describeMove);
  return [
    `${request} 问题 ${no} · ${start.label} → 摆放历史/${number}.json（第 ${used + 1} 次，${record.auto?'已生效，可退回':'placement.json 没有改'}）`,
    `挪了 ${changes.length} 个器件：`,
    ...shown.map(s => '  ' + s), ...(changes.length > shown.length ? [`  ……另有 ${changes.length - shown.length} 个`] : []),
    statLine(before.stats, after.stats),
    '检查：合法（与 place check 同一套规则）',
    `对比图：${picture.png || picture.svg}${picture.note ? '（' + picture.note + '）' : ''}`,
    ...(record.streak>=3 ? ['连续 3 次没有改善，建议换思路，或把目前最好的结果交给用户看。'] : []),
    active ? '可在看板查看主动方案和对比图。' : `下一步：后面还有问题就继续 --issue ${no + 1}（出发会自动取本方案）；全部做完用 ui reply 写 "placement": "${number}"。`
  ].join('\n');
}

/** reply 校验：方案要是本消息、本题提出的合法快照，串成一条线，并且和出发摆放不同。 */
export function checkProposal(dir, row, no, id, fromKey) {
  if (typeof id !== 'string' || !/^\d{3,}$/.test(id)) throw Error('送回的摆放编号无效');
  const rec = proposals(dir).filter(p => p.request === row.id && (no == null || p.issue === no) && p.snapshot === id).at(-1);
  if (!rec) throw Error(`摆放历史/${id}.json 不是为 ${row.id}${no == null ? '' : ' 问题 ' + no} 提出的方案`);
  if (rec.fromKey !== fromKey) throw Error(`摆放历史/${id}.json 从 ${rec.from} 出发，要串成一条线：应从上一题的方案出发`);
  const { rows } = readSnapshot(dir, id);
  const ev = evaluate(load(dir), rows);
  if (!ev.legal) throw Error(`摆放历史/${id}.json 不合法：${ev.errors[0]}`);
  if (rec.toKey === fromKey || ev.key === fromKey) throw Error(`摆放历史/${id}.json 和出发摆放相同`);
  return { rec, key: ev.key };
}
export const keyOf = rows => short(placementKey(rows));
