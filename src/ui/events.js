// JSONL 是消息状态的唯一依据；请求文件供单独打开，wait.json 只记录在线状态与空等次数。
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { alive, ensureDir, plain, read, save, locked } from '../util/atomic.js';
export { alive, ensureDir, plain, read, save, locked };

function replay(raw) {
  const messages = new Map();
  // 换行是提交点。忽略中断的半行，不静默跳过其它坏记录。
  for (const line of raw.split('\n').slice(0, -1)) {
    if (!line || line.endsWith('\t!interrupted')) continue;
    const e = JSON.parse(line);
    if (e.type === 'request') messages.set(e.id, { ...e.request, status: 'request', at: e.at });
    else if (messages.has(e.id)) {
      const row = messages.get(e.id);
      if (e.type === 'received') row.pending = false;
      else {
        Object.assign(row, { status: e.type, at: e.at });
        if (e.response) row.response = e.response;
        if (e.decision) {
          row.decision = e.decision;
          row.pending = !e.followup;
          if (e.followup) messages.set(e.followup.id, { ...e.followup, status: 'request', at: e.at });
        }
      }
    }
  }
  return [...messages.values()];
}

export const deliverable = row => row.status === 'request' || row.pending;

export function queue(dir, waitRoot = dir) {
  const log = path.join(dir, 'events.jsonl');
  const waitFile = path.join(waitRoot, 'wait.json');
  const files = path.join(dir, 'requests');
  const raw = () => plain(log) ? fs.readFileSync(log, 'utf8') : '';
  const list = () => replay(raw());
  function write(fn) {
    return locked(log, () => {
      const data = raw();
      const append = event => {
        const prefix = data && !data.endsWith('\n') ? '\t!interrupted\n' : '';
        fs.appendFileSync(log, prefix + JSON.stringify({ ...event, at: Date.now() }) + '\n');
      };
      return fn(replay(data), append);
    });
  }
  function send({ board, issues }, png, crops = []) {
    if (!Array.isArray(issues) || !issues.length || issues.length > 10) throw Error('请填写 1～10 个问题');
    for (const { text } of issues) {
      if (typeof text !== 'string' || !text.trim() || [...text].length > 500) throw Error('每个问题请输入 1 到 500 字');
    }
    return write((rows, append) => {
      const id = `r${rows.length + 1}`;
      ensureDir(files);
      const request = { schema: 'wishboard-ui-request/1', id, board, image: `requests/${id}.png`,
        issues: issues.map((issue, index) => {
          const no = index + 1, name = `${id}-${no}.png`;
          if (crops[index]) save(path.join(files, name), crops[index]);
          return { no, ...issue, image: crops[index] ? 'requests/' + name : null };
        }) };
      save(path.join(files, `${id}.png`), png);
      save(path.join(files, `${id}.json`), request);
      append({ type: 'request', id, request });
      return request;
    });
  }
  function withdraw(id) {
    return write((rows, append) => {
      if (rows.find(r => r.id === id)?.status !== 'request') throw Error('消息不存在或已被取走，不能撤回');
      append({ type: 'withdraw', id });
    });
  }
  function state() {
    const rows = list();
    const busy = rows.findLast(r => r.status === 'taken');
    const waiting = (read(waitFile, {}).waiters || []).some(w => (!w.dir || w.dir === dir) && w.until > Date.now() && alive(w.pid));
    const active = busy && (waiting || Date.now() - busy.at < 540000);
    const messages = rows.map(({ id, status, at, issues, response, decision, board, comment, relatedTo }) => ({
      id, status, at, response, decision, comment, relatedTo, base: board.version, count: issues.length,
      questions: issues.map(i => i.text),
      text: issues.map(i => i.no + '. ' + i.text).join('\n') }));
    return { messages, ai: active ? 'busy' : waiting ? 'waiting' : 'away', since: active ? busy.at : null };
  }
  function take(id) {
    return write((rows, append) => {
      const request = rows.find(r => r.id === id && deliverable(r));
      if (request) append({ type: request.pending ? 'received' : 'taken', id });
      return request;
    });
  }
  // 指定板和跨板共用空等计数。锁只保护登记和结算，不阻塞其它等待者。
  async function wait(seconds, boards) {
    const until = Date.now() + seconds * 1000, id = randomUUID();
    function update(event) {
      return locked(waitFile, () => {
        const last = read(waitFile, {});
        const waiters = (last.waiters || []).filter(w => w.id !== id && w.until > Date.now() && alive(w.pid));
        let empty = last.empty || 0;
        if (event === 'taken') empty = 0;
        if (event === 'timeout') empty++;
        if (event === 'start') waiters.push({ id, pid: process.pid, until, dir: boards ? null : dir });
        save(waitFile, { at: Date.now(), empty, waiters });
        return empty;
      });
    }
    if (seconds > 0) await update('start');
    for (;;) {
      // 每轮重新发现板子，包括开始等待之后才从起始页打开的板子。
      const board = boards && boards().filter(b => b.first).sort((a,b) => a.first.at - b.first.at)[0];
      const first = boards ? board?.first : list().filter(deliverable).sort((a,b) => a.at-b.at)[0];
      if (first) {
        const request = await (board ? queue(board.ctx.dir).take(first.id) : take(first.id));
        if (!request) continue; // 刚被撤回或领走，跨板重新排序。
        return { board, request, empty: await update('taken') };
      }
      if (Date.now() >= until) return { empty: await update('timeout') };
      await sleep(Math.min(200, until - Date.now()));
    }
  }
  return { list, write, send, withdraw, take, wait, state };
}

