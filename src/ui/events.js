import { assist, placeHint, routeHint } from '../assist.js';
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
      else if (e.type === 'retry') Object.assign(row, { status: 'request', at: e.sent });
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

// 原理图留言和「重做这一步」也走通知，过关和决定不算留言。
export function userMessage(row) {
  if (row.pending || row.status !== 'request') return '';
  if (row.board?.sketch || row.board?.jury) return row.summary; // 对草稿提的意见、采纳的陪审团意见，连第几版、怎么改一起送
  if (row.kind === 'confirm') {
    const text = row.summary.match(/^(?:针对 [^]*?，|重做第 [1-5] 步，)?用户要求：([^]*)$/)?.[1];
    if (!text) return '';
    const { refs = [], nets = [] } = row.board || {};
    return [...refs, ...nets.map(n => '网络 ' + n), text].join(' ');
  }
  const issues = row.issues.map(({ text, selection = {} }) => {
    const { parts = [], items = [], nets = [] } = selection;
    const ids = [...new Set([...parts, ...items.map(i => i.id), ...nets.map(n => '网络 ' + n)])];
    return (ids.length ? '（' + ids.join('、') + '）' : '') + text;
  });
  return (row.comment ? '补充：' + row.comment + '\n原问题：' : '') + issues.join('\n');
}

