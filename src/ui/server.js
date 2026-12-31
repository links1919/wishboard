import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { renderRouteSvg, layerStack } from '../route/preview.js';
import { Worker } from 'node:worker_threads';
import { openChanges, change, exportBoard } from './changes.js';
import { draw } from './pcb.js';
import { draftFor } from './draft.js';
import { AI, loggedIn, program, root } from './ai-process.js';
import { execFile } from 'node:child_process';
import { savedAI, saveAI, current, home, library, thumbnail, openBoard, importBoard, newSheet, schCtx, uploadLimit } from './library.js';
import { startService } from './cli.js';
import { makePicker, displaySelection } from './selection.js';
import { assist } from '../assist.js';
import { read, plain, queue, formatMessage } from './events.js';

import { loadReviewState, reviewDone, manualHead } from '../route/review.js';
import { comparison, decide, submitRequest } from './responses.js';
import { createPlaceSession } from './placeui.js';

import { live, note, saidLog, saveSaid } from './live.js';
import { placeName } from './place.js';
import { boardDir, progress } from '../stages/progress.js';
import { stages } from './stages.js';
import { createSchSession } from './sch.js';
import { createSketches, sketchRoot } from './sketches.js';
import { createJury } from './jury.js';
import { hasSheet, stateOf } from '../sch/workspace.js';
const assets = new Map([['', 'text/html'], ['live.js','text/javascript'], ['sch.js','text/javascript'], ['stages.js', 'text/javascript'], ['app.js', 'text/javascript'], ['compare.js', 'text/javascript'], ['sketches.js', 'text/javascript'], ['jury.js', 'text/javascript'], ['editor.js', 'text/javascript'], ['home.js', 'text/javascript'], ['app.css', 'text/css'], ['icon.svg', 'image/svg+xml']]);
const secret = () => randomBytes(24).toString('hex');
const idPattern = /^r[1-9]\d*$/;
const maxBytes = 65536, sendLimit = 8 * 1024 ** 2;

function snapshot(board, pcb) {
  const { design, geometry, info, status } = pcb;
  const margin = 56;
  const { svg } = renderRouteSvg({ design, geometry, interactive: true, scale: 1, margin });
  const worker = status.dirty ? null : new Worker(new URL('./hotspots.js', import.meta.url), { workerData: { design, geometry }, execArgv: [] });
  const layers = layerStack(design);
  const model = { board, pcb, worker, pick: makePicker(design, geometry), hotspots: null,
    page: { work: !!pcb.base.work, board, info, status, name: design.name || '未命名板', svg, margin, width: design.board.width, height: design.board.height, ...(layers && { layers }) } };
  worker?.once('message', data => { model.hotspots = data; });
  worker?.once('error', () => { model.hotspots = []; });
  return model;
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) throw Error('文件或消息过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function jsonBody(req, limit) {
  if (req.headers['content-type'] !== 'application/json') throw Error('仅接受 JSON');
  const body = JSON.parse((await readBody(req, limit)).toString());
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('无效请求');
  return body;
}

// 查一遍要几秒，放在另一个进程里，看板照常响应。
const checking = new Map();
function selfCheck(only) {
  if (!checking.has(only)) checking.set(only, new Promise((resolve, reject) => execFile(process.execPath, [path.join(root, 'bin/wish.js'), 'doctor', '--json', '--only', only],
    { windowsHide: true, timeout: 60000, maxBuffer: 1 << 20 }, (e, out) => { try { resolve(JSON.parse(out).items); } catch { reject(Error('没查出来，点「重新检查」再试')); } }))
    .finally(() => checking.delete(only)));
  return checking.get(only);
}
/** 连 AI：body 是窗口里选的，没有就用上次的。先看登录，没登录就不关窗口，直接说怎么办。 */
async function connectAI(ai, body, checked) {
  const { action, ...set } = body.action === 'connect' ? body : savedAI();
  const tool = program(set);
  if (checked && await loggedIn(tool) === false) throw Error(AI[tool.provider].login + '，再点一次');
  ai.control({ ...set, action: 'connect', executable: tool.file });
  saveAI(set);
}

function fields(body, names) {
  if (Object.keys(body).some(k => !names.includes(k))) throw Error('不支持的参数');
}

