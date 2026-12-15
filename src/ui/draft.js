import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { read, save } from './events.js';
import { displaySelection, nearby } from './selection.js';

function image(data) {
  const png = Buffer.from(typeof data === 'string' ? data : '', 'base64');
  if (png.length > 1.5 * 1024 ** 2) throw Error('每张图片不能超过 1.5 MB');
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.readUInt32BE(16) > 4096 || png.readUInt32BE(20) > 4096) throw Error('需要选区图片');
  return png;
}
const nonempty = i => i.text.trim() || i.selection.bounds || i.missing.length;

// 每块板一个草稿。每次写入换修订号，旧标签页不能覆盖新编辑或发出别人的选区。
export function draftFor(dir, model) {
  const file = path.join(dir, 'draft.json');
  const blank = () => ({ text: '', selection: model.pick({ type: 'clear' }), missing: [] });
  const restore = ({ text, selection, missing = [] }) => {
    const next = model.pick({ type: 'restore', missing }, selection);
    return { text, selection: next, missing };
  };
  const saved = read(file);
  let issues = saved ? saved.issues.map(restore) : [blank()];
  let active = saved?.active ?? 0, revision = randomUUID();
  function view() {
    return { revision, active, issues: issues.map(({ text, selection, missing }) => ({ text, selection: displaySelection(selection), missing })) };
  }
  function persist(next, index) {
    save(file, { issues: next, active: index });
    issues = next; active = index; revision = randomUUID();
    return view();
  }
  function edit(action) {
    const { type, index, text } = action;
    const next = issues.slice();
    if (type === 'add') {
      if (next.length >= 10) throw Error('一次最多 10 个问题');
      return persist([...next, blank()], next.length);
    }
    if (type === 'activate' || type === 'delete') {
      if (!Number.isInteger(index) || !next[index]) throw Error('问题不存在');
      if (type === 'activate') return persist(next, index);
      next.splice(index, 1);
      return persist(next.length ? next : [blank()], index < active ? active - 1 : Math.max(0, Math.min(active, next.length - 1)));
    }
    if (type === 'text') {
      if (typeof text !== 'string' || [...text].length > 500) throw Error('每个问题最多 500 字');
      next[active] = { ...next[active], text };
    } else {
      if (type === 'restore') throw Error('选择操作无效');
      const issue = next[active];
      const selection = type === 'confirm' ? issue.selection : model.pick(action, issue.selection);
      next[active] = { ...issue, selection };
      if (type === 'clear' || type === 'confirm') next[active].missing = [];
    }
    return persist(next, active);
  }
  async function submit(body, messages) {
    const rows = issues.filter(nonempty);
    for (const [index, i] of issues.entries()) {
      if (i.missing.length) throw Error(`问题 ${index + 1} 有对象已变动，请重新确认选区`);
      if (nonempty(i) && !i.text.trim()) throw Error(`问题 ${index + 1} 还没写要求`);
    }
    if (!Array.isArray(body.crops) || body.crops.length !== rows.length) throw Error('放大图数量不对');
    const crops = rows.map((i, n) => i.selection.bounds ? image(body.crops[n]) : null);
    const request = await messages.send({ board: model.board, issues: rows.map(({ text, selection }) => {
      const { items, nets, parts, region, rect } = selection;
      return { text, selection: { items, nets, parts, region, rect }, hotspots: nearby(model.hotspots, selection) };
    }) }, image(body.png), crops);
    return { id: request.id, draft: persist([blank()], 0) };
  }
  async function withdraw(request, messages) {
    const kept = issues.filter(nonempty);
    if (kept.length + request.issues.length > 10) throw Error('撤回后会超过 10 个问题，请先处理当前草稿');
    const next = [...request.issues.map(restore), ...kept];
    await messages.withdraw(request.id);
    return persist(next, 0);
  }
  return { view, edit, submit, withdraw, get revision() { return revision; } };
}
