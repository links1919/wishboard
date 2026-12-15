'use strict';
// 这里只处理手势和叠加图形。命中铜、拐点、规则、保存都由服务端复核。
let tool = 'q', picked = [], cycle, wire, cursor, diagonal = false, busy = false, issueIndex = 0;
let overlay, guide, previewId = 0, previewing = false, previewQueued = false;
const distance = (a,b) => Math.hypot(a[0]-b[0], a[1]-b[1]);
const selectedRefs = () => picked.filter(p => p.kind === 'part').map(p => p.id);
const requestEdit = action => api('preview', { ...session(), action });
const mutate = action => enqueue(() => commit(action));
const grid = () => +$('grid').value;
const snapped = at => at.map(x => Math.round(x / grid()) * grid());
const hint = (message, bad = false) => {
  $('hint').classList.toggle('bad', bad);
  $('hint').textContent = $('hint').title = message;
};
function pathLine(points, stroke, width, dash = '') {
  return vector('polyline', { points: points.map(p => xy(...p).join(',')).join(' '), fill: 'none', stroke,
    'stroke-width': width, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'stroke-dasharray': dash || 'none' });
}
function ring(at, stroke, radius = 20) {
  const [cx,cy] = xy(...at);
  return vector('circle', { cx, cy, r: radius, fill: 'none', stroke, 'stroke-width': 4 });
}
function nearest(at, net, exclude) {
  let best = Infinity, end;
  for (const p of page.info.pads) {
    if (!net || p.net !== net || exclude(p)) continue;
    const d = distance(at, p.at);
    if (d < best) { best = d; end = p.at; }
  }
  return end;
}
function paintSelection(scope = '') {
  const ids = new Set(picked.map(i => i.kind + ':' + i.id));
  const same = new Set(wire ? page.info.pads.filter(p => p.net === wire.net).map(p => p.id) : []);
  for (const el of svg.querySelectorAll('[data-kind],[data-segment]')) {
    if (el.closest('.marks')) continue;
    const { kind, id, segment } = el.dataset;
    el.classList.toggle('picked', ids.has(segment ? 'track:' + segment : kind + ':' + id));
    el.classList.toggle('lit', kind === 'pad' && same.has(id));
    el.classList.toggle('dim', !!wire && kind === 'pad' && !same.has(id));
    el.classList.remove('collision');
  }
  if (tool === 'm') hint(picked.length ? (scope ? scope + ' · ' : '') + picked.map(i => i.id).join('、') + '   ｜ 空格旋转 · F 翻面 · Shift 加选 · Delete 删线或过孔' : '拖动器件或框选多个器件 · 连点走线切换这一段 / 整根 / 整个网络');
  if (tool === 'w') {
    const width = page.info.nets.find(n => n.net === wire?.net)?.width;
    $('width').placeholder = width || '按网络';
    hint(wire ? wire.net + ' · ' + (wire.layer === 1 ? '顶层' : '底层') + ' · / 换拐角 · 双击或 V 打孔换层 · Backspace 退一段' : '点焊盘、走线或过孔起线 · T 顶层 · B 底层 · 双击打孔换层');
  }
  if (tool === 'v') hint('点走线跟随走线网络；点空白处放置所选网络的过孔');
}
let returnTool = 'q', viaCandidate;
function cancelDrawing() {
  if (tool === 'w' || tool === 'v') setTool(returnTool);
}
function setTool(next) {
  if (tool === 'q' || tool === 'm') returnTool = tool;
  if (drag) stage.onpointercancel();
  tool = next; document.body.dataset.mode = tool;
  wire = null; viaCandidate = null; cursor = null; picked = []; cycle = null; previewId++;
  guide?.replaceChildren();
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.tool === tool);
  $('widthLabel').hidden = tool !== 'w'; $('netLabel').hidden = tool !== 'v'; $('gridLabel').hidden = tool !== 'm';
  $('actionHint').textContent = ({ q: '左键点选或框选', m: '拖动器件 · 空格旋转 · F 翻面', w: '左键定线 · 双击打孔换层 · 右键取消', v: '左键放过孔 · 右键取消' })[tool];
  if (tool === 'q') hint('正在给问题 ' + (draft.active + 1) + ' 选东西：点一下加上，再点去掉');
  paintSelection();
}
function editorBoard(local) {
  const { info, status } = page;
  const { lines, errors, unconnected, nets } = info;
  overlay = vector('g', { class: 'pcb-overlay' }); guide = vector('g', { class: 'pcb-overlay' });
  svg.append(overlay, guide);
  for (const line of lines) overlay.append(pathLine(line.pair, '#976006', 3, '11 6'));
  for (const err of errors) if (err.at) overlay.append(ring(err.at, '#ed2016', 32));
  $('version').textContent = page.board.version + (status.dirty ? ' · 草稿' : unconnected.length ? ' · 未布完' : '');
  $('undo').disabled = $('save').disabled = !status.dirty;
  $('redo').disabled = !status.redo;
  $('health').textContent = '未连 ' + (lines.length || unconnected.length) + ' 处 · 间距错误 ' + errors.length + ' 处';
  $('health').classList.toggle('bad', !!errors.length);
  $('connect').hidden = !unconnected.length;
  $('connect').textContent = '帮我连上这 ' + (lines.length || unconnected.length) + ' 根';
  $('download').hidden = !status.exportable;
  const currentNet = $('net').value || nets.find(n => n.ground)?.net;
  $('net').replaceChildren(...nets.map(n => new Option(n.net, n.net, false, n.net === currentNet)));
  issueIndex = 0; cycle = null;
  if (!local) setTool(tool); else paintSelection();
  if (errors.length) hint(errors[0].text, true);
}
function jump() {
  const { errors, lines } = page.info;
  const loc = [...errors, ...lines][issueIndex++ % (errors.length + lines.length)];
  if (!loc) return notice('全部连好，没有间距错误');
  const [a,b] = loc.pair || [loc.at,loc.at];
  if (a) focusSelection([Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])]);
  hint(loc.text || loc.net + ' 没连上', !!loc.text);
}
async function commit(action) {
  const { type } = action;
  if (type === 'save' && page.info.errors.length) { issueIndex = 0; jump(); throw Error(page.info.errors[0].text); }
  busy = true; previewId++;
  if (type === 'reconnect' || type === 'save') hint(type === 'save' ? '正在检查整板并保存…' : '正在局部补线，可以继续查看板子…');
  try {
    const next = await api('edit', { ...session(), action });
    picked = (action.refs || []).map(id => ({ kind: 'part', id }));
    if (next.result?.added) picked = next.result.added.map(id => ({ kind: 'track', id }));
    if (type === 'draw' && wire && !next.result.end) {
      wire.history.push({ at: wire.at, layer: wire.layer });
      wire.at = next.result.at;
      if (action.via) { wire.layer = 3 - wire.layer; if (layer) layer = wire.layer; }
    } else wire = null;
    await loadBoard(true, next);
    if (next.note) notice(next.note);
    if (type === 'save') hint(next.note);
  } finally { busy = false; }
}
function partAt([x,y]) {
  return page.info.parts.find(({ bbox: b }) => x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2);
}
function resetDrag() {
  if (!drag?.refs) return;
  for (const el of drag.nodes) el.removeAttribute('transform');
  guide.replaceChildren();
}
function editorMove(e) {
  if (tool === 'w' || tool === 'v') {
    cursor = boardPoint(eventPoint(e));
    if (!busy && (wire || tool === 'v')) preview();
    return true;
  }
  if (tool !== 'm' || !drag?.part) return false;
  if (!drag.refs && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return true;
  const { ref, at } = drag.part;
  if (!drag.refs) {
    drag.refs = selectedRefs().includes(ref) ? selectedRefs() : [ref];
    const ids = new Set([...drag.refs, ...page.info.pads.filter(p => drag.refs.includes(p.ref)).map(p => p.id)]);
    drag.nodes = [...svg.querySelectorAll('[data-kind]')].filter(el => ids.has(el.dataset.id) && !el.closest('.marks'));
  }
  const end = boardPoint(eventPoint(e)), start = boardPoint(drag.start);
  drag.delta = snapped(end.map((v,i) => at[i] + v - start[i])).map((v,i) => v - at[i]);
  for (const el of drag.nodes) el.setAttribute('transform', 'translate(' + drag.delta[0] + ' ' + -drag.delta[1] + ')');
  guide.replaceChildren();
  for (const p of page.info.pads.filter(p => drag.refs.includes(p.ref))) {
    const pos = p.at.map((v,i) => v + drag.delta[i]);
    const target = nearest(pos, p.net, q => drag.refs.includes(q.ref));
    if (target) guide.append(pathLine([pos, target], '#007361', 3, '10 6'));
  }
  return true;
}
async function pickAt(action, shift) {
  const sel = await api('pick', { ...session(), action: { ...action, layer, ground: $('ground').checked }, cycle: shift ? null : cycle });
  cycle = sel.cycle;
  const items = action.type === 'box' && sel.items.some(i => i.kind === 'part') ? sel.items.filter(i => i.kind === 'part') : sel.items;
  picked = [...new Map([...(shift ? picked : []), ...items].map(i => [i.kind + ':' + i.id, i])).values()];
  paintSelection(sel.scope);
}
function drawing(at, via = false) {
  if (tool === 'v') return { type: 'via', at, layer, net: $('net').value };
  return { type: 'draw', at, via, layer: wire.layer, net: wire.net, from: wire.at, diagonal,
    width: $('width').value ? Number($('width').value) : null };
}
async function preview() {
  if (previewing) { previewQueued = true; return; }
  const id = ++previewId, at = cursor;
  if (!cursor || (!wire && tool !== 'v')) return;
  previewing = true;
  try {
    const r = await requestEdit(drawing(at));
    if (id !== previewId) return;
    guide.replaceChildren();
    const color = r.error ? '#ef301b' : wire?.layer === 2 ? '#1458bc' : '#008465';
    for (const el of svg.querySelectorAll('.collision')) el.classList.remove('collision');
    if (r.obstacle) for (const el of svg.querySelectorAll('[data-id]')) {
      if (el.dataset.id === r.obstacle.replace(/^pad /, '')) el.classList.add('collision');
    }
    if (wire) {
      const width = +$('width').value || page.info.nets.find(n => n.net === wire.net)?.width || 10;
      guide.append(pathLine(r.points, color, width));
      const end = nearest(r.at, wire.net, p => distance(p.at, wire.origin) < 0.01);
      if (end) guide.append(pathLine([r.at,end], '#885704', 3, '10 6'));
    } else guide.append(ring(at, color, 12));
    hint(r.error || (wire ? wire.net + ' · ' + (wire.layer === 1 ? '顶层' : '底层') + ' · / 换拐角 · 双击或 V 打孔换层 · Backspace 退一段' : '点击放置过孔'), !!r.error);
  } catch (e) { if (id === previewId) hint(e.message, true); }
  finally {
    previewing = false;
    if (previewQueued) { previewQueued = false; if (!busy) preview(); }
  }
}
function editorUp(e, { start, rubber, delta, refs }) {
  const at = boardPoint(eventPoint(e));
  if (tool === 'w') return wireClick(e, at);
  if (busy) return;
  if (tool === 'm') {
    if (delta) return delta.some(Boolean) && mutate({ type: 'move', refs, delta });
    const action = rubber ? { type: 'box', coords: [...boardPoint(start), ...at] } : { type: 'point', coords: at, radius: 5 / svg.getScreenCTM().a };
    return enqueue(() => pickAt(action, e.shiftKey));
  }
  cursor = at;
  if (tool === 'v') return mutate(drawing(at));
}
function wireClick(e, at) {
  // 定线会替换整张 SVG，不能依赖浏览器的 click.detail。忙时也要接住第二击。
  const last = viaCandidate;
  viaCandidate = null;
  if (wire && last?.wire === wire && e.timeStamp - last.time <= 500 &&
      Math.hypot(e.clientX - last.x, e.clientY - last.y) <= 5 && distance(at, last.at) * svg.getScreenCTM().a <= 5) {
    return enqueue(() => {
      if (last.ready && wire === last.wire) return commit(drawing(wire.at, true));
    });
  }
  if (busy) return;
  cursor = at;
  if (!wire) return enqueue(async () => {
    if (tool !== 'w' || wire) return;
    const id = previewId;
    const first = await requestEdit({ type: 'start', at, layer });
    if (id !== previewId) return;
    wire = { ...first, origin: first.at, history: [] };
    paintSelection(); preview();
  });
  const candidate = viaCandidate = { wire, at, time: e.timeStamp, x: e.clientX, y: e.clientY };
  // 在刚定好的线头再次双击时，第一击不要把自己的端点当作同网终点。
  if (distance(wire.at, at) <= 5 && distance(wire.at, at) * svg.getScreenCTM().a <= 5) {
    candidate.ready = true;
    return;
  }
  enqueue(async () => {
    if (wire !== candidate.wire) return;
    await commit(drawing(at));
    candidate.ready = true;
  });
}
function chooseLayer(next) {
  viaCandidate = null;
  if (wire && next && next !== wire.layer) return mutate(drawing(cursor || wire.at, true));
  layer = next; filter();
}
function editorKey(e) {
  if (e.target.closest('input, textarea, select, [contenteditable]') || e.isComposing || e.altKey || sending || busy) return;
  const key = e.key.toLowerCase();
  viaCandidate = null;
  if (e.ctrlKey || e.metaKey) {
    if (!['z','y'].includes(key)) return;
    mutate({ type: key === 'z' ? 'undo' : 'redo' });
  } else if (key === 'escape') {
    if (drag) stage.onpointercancel(); else setTool(tool);
  } else if (key === 'v' && wire) mutate(drawing(cursor || wire.at, true));
  else if (['q','m','w','v'].includes(key)) setTool(key);
  else if (key === 't' || key === 'b') chooseLayer(key === 't' ? 1 : 2);
  else if (key === '/' && wire) { diagonal = !diagonal; preview(); }
  else if (key === 'backspace' && wire) {
    if (!wire.history.length) setTool('w');
    else enqueue(async () => {
      const previous = wire;
      await commit({ type: 'undo' });
      if (tool !== 'w') return;
      wire = Object.assign(previous, previous.history.pop());
      if (layer) { layer = wire.layer; filter(false); }
      paintSelection(); preview();
    });
  } else if (tool === 'm' && [' ', 'f'].includes(key)) mutate({ type: key === 'f' ? 'flip' : 'rotate', refs: selectedRefs() });
  else if (tool === 'm' && key === 'delete') mutate({ type: 'delete', targets: picked.filter(i => ['track','via'].includes(i.kind)).map(i => i.id) });
  else return;
  e.preventDefault();
}
function editorInit() {
  for (const b of $('modes').children) b.onclick = () => setTool(b.dataset.tool);
  for (const type of ['undo','redo','save']) $(type).onclick = () => mutate({ type });
  $('connect').onclick = () => mutate({ type: 'reconnect' });
  $('health').onclick = jump;
  $('width').oninput = () => { if (wire) preview(); };
  $('export').onclick = () => enqueue(async () => {
    $('export').disabled = true;
    try {
      const res = await fetch('export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(session()) });
      if (!res.ok) throw Error((await res.json()).error);
      const a = element('a'); a.href = URL.createObjectURL(await res.blob());
      a.download = 'WishBoard-' + page.board.version + '.epro2';
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      notice('已生成新工程，在嘉立创 EDA 里打开后，要自己重建一次铺铜');
    } finally { $('export').disabled = false; }
  });
}