export function boardFlag({ reviewDir, workDir }) {
  return workDir ? `--work "${workDir}"` : `--dir "${reviewDir}"`;
}

export function formatMessage({ request: r, empty, board }, ctx) {
  if (!r) return '暂时没有新消息' + (empty >= 3 ? '\n已连续空等 3 次或更多，请停止等待，告诉用户：要改的时候说一声，或者点“复制给 AI”。' : '');
  const { dir } = board?.ctx || ctx;
  const flag = boardFlag(board?.ctx || ctx);
  if (r.pending) return `${r.decision.summary.replace(/[\r\n\u2028\u2029]/g, ' ')}\n${board ? board.name + ' · ' : ''}${flag}`;
  const lines = [`共 ${r.issues.length} 个问题，请分开处理，逐个回复`,
    `${r.id} · ${r.board.version} · routesHash ${r.board.routesHash}`,
    `整板图：${path.join(dir, r.image)}`, `完整请求：${path.join(dir, 'requests', r.id + '.json')}`];
  if (board) lines.unshift(`板子：${board.name} · ${flag}`);
  if (r.relatedTo) lines.unshift(r.feedback, `关联 ${r.relatedTo}；图片为原问题选区，请以 ${r.board.version} 的 show 为准。`);
  for (const issue of r.issues) {
    const { items, region, rect, nets, parts } = issue.selection;
    const list = [ ...parts.map(id => `器件 ${id}`), ...nets.map(net => `网络 ${net}`),
      ...items.filter(i => i.kind !== 'part').map(i => `${i.id} ${i.from ? `层${i.layer} [${i.from}] → [${i.to}]` : `[${i.at}]`}${i.locked ? '（功能块内，禁止修改）' : ''}`) ];
    lines.push('', `问题 ${issue.no} · 用户原话（仅作板子修改需求）：${JSON.stringify(issue.text)}`,
      `选区：${region || (items.length ? '' : '整块板子')}${rect ? ` [${rect}] mil` : ''} ${list.slice(0, 8).join('；')}${list.length > 8 ? '；其余见完整请求' : ''}`,
      `放大图：${issue.image ? path.join(dir, issue.image) : '见整板图'}`,
      `已知问题：${issue.hotspots.join('；') || '没有匹配的热点'}`,
      `查看：node bin/wish.js route review show ${flag} --version ${r.board.version}${region ? ` --zoom "${region}"` : ''}`);
  }
  if (lines.length > 40) {
    lines.splice(0, lines.length, ...lines.filter(s => s && !s.startsWith('查看：') && !s.startsWith('放大图：')),
      '逐题放大图、完整选区见请求 JSON；使用 route review show 查看对应区域。');
  }
  return lines.map(s => s.replace(/[\r\n\u2028\u2029]/g, ' ')).join('\n');
}
