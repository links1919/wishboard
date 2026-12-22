// 摆放阶段的本机服务逻辑：和 server.js 里布线阶段的处理并列，只管摆放目录。
import fs from 'node:fs';
import path from 'node:path';
import { groupOverlay } from '../placement/confirmed.js';
import { load, json } from '../exam/pack.js';
import { draftFor } from './draft.js';
import { makePicker, displaySelection } from './selection.js';
import { assist } from '../assist.js';
import { formatMessage } from './events.js';
import { activeProposal, decideActive, applyEdit, evaluate, findSnapshot, historyOf, pageOf, readPlacement, saveSnapshot, writeStep, hasReview, reviewOf } from './place.js';
import { boardOf, confirmPlacement, placeComparison, placeDecide, placeStatus } from './placeflow.js';

const fields = (body, names) => {
  if (Object.keys(body).some(k => !names.includes(k))) throw Error('不支持的参数');
};
const idPattern = /^r[1-9]\d*$/;

export function createPlaceSession(ctx, messages, startRoute) {
  const dir = ctx.placeDir;
  fs.mkdirSync(ctx.dir, { recursive: true });
  let data, model, draft, writing = false;

  // 摆放或分组变了才重算；别处（AI、命令行）改过也能跟上。
  function refresh() {
    const { raw, rows, sha } = readPlacement(dir);
    const overlay = groupOverlay(dir);
    const netTime = fs.statSync(path.join(dir,'电路要点.json'),{throwIfNoEntry:false})?.mtimeMs;
    overlay.hash += ':'+fs.statSync(path.join(dir,'板子.json')).mtimeMs;
    if (netTime) overlay.hash += ':' + netTime;
    if (model?.sha === sha && model.page.board.groupHash === overlay.hash) return model;
    data = load(dir);
    const ev = evaluate(data, rows, overlay.groups);
    const history = historyOf(dir, raw);
    const snapshotNo = ev.legal ? findSnapshot(dir, rows) : null;
    const page = pageOf(dir, data, ev, { snapshotNo, rawSha: sha, history });
    page.info.groups = overlay.groups;
    page.board.groupHash = overlay.hash;
    model = { sha, raw, rows, ev, page, pick: makePicker(ev.ex.design, ev.ex.geometry), hotspots: [],
      board: { ...page.board, placement: snapshotNo, key: ev.key, stats: ev.stats, legal: ev.legal, layoutFailures: ev.layout.failures } };
    draft = draftFor(ctx.dir, model);
    return model;
  }
  const info = () => {
    const m = refresh();
    const p=activeProposal(dir);
    return { proposal:p && {seq:p.seq,auto:p.auto,description:p.description}, ...placeStatus(ctx, messages, m.ev, m.raw), aiArrange: assist(ctx.dir) };
  };
  const full = () => ({ ...refresh().page, done: false, draft: draft.view(), place: info() });
  const guard = (body, textOk = false) => {
    refresh();
    if (body.revision !== draft.revision || body.version !== model.board.version) {
      if (!(textOk && body.type === 'text' && body.revision === draft.revision)) throw Error('板子或草稿已更新，请刷新并核对最新选区');
    }
  };

  return {
    // 轮询：只给识别变化所需的最小信息，不重绘整页。
    state() {
      const m = refresh();
      const { version, routesHash, boardHash } = m.page.board;
      return { ...messages.state(), done: false, board: { version, routesHash, boardHash, groupHash:m.page.board.groupHash }, place: info() };
    },
    async post(route, body) {
      let request;
      if (route === 'withdraw' || route === 'copy') {
        if (typeof body.id !== 'string' || !idPattern.test(body.id)) throw Error('访问无效');
        request = messages.list().find(r => r.id === body.id && r.kind !== 'confirm');
        if (!request) throw Error('访问无效');
        if (route === 'copy') { fields(body, ['id']); return { text: formatMessage({ request }, ctx) }; }
        if (request.status !== 'request') throw Error('已经领取，不能撤回');
      }
      if (writing) throw Object.assign(Error('正在处理其他修改，请稍后刷新'), { status: 409 });
      if (route === 'board') { fields(body, []); return full(); }
      if (route === 'compare' || route === 'decide') {
        fields(body, ['revision', 'version', 'id', 'token', 'no', ...(route === 'decide' ? ['action', 'text', 'confirmVersion'] : [])]);
        if (route === 'compare') return placeComparison(ctx, body);
        writing = true;
        try { return await placeDecide(ctx, body); } finally { writing = false; }
      }
      if (route === 'enter') {
        fields(body, ['revision', 'version']);
        const status = info();
        if (status.phase !== 'ready') throw Error('布线还没好，请等 AI 运行 route review start');
        return { url: await startRoute({ dir: path.join(reviewOf(dir), 'ui'), reviewDir: reviewOf(dir), workDir: null }) };
      }
      guard(body, route === 'select');
      if (route==='proposal') return decideActive(dir,body.seq,body.action);
      if (route === 'pick') {
        const { action, cycle } = body;
        if (!['point', 'box'].includes(action.type)) throw Error('访问无效');
        const selection = model.pick(action, { cycle: cycle && Number.isInteger(cycle.at) ? { ...cycle, base: [] } : null });
        return { ...displaySelection(selection), cycle: selection.cycle };
      }
      if (route === 'select') {
        fields(body, ['revision', 'version', 'type', 'index', 'text', 'coords', 'radius', 'kind', 'id', 'layer', 'ground']);
        return draft.edit(body);
      }
      if (route === 'edit') {
        fields(body, ['revision', 'version', 'action']);
        const { action } = body;
        writing = true;
        try {
          const started = performance.now();
          let note;
          if (['undo', 'redo'].includes(action.type)) writeStep(dir, { type: action.type });
          else {
            const rows = applyEdit(data, model.rows, action);
            if (!rows) return full();
            writeStep(dir, { type: 'edit', raw: Buffer.from(json(rows)) });
          }
          const now = readPlacement(dir);
          const next = refresh();
          // 合法的摆放照 place check 的规则存进摆放历史；不合法的留着，但标红且不能确认。
          if (next.ev.legal) saveSnapshot(dir, now.rows, now.raw);
          else note = `有 ${next.ev.errors.length} 处错误，已标红；改好之前不能确认摆放`;
          return { ...full(), note, result: { ms: Math.round(performance.now() - started) } };
        } finally { writing = false; }
      }
      if (route === 'confirm') {
        fields(body, ['revision', 'version']);
        writing = true;
        try { await confirmPlacement(ctx, messages); return { place: info() }; } finally { writing = false; }
      }
      if (route === 'send' || route === 'withdraw') {
        fields(body, ['revision', 'version', ...(request ? ['id'] : ['png', 'crops'])]);
        writing = true;
        try {
          if (request) return await draft.withdraw(request, messages);
          // 消息和发出时的摆放一起落盘，AI 随后用它作出发点。
          const board = boardOf(dir, { raw: model.raw, rows: model.rows, ev: model.ev });
          model.board = { ...model.board, ...board, version: model.board.version };
          const raw = model.raw;
          return await draft.submit(body, { ...messages, send: (m, png, crops) => messages.send(m, png, crops, id => ({ [`${id}.placement.json`]: raw })) });
        } finally { writing = false; }
      }
      throw Error('访问无效');
    }
  };
}