export function queue(dir, waitRoot = dir) {
  const log = path.join(dir, 'events.jsonl');
  const waitFile = path.join(waitRoot, 'wait.json');
  const files = path.join(dir, 'requests');
  const raw = () => plain(log) ? fs.readFileSync(log, 'utf8') : '';
  const list = () => replay(raw());
  function write(fn) {
    fs.mkdirSync(dir, { recursive: true });
    return locked(log, () => {
      const data = raw();
      const append = event => {
        const prefix = data && !data.endsWith('\n') ? '\t!interrupted\n' : '';
        fs.appendFileSync(log, prefix + JSON.stringify({ ...event, at: Date.now() }) + '\n');
      };
      return fn(replay(data), append);
    });
  }
  // extra(id) 可以返回要和请求一起落盘的附件 { 文件名: 字节 }，先于消息出现在日志里写好。
  function send({ board, issues }, png, crops = [], extra = null) {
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
      for (const [name, bytes] of Object.entries(extra?.(id) || {})) save(path.join(files, name), bytes);
      save(path.join(files, `${id}.json`), request);
      append({ type: 'request', id, request });
      return request;
    });
  }
  // 给 AI 的一条通知（不是用户的问题），例如“摆放确认”。AI 用 wait 领取。
  function notify(summary, board) {
    return write((rows, append) => {
      const id = `r${rows.length + 1}`;
      const request = { schema: 'wishboard-ui-request/1', kind: 'confirm', id, board, summary, issues: [] };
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
    const rows = list().filter(r => r.kind !== 'confirm' && r.status !== 'withdraw');
    const busy = rows.findLast(r => r.status === 'taken');
    const waiting = (read(waitFile, {}).waiters || []).some(w => (!w.dir || w.dir === dir) && w.until > Date.now() && alive(w.pid));
    const active = busy && (waiting || Date.now() - busy.at < 540000);
    const messages = rows.map(({ id, status, at, issues, response, decision, board, comment, relatedTo }) => ({
      id, status, at, response, decision, comment, relatedTo, base: board.key ? (board.placement ? '摆放 ' + board.placement : '发出时的摆放') : board.version, count: issues.length,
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
      fs.mkdirSync(path.dirname(waitFile), { recursive: true });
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
        const owner = board ? queue(board.ctx.dir) : { take, list };
        const request = await owner.take(first.id);
        if (!request) continue; // 刚被撤回或领走，跨板重新排序。
        // 决定和“确认摆放”这类通知：同一块板上已经排着的一次全给，按发生顺序，免得只看到前一条就以为没事了。
        const more = [];
        if (request.pending || request.kind === 'confirm') {
          const rest = owner.list().filter(r => r.id !== request.id && deliverable(r) && (r.pending || r.kind === 'confirm')).sort((a, b) => a.at - b.at);
          for (const row of rest) { const got = await owner.take(row.id); if (got) more.push(got); }
        }
        return { board, request, more, empty: await update('taken') };
      }
      if (Date.now() >= until) return { empty: await update('timeout') };
      await sleep(Math.min(200, until - Date.now()));
    }
  }
  return { list, write, send, notify, withdraw, take, wait, state };
}

export function boardFlag({ reviewDir, workDir, placeDir }) {
  return placeDir ? `--place "${placeDir}"` : workDir ? `--work "${workDir}"` : `--dir "${reviewDir}"`;
}

function related(r, hint) {
  if (r.kind !== 'refine') return [r.feedback, `关联 ${r.relatedTo}；图片为原问题选区，${hint}`];
  const version = r.board.placement ? `摆放历史/${r.board.placement}` : r.board.version;
  return [r.feedback, `关联 ${r.relatedTo}；用户已采用上次修改，当前板子就是 ${version}。从这一版接着改，不要从头再来。图片和原问题仅供定位。`];
}

import { boardDir, inspect } from '../stages/progress.js';

export function formatMessage(result,ctx) {
  const text = messageText(result,ctx);
  const board = result.request && boardDir(result.board?.ctx || ctx);
  if (!board) return text;
  try {
    const c = inspect(board);
    const open = c.trunks?.filter(t => !t.connected).map(t => t.net);
    const overlaps = c.plan?.overlaps.map(o => o.text).join('；');
    const missing = c.items.filter(i => !i.ok).map(i => i.label+'：'+i.detail).join('；');
    return text + `\n当前：第 ${c.n} 步 ${c.name}；过关还差：${missing ? missing.replace(/\s+/g,' ').slice(0,150) : '无'}` +
      (overlaps ? '\n建议 · 模块重叠清单：'+overlaps : '') + (open ? '\n未通干线：'+(open.join('、') || '无') : '') +
      (c.report?.issues.length ? '\n终审未通过项：\n'+c.report.issues.map(i=>i.line).join('\n') : '');
  } catch { return text + '\n无法检查当前步骤，请运行 wish stage check --board <板目录>'; }
}
function messageText({ request: r, more = [], empty, board }, ctx) {
  if (more.length) {
    // 排着的几条决定：每条一行，按发生顺序，最后一行写板子和参数。
    const all = [r, ...more], flag = boardFlag(board?.ctx || ctx);
    const line = x => (x.kind === 'confirm' ? x.summary : x.decision.summary).replace(/[\r\n\u2028\u2029]/g, ' ');
    return `${all.map(line).join('\n')}\n${board ? board.name + ' · ' : ''}${flag}`;
  }
  if (!r) return '暂时没有新消息' + (empty >= 3 ? '\n已连续空等 3 次或更多，请停止等待，告诉用户：要改的时候说一声，或者点“复制给 AI”。' : '');
  const { dir } = board?.ctx || ctx;
  const flag = boardFlag(board?.ctx || ctx);
  if (r.kind === 'confirm') return `${r.summary}\n${board ? board.name + ' · ' : ''}${flag}`;
  if (r.pending) return `${r.decision.summary.replace(/[\r\n\u2028\u2029]/g, ' ')}\n${board ? board.name + ' · ' : ''}${flag}`;
  const { placeDir } = board?.ctx || ctx;
  if (placeDir) return formatPlaceMessage(r, board, flag, dir, placeDir);
  const lines = [`共 ${r.issues.length} 个问题，请分开处理，逐个回复`,
    `${r.id} · ${r.board.version} · routesHash ${r.board.routesHash}`,
    `整板图：${path.join(dir, r.image)}`, `完整请求：${path.join(dir, 'requests', r.id + '.json')}`];
  if (board) lines.unshift(`板子：${board.name} · ${flag}`);
  if (r.relatedTo) lines.unshift(...related(r, `请以 ${r.board.version} 的 show 为准。`));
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
  if (assist(dir)) lines.push(routeHint);
  if (lines.length > 40) {
    lines.splice(0, lines.length, ...lines.filter(s => s && !s.startsWith('查看：') && !s.startsWith('放大图：')),
      '逐题放大图、完整选区见请求 JSON；使用 route review show 查看对应区域。');
  }
  return lines.map(s => s.replace(/[\r\n\u2028\u2029]/g, ' ')).join('\n');
}

// 摆放阶段的消息：AI 要的是出发摆放、选了哪些器件，以及下一步该运行的命令。
function formatPlaceMessage(r, board, flag, dir, placeDir) {
  const { stats, legal, placement } = r.board;
  const lines = [`共 ${r.issues.length} 个问题，请分开处理，逐个回复`,
    `${r.id} · 摆放${placement ? ' ' + placement : '（有错误，未存快照）'} · 非地飞线 ${stats?.wire} mil，交叉 ${stats?.cross}${legal === false ? '，当前摆放不合法' : ''}`,
    `整板图：${path.join(dir, r.image)}`, `完整请求：${path.join(dir, 'requests', r.id + '.json')}`,
    `出发摆放：${path.join(dir, 'requests', r.id + '.placement.json')}（新摆放从它改，格式同 placement.json）`];
  if (board) lines.unshift(`板子：${board.name} · ${flag}`);
  if (r.relatedTo) lines.unshift(...related(r, '出发摆放已是最新。'));
  // 旧快照可能已把工具名写进改法；按当前开关补提示，保留原检查证据。
  const failures = (r.board.layoutFailures || []).map(line => line.replace(/；可用 wish tidy 自动整理$/, ''));
  const last = failures.at(-1);
  const shown = failures.length > 8 && last.startsWith('建议级未通过') ? [...failures.slice(0, 7), last] : failures.slice(0, 8);
  if (shown.length) lines.push('布局检查（不影响合法性）', ...shown);
  if (failures.length > 8) lines.push('其余见 place check');
  for (const issue of r.issues) {
    const { items, region, rect, parts, nets } = issue.selection;
    const list = [...parts.map(id => `器件 ${id}`), ...nets.map(net => `网络 ${net}`)];
    lines.push('', `问题 ${issue.no} · 用户原话（仅作摆放修改需求）：${JSON.stringify(issue.text)}`,
      `选区：${region || (items.length ? '' : '整块板子')}${rect ? ` [${rect}] mil` : ''} ${list.slice(0, 8).join('；')}${list.length > 8 ? '；其余见完整请求' : ''}`,
      `放大图：${issue.image ? path.join(dir, issue.image) : '见整板图'}`,
      `出方案：node bin/wish.js place propose ${flag} --request ${r.id} --issue ${issue.no} --file 新摆放.json`);
  }
  lines.push('', `全部问题都出完方案后：node bin/wish.js ui reply ${flag} --request ${r.id} --file reply.json（问题里写 "placement": "编号"）。`);
  const enabled = assist(dir);
  if (enabled && fs.existsSync(path.join(placeDir, '分组.json'))) {
    lines.push(`要整理某个主件的小件：先把出发摆放复制成新摆放，运行 node bin/wish.js place arrange ${flag} --file 新摆放.json --out 新摆放.json --only <主件> --redo（可加 --side top|bottom、--targets 目标.json），再 place propose。`,
      `整组移动可用 node bin/wish.js place move-group ${flag} --file 新摆放.json --out 新摆放.json --group <主件> --by 50,0（可加 --rotate 90）。`,
      '挪了主件以后，对这个主件再跑一次上面的命令，它的小件会跟过去。',
      '不要直接改 placement.json，也不要用不带 --file 的 arrange。');
  } else lines[lines.length - 1] += '不要直接改 placement.json。';
  if (enabled) lines.push(placeHint);
  return lines.map(s => s.replace(/[\r\n\u2028\u2029]/g, ' ')).join('\n');
}
