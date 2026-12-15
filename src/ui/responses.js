import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { boardHash, loadReviewState, loadVersionDesign, loadVersionGeometry, loadVersionMetrics,
  manualHead, reviewPick, saveReviewState } from '../route/review.js';
import { locked, queue, save } from './events.js';
import { makePicker } from './selection.js';
import { difference } from './difference.js';

// 始终先锁复查，再锁消息。决定必须针对页面上看到的那一次回复。
function transaction(ctx, fn) {
  return locked(path.join(ctx.reviewDir, 'review.json'), () => fn(loadReviewState(ctx.reviewDir)));
}
function reopen(ctx, review, request) {
  if (!ctx.workDir || !review.done) return;
  Object.assign(review, { done: false, doneReason: null, finalVersion: null, finalWorseNotice: null, shown: false });
  review.history.push({ type: 'reopen', at: new Date().toISOString(), request });
  saveReviewState(ctx.reviewDir, review);
}
export function submitRequest(ctx, submit) {
  return transaction(ctx, async review => {
    const result = await submit(review);
    reopen(ctx, review, result.id);
    return result;
  });
}
export function text(value, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max) throw Error(`请输入 1 到 ${max} 字`);
  return value.trim();
}
function checkVersion(dir, review, row, from, id, no) {
  if (typeof id !== 'string' || !/^v\d+$/.test(id) || !Object.hasOwn(review.versions, id)) throw Error('送回的版本不存在');
  const v = review.versions[id];
  if (v.request !== row.id || no && v.issue !== no) throw Error(`${id} 不是为 ${row.id} ${no ? '问题 ' + no : ''} 试改的版本`);
  if (v.from !== from) throw Error(`${id} 从 ${v.from} 出发，应从 ${from} 出发`);
  const m = loadVersionMetrics(dir, id), before = loadVersionMetrics(dir, from);
  const errors = Math.max(m.drc.errors, v.drcErrors), open = Math.max(m.connectivity.unconnected.length, v.unconnected);
  if (errors) throw Error(`${id} 有 ${errors} 个 DRC 错误，请先修复`);
  if (open > before.connectivity.unconnected.length) throw Error(`${id} 没连上的网络增加：${before.connectivity.unconnected.length} → ${open}`);
  const hash = boardHash(loadVersionDesign(dir, id));
  if (hash !== v.boardHash) throw Error(`${id} 的内容与记录不一致`);
  if (hash === boardHash(loadVersionDesign(dir, from))) throw Error(`${id} 与 ${from} 没有变化`);
}
function normalize(dir, review, row, type, doc) {
  const result = { type, token: randomUUID() }, base = row.board.version;
  if (type === 'ask') {
    result.question = text(doc.question);
    if (!Array.isArray(doc.options) || doc.options.length < 2 || doc.options.length > 4) throw Error('请给 2～4 个方案');
    result.options = doc.options.map(({ name, message, version }) => {
      if (version !== undefined) checkVersion(dir, review, row, base, version);
      return { name: text(name, 40), message: text(message), version };
    });
  } else {
    result.message = text(doc.message);
    if (doc.issues !== undefined) {
      if (!Array.isArray(doc.issues) || doc.issues.length !== row.issues.length) throw Error('请按顺序回复每个问题');
      let from = base;
      result.issues = doc.issues.map(({ no, version, message }, i) => {
        if (no !== i + 1) throw Error(`第 ${i+1} 条应回复问题 ${i+1}`);
        if (version !== undefined && !(version === from && from !== base)) {
          checkVersion(dir, review, row, from, version, no);
          from = version;
        }
        return { no, version, message: text(message) };
      });
    }
  }
  return result;
}
export async function respond(ctx, type, id, doc) {
  if (ctx.placeDir) return (await import('./placeflow.js')).placeRespond(ctx, type, id, doc);
  return transaction(ctx, review => queue(ctx.dir).write((rows, append) => {
    const row = rows.find(r => r.id === id);
    if (!row || !['taken','reply','ask'].includes(row.status)) throw Error('消息不存在、尚未领取或用户已经决定');
    append({ type, id, response: normalize(ctx.reviewDir, review, row, type, doc) });
  }));
}
export function latest(rows, { id, token }) {
  const row = rows.find(r => r.id === id);
  if (!row?.response || row.response.token !== token) throw Error('消息不存在或回复已更新，请重新查看');
  return row;
}
export function choice({ response }, no) {
  const options = response.options || response.issues || [];
  if (!Number.isInteger(no) || no < 1 || no > options.length) throw Error('请选择有效的问题或方案');
  return options[no-1];
}
export function comparison(ctx, body) {
  const row = latest(queue(ctx.dir).list(), body);
  const { version } = choice(row, body.no);
  if (!version) throw Error('这一步没有版本');
  return difference(ctx.reviewDir, row.board.version, version, true);
}
// 两种看板共用一条决定事件。先校验，再采用，最后从采用后的板子恢复选区。
export function decideReply(ctx, rows, append, body, { adopt, redo, followup, afterSend }) {
  const { id, action, no } = body;
  const row = latest(rows, body), ask = row.response.type === 'ask';
  if (row.decision && !(row.decision.partial && action === 'feedback')) throw Error('已经决定，请刷新');
  const refine = action === 'refine';
  let decision, comment, next;
  if (ask ? action === 'choose' : action === 'adopt' || refine) {
    if (refine) comment = text(body.text, 500);
    const { name, version } = choice(row, no);
    if (!ask && !version) throw Error('这一步没有版本');
    // 同一个快照同时解决几题时，不把已随之采用的问题误报为退回。
    let through = no;
    while (!ask && row.response.issues[through]?.version === version) through++;
    if (version) {
      const original = row.issues.slice(0, ask ? undefined : through).map(i => i.text);
      const reason = [...original, row.comment].filter(Boolean).join('；');
      const blocked = adopt(row, version, ask ? null : through, reason);
      if (blocked) return blocked;
    }
    const partial = !ask && through < row.issues.length;
    const label = ask ? `选择了「${name}」` : `采用到问题 ${through}`;
    const rest = partial ? '，没要问题 ' + row.issues.slice(through).map(i => i.no).join('、') : '';
    const source = ctx.placeDir && !refine ? `摆放历史/${version}` : version;
    decision = { no: through, version, partial: partial && !refine, label: '已' + label,
      summary: `${id}：用户${label}${version ? `（${source}）` : ''}${rest}` };
    if (refine) {
      decision.summary += '，要在这基础上继续改：' + comment;
      decision.label += ' · 已发继续改的要求';
    }
  } else if (['return', 'feedback', 'redo'].includes(action)) {
    const summary = row.decision?.summary || `${id}：用户${ask ? '没有选择任何方案' : '退回了回复'}`;
    decision = { ...row.decision, partial: false, label: row.decision?.label || '已退回', summary };
    if (action !== 'return') {
      if (action === 'redo') {
        const extra = body.text ?? '';
        comment = redo;
        if (typeof extra !== 'string' || extra.trim()) comment += '；用户还说：' + text(extra, 500);
      } else comment = text(body.text, 500);
      decision.summary += '，并说：' + comment;
      decision.label += ' · 已发说明';
    }
  } else throw Error('请选择有效的操作');
  if (comment) {
    const nextId = `r${rows.length + 1}`;
    const { board, pick } = followup(nextId);
    // 只有先前部分采用、现在补发退回说明时才截去前缀。
    const issues = row.issues.slice(row.decision?.no || 0).map((issue, i) => {
      const missing = [];
      const selection = pick({ type: 'restore', missing }, issue.selection);
      return { ...issue, no: i + 1, selection, missing, hotspots: missing.length ? ['原选区有对象已变动：' + missing.join('、')] : [] };
    });
    next = { schema: row.schema, id: nextId, relatedTo: id, feedback: decision.summary, comment, board, image: row.image, issues };
    if (refine) next.kind = 'refine';
    save(path.join(ctx.dir, 'requests', `${nextId}.json`), next);
  }
  append({ type: ask ? 'answer' : 'decision', id, decision, followup: next });
  if (next) afterSend?.(next.id);
  return { decision };
}