export async function listen(ctx, { now = Date.now, every = setInterval, runner } = {}) {
  const { dir, reviewDir } = ctx;
  const waitRoot = home();
  const messages = queue(dir, waitRoot);
  const place = ctx.placeDir ? createPlaceSession(ctx, messages, startService) : null;
  const ai = ctx.home ? null : live(ctx, runner, info => jury?.settled(info));
  const boardRoot = boardDir(ctx);
  // 旧目录和示例没有五步进度，也就没有“当前这一步”，不请陪审团。
  const jury = !ctx.home && (ctx.schDir || boardRoot) ? createJury(ctx.schDir || boardRoot, { sheet: !!ctx.schDir, ai, runner }) : null;
  const sch = ctx.schDir ? createSchSession(ctx, messages, ai, startService, to => queue(to.dir, waitRoot)) : null;
  // 原理图改动带到板子后，摆放和布线整套换新，旧页面不能再写。
  const revisions = () => boardRoot ? fs.readdirSync(boardRoot).filter(n => /^改图前-\d+$/.test(n)).length : 0;
  const born = revisions();
  // AI 的草稿：有人在看或 AI 在做时，每两秒认一次板目录里的新版本。
  const sketchDir = sketchRoot(ctx), sketches = sketchDir && createSketches(sketchDir);
  let polled = 0;
  const looking = sketches && setInterval(() => {
    try { if (revisions() === born && (Date.now() - polled < 10000 || ai.status().busy)) sketches.scan(); }
    catch { /* 目录正在变，下次再看 */ }
  }, 2000);
  looking?.unref();
  const publish = async (route,body,result) => {
    if (route==='send') ai.enqueue(messages,result.id);
    if (route==='decide' && result.decision) ai.enqueue(messages,body.id);
    if (route==='confirm' || route==='stages' && ['pass','back','revise'].includes(body.action)) ai.enqueue(messages);
    if (route==='proposal' && ['accept','reject'].includes(body.action) && ai.status().connected) {
      const row=await messages.notify('用户已'+(body.action==='accept'?'采用':'退回')+'主动方案 '+body.seq+'，仅确认收到。',{});
      ai.enqueue(messages,row.id);
    }
    return result;
  };
  const ticket = secret(), session = secret(), admin = secret();
  let draft, writing = false;
  let armed = true, last = now(), checked = last, origin, model;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type + (type === 'image/png' ? '' : '; charset=utf-8') });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    const used = '<!doctype html><meta charset="utf-8"><title>WishBoard</title><h2>这个链接已经用过了</h2><p>为了安全，每个链接只能打开一次。请双击「打开看板.cmd」，再从最近的板子里点开它。</p>';
    const deny = () => send(403, { error: '访问无效，请重新打开看板' });
    try {
      const post = req.method === 'POST';
      if (`http://${req.headers.host}` !== origin || (req.headers.origin !== undefined || post) && req.headers.origin !== origin
        || (!post && req.method !== 'GET')) return deny();
      const prefix = `/${session}/`;
      const route = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : null;
      const limit = post && ctx.home && route === 'upload' ? uploadLimit : post && !ctx.home && route === 'send' ? sendLimit : maxBytes;
      if (Number(req.headers['content-length']) > limit) return send(413, { error: limit === uploadLimit ? '工程文件不能超过 50 MB' : '请求过大' });
      // start 重用入口网址，每次只兑换一次。刷新与静态资源使用独立的进程会话令牌，不设跨端口 cookie。
      if (!post && armed && req.url === `/open/${ticket}`) {
        armed = false;
        last = now();
        res.writeHead(303, { Location: `/${session}/` });
        return res.end();
      }
      if (!post && req.url === `/open/${ticket}`) return send(403, used, 'text/html');
      const stale = revisions() !== born;
      if (post && req.headers.authorization === `Bearer ${admin}`) {
        if (req.url === '/open' && stale) return send(410, { error: '原理图已改' });
        if (req.url === '/open') { armed = true; last = now(); }
        else if (req.url === '/stop') server.close();
        else if (req.url !== '/ping') return deny();
        return send(200, { url: `${origin}/open/${ticket}` });
      }
      if (route === null) return deny();
      if (stale && route !== 'home' && !assets.has(route)) return route === 'state' ? send(200, { live: ai.status() }) : route === 'stages' ? send(200, { stale: true }) : send(410, { error: '原理图已改，板子换成了新的。请点「返回」，从我的板子里重新打开。' });
      last = now(); // 已通过会话验证，state 轮询也算活动。
      if (!post && assets.has(route)) {
        const file = new URL(`./public/${route || (ctx.home ? 'home.html' : sch ? 'sch.html' : 'index.html')}`, import.meta.url);
        return send(200, fs.readFileSync(file), assets.get(route));
      }
      if (ctx.home) {
        if (!post && route === 'list') return send(200, library());
        if (!post && route.startsWith('thumb/')) return send(200, thumbnail(route.slice(6)), 'image/svg+xml');
        if (!post) return deny();
        let target;
        if (route === 'upload') {
          if (req.headers['content-type'] !== 'application/octet-stream') return deny();
          const name = decodeURIComponent(req.headers['x-filename'] || '');
          const chosen = req.headers['x-board'] && decodeURIComponent(req.headers['x-board']);
          try {
            target = importBoard(name, await readBody(req, limit), chosen && `${name.slice(0, -6)} · ${chosen}`, chosen);
          } catch (e) {
            // 多板工程：把板名交给页面让用户挑，选完带着 X-Board 再传一次。
            if (chosen || !e.boards?.length) throw e;
            return send(200, { boards: e.boards });
          }
        } else if (route === 'new') {
          const body = await jsonBody(req, limit);
          fields(body, ['name', 'wish']);
          target = newSheet(body.name, body.wish);
        } else if (route === 'ai') {
          const body = await jsonBody(req, limit), old = savedAI();
          fields(body, ['provider']);
          if (!Object.hasOwn(AI, body.provider)) throw Error('未知的 AI');
          saveAI({ provider: body.provider, access: old?.access, mode: old?.mode });
          return send(200, {});
        } else if (route === 'open') {
          const body = await jsonBody(req, limit);
          fields(body, ['id', 'restart']);
          target = openBoard(body.id, body.restart);
        } else return deny();
        return send(200, { url: await startService(target) });
      }
      if (!post && ['ready/ai', 'ready/client'].includes(route)) return send(200, { items: await selfCheck(route.slice(6)), saved: savedAI() });
      if (!post && route === 'said') return send(200, saidLog(ai.status().dir));
      if (!post && sketches && route === 'sketches') return send(200, sketches.list());
      if (!post && sketches && /^sketch\/[1-9]\d{0,6}$/.test(route)) {
        const body = await sketches.view(Number(route.slice(7)));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
        return res.end(body);
      }
      if (route === 'state') polled = Date.now();
      if (!post && route === 'state') return send(200, {live:ai.status(), ...(jury && { jury: jury.state() }), ...(sketches && { sketches: sketches.state() }), ...(sch ? { sch: sch.state() } : place ? place.state() : { ...messages.state(), aiArrange: assist(dir), done: loadReviewState(reviewDir).done, board: current(reviewDir) }) });
      if (!post && route.startsWith('image/')) {
        const id = route.slice(6);
        const row = messages.list().find(r => r.id === id);
        if (!idPattern.test(id) || !row || !/^requests\/r[1-9]\d*\.png$/.test(row.image)) return deny();
        const files = path.join(dir, 'requests');
        const file = path.join(dir, row.image);
        if (!fs.lstatSync(files).isDirectory() || !plain(file)) return deny();
        return send(200, fs.readFileSync(file), 'image/png');
      }
      if (!post) return deny();
      const body = await jsonBody(req, limit);
      if (route === 'schematic' && boardRoot) {
        fields(body, []);
        return send(200, { url: await startService(schCtx(boardRoot)) });
      }
      if (route === 'live') {
        // again：用上次的选择连上。新建的板直接开工，出错后从断的地方接着做。
        const again = body.action==='again';
        if (again && !savedAI()) return send(200, { ...ai.status(), first: true });
        if (!again && body.action!=='connect') ai.control(body);
        else {
          await connectAI(ai, body, !runner);
          await ai.begin(messages, again);
          // AI 不在时对草稿提的、从陪审团采纳的意见先存着，连上就送。
          for (const r of messages.list()) if (r.status==='request' && (r.board?.sketch || r.board?.jury)) ai.enqueue(messages,r.id);
        }
        return send(200,ai.status());
      }
      if (route === 'stages') {
        if (body.action==='pass' && (ai.status().busy || ai.status().queued)) throw Error('请等 AI 做完再确认');
        const shown = await publish(route,body,await stages(ctx,messages,body,startService));
        if (boardRoot && shown.p && hasSheet(boardRoot)) {
          const st = stateOf(boardRoot);
          shown.schematic = st && st.当前 !== st.已确认 ? st.当前+' 还没带到板子' : '已确认';
        }
        return send(200, shown);
      }
      if (route === 'activity') return send(200, {});
      if (route === 'sketch' && sketches) {
        fields(body, ['no','refs','text']);
        const { some, words, row, summary } = sketches.message(body);
        const step = boardRoot ? progress(boardRoot).当前 : undefined;
        const sent = await messages.notify(summary, { stage: step, ...row });
        saveSaid(ai.status().dir, step, `（草稿第 ${body.no} 版${some && ' · ' + some}）${words}`, { user: true });
        const { busy } = ai.status();
        ai.enqueue(messages, sent.id);
        return send(200, { id: sent.id, busy: !!busy });
      }
      if (route === 'jury' && jury) {
        fields(body, ['action','id','items','edits','undo','auto','provider','executable','model','effort','access']);
        if (body.action === 'look') jury.look();
        else if (body.action === 'stop') jury.stop();
        else if (body.action === 'drop') jury.drop(body);
        else if (body.action === 'config') jury.configure(body);
        else if (body.action === 'adopt') {
          const { row, step, said } = await jury.adopt(body, messages, path.relative(ctx.schDir || boardRoot, dir));
          saveSaid(ai.status().dir, step, said, { user: true });
          if (sch) note(ctx.schDir, '用户', 0, row.summary); // 板子页在 AI 领到时记，原理图页在发出时记
          ai.enqueue(messages, row.id);
        } else throw Error('未知操作');
        return send(200, jury.state());
      }
      if (route === 'home') return send(200, { url: await startService({ home: true, dir: home() }) });
      if (sch) {
        fields(body, ['v','against','page','text','refs','nets','id','force','n']);
        if (writing) throw Error('正在处理上一个操作，请稍等');
        writing = route !== 'sheet';
        try {
          const result = await sch.post(route, body);
          if (!result) return deny();
          if (route !== 'export') return send(200, result);
          res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(result.name));
          return send(200, result.bytes, 'application/octet-stream');
        } finally { writing = false; }
      }
      if (route === 'ai-arrange') {
        fields(body, ['enabled']);
        if (typeof body.enabled !== 'boolean') throw Error('开关值须为布尔值');
        return send(200, { enabled: assist(dir, body.enabled) });
      }
      if (place && route==='confirm' && boardRoot) throw Error('请在过关检查中确认');
      if (place) return send(200, await publish(route,body,await place.post(route, body)));
      let request;
      if (route === 'withdraw' || route === 'copy') {
        if (typeof body.id !== 'string' || !idPattern.test(body.id)) return deny();
        request = messages.list().find(r => r.id === body.id);
        if (!request) return deny();
        if (route === 'copy') {
          fields(body, ['id']);
          return send(200, { text: formatMessage({ request }, ctx) });
        }
        if (request.status !== 'request') throw Error('已经领取，不能撤回');
      }
      const board = current(reviewDir);
      const changed = model?.board.version !== board.version || model.board.routesHash !== board.routesHash || model.board.boardHash !== board.boardHash;
      if (writing) return send(409, { error: '正在处理其他修改，请稍后刷新' });
      if (route === 'board') {
        fields(body, []);
        if (changed) {
          model?.worker?.terminate();
          model = snapshot(board, openChanges(reviewDir, board, ctx.workDir));
          draft = draftFor(dir, model);
        }
        return send(200, { ...model.page, ...(boardRoot && {name:placeName(boardRoot)}), aiArrange: assist(dir), done: loadReviewState(reviewDir).done, draft: draft.view() });
      }
      // 对比和决定只绑定已送回的快照。当前版在对比期间变化时，由 decide 在锁内提示差异。
      if (route === 'compare' || route === 'decide') {
        fields(body, ['revision','version','id','token','no', ...(route === 'decide' ? ['action','text','confirmVersion'] : [])]);
        if (route === 'compare') return send(200, comparison(ctx, body));
        writing = true;
        try { return send(200, await publish(route,body,await decide(ctx, body))); } finally { writing = false; }
      }
      if (!model || body.revision !== draft.revision || body.version !== model.board.version || (changed && !(route === 'select' && body.type === 'text'))) {
        return send(409, { error: '板子或草稿已更新，请刷新并核对最新选区' });
      }
      if (route === 'finish' && ctx.workDir) {
        fields(body, ['revision','version']);
        writing = true;
        try {
          await reviewDone({ work: ctx.workDir, webVersion: body.version, reason: '用户在网页上看过图并完成' });
          return send(200, { done: true });
        } finally { writing = false; }
      }
      if (route === 'pick') {
        const { action, cycle } = body;
        if (!['point', 'box'].includes(action.type)) return deny();
        const selection = model.pick(action, { cycle: cycle && Number.isInteger(cycle.at) ? { ...cycle, base: [] } : null });
        return send(200, { ...displaySelection(selection), cycle: selection.cycle });
      }
      if (route === 'preview') return send(200, draw(model.pcb, body.action, true));
      if (route === 'edit') {
        writing = true;
        try {
          const { pcb, note, result } = await change(reviewDir, model.pcb, body.action);
          const next = current(reviewDir);
          model?.worker?.terminate();
          model = snapshot(next, pcb || openChanges(reviewDir, next, ctx.workDir));
          draft = draftFor(dir, model);
          return send(200, { ...model.page, ...(boardRoot && {name:placeName(boardRoot)}), aiArrange: assist(dir), done: loadReviewState(reviewDir).done, draft: draft.view(), note, result });
        } finally { writing = false; }
      }
      if (route === 'export') {
        const { bytes, final } = exportBoard(model.pcb, boardRoot);
        const name = (boardRoot ? placeName(boardRoot) : 'WishBoard').replace(/[\\/:*?"<>|]/g, '-') + (final ? '' : '-' + board.version);
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name + '.epro2'));
        return send(200, bytes, 'application/octet-stream');
      }
      if (route === 'send' && model.pcb.status.dirty) throw Error('请先保存手动修改，再告诉 AI');
      if (route === 'select') {
        fields(body, ['revision', 'version', 'type', 'index', 'text', 'coords', 'radius', 'kind', 'id', 'layer', 'ground']);
        return send(200, draft.edit(body));
      }
      if (route === 'send' || route === 'withdraw') {
        fields(body, ['revision', 'version', ...(request ? ['id'] : ['png', 'crops'])]);
        writing = true;
        try {
          return send(200, request ? await draft.withdraw(request, messages) : await publish(route,body,await submitRequest(ctx, review => {
            if (review.current !== board.version || manualHead(reviewDir, review)?.cursor) throw Error('板子或草稿已更新，请刷新');
            return draft.submit(body, messages);
          })));
        } finally { writing = false; }
      }
      return deny();
    } catch (e) {
      send(e.status || 400, { error: e.code || e instanceof SyntaxError ? '请求或本机记录无效' : e.message });
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const timer = every(() => {
    const time = now();
    // 睡眠或计时器长时间暂停，不把这段时间算作用户离开。
    if (time - checked > 120000) last = time;
    checked = time;
    const wait = read(path.join(waitRoot, 'wait.json'));
    if (wait?.waiters?.some(w => (!w.dir || w.dir === dir) && w.until > time)) last = time;
    if (time - last >= 7200000 && !ai?.status().busy && !jury?.busy()) server.close();
  }, 30000);
  server.once('close', () => { clearInterval(timer); clearInterval(looking); sketches?.close(); jury?.close(); ai?.close(); model?.worker?.terminate(); });
  return { server, info: { pid: process.pid, port: server.address().port, admin } };
}