export function decide(ctx, body) {
  const { confirmVersion } = body, dir = ctx.reviewDir;
  return transaction(ctx, review => queue(ctx.dir).write((rows, append) => {
    if (confirmVersion !== undefined && (typeof confirmVersion !== 'string' || !Object.hasOwn(review.versions, confirmVersion))) {
      throw Error('确认的版本不存在');
    }
    return decideReply(ctx, rows, append, body, {
      redo: `请在最新版 ${review.current} 上重做`,
      adopt(row, version, through, reason) {
        if (manualHead(dir, review)?.cursor) return { draft: true };
        const current = review.current;
        if (current !== row.board.version && current !== confirmVersion) {
          return { current, conflict: difference(dir, current, version).summary };
        }
        normalize(dir, review, row, row.response.type, row.response);
        review = reviewPick({ dir, version, reason: `用户在网页上采用：${reason}`,
          webDecision: { maxUnconnected: loadVersionMetrics(dir, row.board.version).connectivity.unconnected.length } }).review;
      },
      afterSend: id => reopen(ctx, review, id),
      followup() {
        const version = review.current, { routesHash, boardHash } = review.versions[version];
        const pick = makePicker(loadVersionDesign(dir, version), loadVersionGeometry(dir, version));
        return { board: { version, routesHash, boardHash }, pick };
      }
    });
  }));
}
