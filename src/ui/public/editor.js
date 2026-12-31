'use strict';
// 这里只处理手势和叠加图形。命中铜、拐点、规则、保存都由服务端复核。
let tool = 'q', picked = [], cycle, wire, cursor, diagonal = false, busy = false, issueIndex = 0;
let overlay, guide, previewId = 0, previewing = false, previewQueued = false;
const distance = (a,b) => Math.hypot(a[0]-b[0], a[1]-b[1]);
const layerText = id => ({ 1:'顶层', 2:'底层', 15:'内层1', 16:'内层2' })[id];
// 打孔后去哪层：下拉里选了别的层就去那层，否则顶、底互换（内层回顶层）。
function nextLayer(from) {
  const chosen = Number($('toLayer').value);
  return layerText(chosen) && chosen !== from ? chosen : from === 1 ? 2 : 1;
}
const wireHint = () => wire.net + ' · ' + layerText(wire.layer) + ' · / 换拐角 · ' +
  (page.layers ? '双击或 V 打孔到' + layerText(nextLayer(wire.layer)) + ' · 1-4 直接换层' : '双击或 V 打孔换层') + ' · Backspace 退一段';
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
  if (tool === 'm') hint(picked.length ? (scope ? scope + ' · ' : '') + picked.map(i => i.id).join('、') + '   ｜ 空格旋转 · F 翻面 · Shift 加选' + (page.place ? '' : ' · Delete 删线或过孔') : page.place ? '拖动器件或框选多个器件，对齐格点；松手就写进摆放' : '拖动器件或框选多个器件 · 连点走线切换这一段 / 整根 / 整个网络');
  if (tool === 'w') {
    const width = page.info.nets.find(n => n.net === wire?.net)?.width;
    $('width').placeholder = width || '按网络';
    hint(wire ? wireHint() : '点焊盘、走线或过孔起线 · ' + (page.layers ? '1 顶层 2 内层1 3 内层2 4 底层' : 'T 顶层 · B 底层') + ' · 双击打孔换层');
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
  $('widthLabel').hidden = tool !== 'w'; $('toLayerLabel').hidden = tool !== 'w' || !page.layers; $('netLabel').hidden = tool !== 'v'; $('gridLabel').hidden = tool !== 'm';
  $('actionHint').textContent = ({ q: '左键点选或框选', m: '拖动器件 · 空格旋转 · F 翻面', w: '左键定线 · 双击打孔换层 · 右键取消', v: '左键放过孔 · 右键取消' })[tool];
  if (tool === 'q') hint('问题 ' + (draft.active + 1) + ' · 点一下加选，再点去掉');
  paintSelection();
}
function editorBoard(local) {
  const { info, status } = page;
  const { lines, errors, unconnected, nets } = info;
  overlay = vector('g', { class: 'pcb-overlay' }); guide = vector('g', { class: 'pcb-overlay' });
  svg.append(overlay, guide);
  $('groupsLabel').hidden = !page.place || !info.groups;
  const toggle = $('aiArrange');
  toggle.checked = (page.place || page).aiArrange;
  toggle.onchange = () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    enqueue(async () => {
      try { await api('ai-arrange', { enabled }); }
      catch (e) { toggle.checked = !enabled; throw e; }
      finally { toggle.disabled = false; }
    });
  };
  if (page.place) return placeBoard(local);
  for (const line of lines) overlay.append(pathLine(line.pair, '#976006', 3, '11 6'));
  for (const err of errors) if (err.at) overlay.append(ring(err.at, '#ed2016', 32));
  $('wires').hidden = true;
  $('version').classList.toggle('draft',status.dirty);
  $('version').textContent = page.board.version + (status.dirty ? ' · 草稿' : unconnected.length ? ' · 未布完' : '');
  $('undo').disabled = $('save').disabled = !status.dirty;
  $('redo').disabled = !status.redo;
  $('health').textContent = '未连 ' + (lines.length || unconnected.length) + ' 处 · 间距错误 ' + errors.length + ' 处';
  $('health').classList.toggle('bad', !!errors.length);
  $('health').classList.toggle('passed', !errors.length && !unconnected.length && !lines.length);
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
  const list = page.place ? errors : [...errors, ...lines];
  const loc = list[issueIndex++ % list.length];
  if (!loc) return notice(page.place ? '摆放合法，没有错误' : '全部连好，没有间距错误');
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
      if (action.via) { wire.layer = action.to; if (layer) layer = wire.layer; }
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
    if (page.place && !$('ground').checked && page.info.groundNets.includes(p.net)) continue;
    const target = nearest(pos, p.net, q => drag.refs.includes(q.ref));
    if (target) guide.append(pathLine([pos, target], 'var(--pick)', 3, '10 6'));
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
function drawing(at, via = false, to) {
  if (tool === 'v') return { type: 'via', at, layer, net: $('net').value };
  return { type: 'draw', at, via, ...(via && { to: to || nextLayer(wire.layer) }), layer: wire.layer, net: wire.net, from: wire.at, diagonal,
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
    const copper = { 1:'var(--copper-top)', 2:'var(--copper-bottom)', 15:'var(--copper-in1)', 16:'var(--copper-in2)' };
    const color = r.error ? 'var(--fault)' : wire ? copper[wire.layer] : 'var(--pick)';
    for (const el of svg.querySelectorAll('.collision')) el.classList.remove('collision');
    if (r.obstacle) for (const el of svg.querySelectorAll('[data-id]')) {
      if (el.dataset.id === r.obstacle.replace(/^pad /, '')) el.classList.add('collision');
    }
    if (wire) {
      const width = +$('width').value || page.info.nets.find(n => n.net === wire.net)?.width || 10;
      guide.append(pathLine(r.points, color, width));
      const end = nearest(r.at, wire.net, p => distance(p.at, wire.origin) < 0.01);
      if (end) guide.append(pathLine([r.at,end], r.error ? 'var(--fault)' : 'var(--pick)', 3, '10 6'));
    } else guide.append(ring(at, color, 12));
    hint(r.error || (wire ? wireHint() : '点击放置过孔'), !!r.error);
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
  if (wire && next && next !== wire.layer) return mutate(drawing(cursor || wire.at, true, next));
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
  else if ((page.place ? ['q','m'] : ['q','m','w','v']).includes(key)) setTool(key);
  else if (key === 't' || key === 'b') chooseLayer(key === 't' ? 1 : 2);
  else if (page.layers && page.layers[key - 1]) chooseLayer(page.layers[key - 1].id);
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
  else if (tool === 'm' && key === 'delete' && !page.place) mutate({ type: 'delete', targets: picked.filter(i => ['track','via'].includes(i.kind)).map(i => i.id) });
  else return;
  e.preventDefault();
}
function editorInit() {
  for (const b of $('modes').children) b.onclick = () => setTool(b.dataset.tool);
  for (const type of ['undo','redo','save']) $(type).onclick = () => mutate({ type });
  $('connect').onclick = () => mutate({ type: 'reconnect' });
  $('confirm').onclick = () => enqueue(async () => {
    $('confirm').disabled = true;
    await api('confirm', session());
    await refresh();
    notice('已告诉 AI：摆放确认，等它开始布线');
  });
  $('enter').onclick = () => enqueue(async () => { location.assign((await api('enter', session())).url); });
  $('health').onclick = jump;
  $('width').oninput = () => { if (wire) preview(); };
  $('toLayer').onchange = () => { if (wire) hint(wireHint()); };
  $('export').onclick = e => downloadBoard(e.target);
}
function downloadBoard(from) {
  return enqueue(async () => {
    from.disabled = true;
    try {
      const res = await fetch('export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(session()) });
      if (!res.ok) throw Error((await res.json()).error);
      const a = element('a'); a.href = URL.createObjectURL(await res.blob());
      a.download = decodeURIComponent(res.headers.get('Content-Disposition').split("''")[1]);
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      notice('已下载 ' + a.download + (finalReport?.ok ? '' : '，这一版还没做第 5 步的检查') + '。在嘉立创EDA 里导入后按 Shift+B 重建铺铜');
    } finally { from.disabled = false; }
  });
}

// ---------------------------------------------------------------- 摆放阶段
let lastStats = null, ratsnest = null, groundDefault = false;
function change(label, now, before, unit = '') {
  const span = element('span'), d = before == null ? 0 : now - before;
  span.append(`${label} ${Math.round(now)}${unit}`);
  if (before != null) {
    const e = element('em', `（${d === 0 ? '没变' : (d > 0 ? '多了 ' : '少了 ') + +Math.abs(d).toFixed(2)}）`);
    e.className = d > 0 ? 'worse' : d < 0 ? 'better' : '';
    span.append(e);
  }
  span.title = span.textContent;
  return span;
}
// 飞线和错误框属于“图”，发给 AI 的图里也要有；其余编辑辅助图形在截图时去掉。
let groupFocus;
function focusGroup([x,y]) {
  groupFocus = page.info.groups?.find(g => page.info.parts.some(({ ref, bbox:b }) =>
    ref === g.main && x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2))?.main;
  paintRatsnest();
}
function paintGroups() {
  const boxes = new Map(page.info.parts.map(p => [p.ref,p.bbox]));
  page.info.groups.forEach(({ main,refs }, i) => {
    const members = refs.map(id => boxes.get(id)).filter(Boolean);
    if (!members.length) return;
    const color = `hsl(${Math.round(i*137.508)%360},75%,38%)`, active = main === groupFocus;
    const layer = vector('g', { opacity:active || !groupFocus ? 1 : .26 });
    for (const b of members) {
      const [x,y] = xy(b.x1,b.y2);
      layer.append(vector('rect', { x,y, width:b.x2-b.x1, height:b.y2-b.y1, fill:color,
        'fill-opacity':active ? .44 : .18, stroke:color, 'stroke-width':active ? 6 : 2 }));
    }
    const min = k => Math.min(...members.map(b => b[k]))-12, max = k => Math.max(...members.map(b => b[k]))+12;
    const [x,y] = xy(min('x1'),max('y2'));
    layer.append(vector('rect', { x,y, width:max('x2')-min('x1'), height:max('y2')-min('y1'),
      fill:'none', stroke:color, 'stroke-width':active ? 5 : 3, 'stroke-dasharray':'13 8' }),
      vector('text', { x, y:y-5, fill:color, stroke:'white', 'stroke-width':4, 'paint-order':'stroke', 'font-size':24, 'font-weight':700 }, main));
    ratsnest.append(layer);
  });
}
function paintRatsnest() {
  if (!page?.place || sketch) return;
  ratsnest?.remove();
  const { lines, ground, parts, bad } = page.info;
  ratsnest = vector('g', { class: 'ratsnest', 'pointer-events': 'none' });
  if (page.info.groups && $('groups').checked) paintGroups();
  if ($('ground').checked) for (const line of ground) ratsnest.append(pathLine(line.pair, '#2f855a', 1.2, '6 5'));
  for (const line of lines) ratsnest.append(pathLine(line.pair, line.power ? '#dc6900' : '#2165bc', line.power ? 2.6 : 1.3));
  for (const ref of bad) {
    const b = parts.find(p => p.ref === ref)?.bbox;
    if (!b) continue;
    const [x, y] = xy(b.x1, b.y2);
    ratsnest.append(vector('rect', { x, y, width: b.x2 - b.x1, height: b.y2 - b.y1, fill: '#ed2016', 'fill-opacity': .1, stroke: '#ed2016', 'stroke-width': 4 }));
  }
  paintModules(ratsnest);
  svg.insertBefore(ratsnest, overlay?.parentNode === svg ? overlay : null);
}
// 一个都没摆时不算出错，只是方案还没交上来。
const emptyBoard = () => page.missing.length > 0 && page.missing.length === page.info.total;
function placeBoard(local) {
  const { info, status, stats } = page, before = lastStats;
  // 从空板算起的差值没有意义，第一次摆好时不比。
  lastStats = emptyBoard() ? null : stats;
  document.body.dataset.stage = 'place';
  $('layoutTotals').textContent = info.layout.totals;
  $('layoutFailures').replaceChildren(...info.layout.failures.map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
  $('groundLabel').textContent = '地飞线';
  $('groups').onchange = () => { groupFocus = null; paintRatsnest(); };
  if (!groundDefault) { $('ground').checked = false; groundDefault = true; }
  paintRatsnest();
  for (const err of info.errors) if (err.at) overlay.append(ring(err.at, '#ed2016', 32));
  $('version').textContent = '摆放中' + (page.snapshot ? ' · ' + page.snapshot : '');
  const blank = emptyBoard();
  $('health').textContent = blank ? '还没摆' : info.errors.length ? `错误 ${info.errors.length} 处` : '合法';
  $('health').classList.toggle('bad', !blank && !!info.errors.length);
  $('health').classList.toggle('passed', !blank && !info.errors.length);
  $('wires').hidden = blank;
  $('wires').replaceChildren(change('飞线总长', stats.wire, before?.wire, ' mil'), ' · ', change('交叉', stats.cross, before?.cross));
  $('undo').disabled = !status.dirty;
  $('redo').disabled = !status.redo;
  issueIndex = 0; cycle = null;
  if (!local) setTool(tool); else paintSelection();
  if (blank) hint('板子还是空的。AI 会先打草稿比较，选好才放上来。');
  else if (info.errors.length) hint(info.errors[0].text, true);
  else if (page.missing.length) hint('还有 ' + page.missing.join('、') + ' 没摆', true);
  placeBar(page.place);
}
let openProposal = false;
// 有待采用的方案时，在确认卡里提醒，免得没看就点了确认。
function proposalNote() {
  const box=$('decision').firstElementChild, old=$('seeProposal');
  if (!box || !openProposal || !page?.place) return old?.remove();
  if (old) return;
  const see=button('AI 交了一版新方案，先看看再确认 →',()=>$('activeProposal').click());
  see.id='seeProposal';
  box.append(see);
}
function placeBar(info) {
  if (!page?.place || !info) return;
  if (!$('aiArrange').disabled) $('aiArrange').checked = info.aiArrange;
  const bar = $('placebar');
  let proposal=$('activeProposal');
  if (!proposal) {
    proposal=button('AI 主动方案',()=>{});
    proposal.id='activeProposal';
    bar.prepend(proposal);
  }
  const p=info.proposal;
  proposal.hidden=!p;
  if (p) {
    proposal.textContent='AI 方案 '+p.seq+(p.auto?' · 已生效，查看或退回':' · 待采用');
    proposal.onclick=()=>enqueue(async()=>{
      const decide=action=>api('proposal',{...session(),seq:p.seq,action});
      const dialog = element('dialog');
      const raw = atob((await decide('view')).image);
      const source = new TextDecoder().decode(Uint8Array.from(raw,c => c.charCodeAt(0)));
      const img = new DOMParser().parseFromString(source,'image/svg+xml').documentElement;
      if (img.localName !== 'svg') throw Error('方案对照图无效');
      dialog.className='proposal';
      const [why,...moves]=p.description.split(' · '), more=element('details');
      more.append(element('summary','每个器件的坐标变化'),element('div',moves.join(' · ')));
      const choose=action=>enqueue(async()=>{await decide(action); dialog.close(); await loadBoard(true);});
      const row=element('div'), accept=button('采用',()=>choose('accept'));
      row.className='row'; accept.className='primary';
      row.append(accept,button('退回',()=>choose('reject')),button('关闭',()=>dialog.close()));
      dialog.append(img,element('p',why),row);
      if (moves.length) dialog.append(more);
      dialog.onclose=()=>dialog.remove();
      document.body.append(dialog); dialog.showModal();
    });
  }
  openProposal = !!p && !p.auto;
  proposalNote();
  bar.hidden = false; bar.dataset.phase = info.phase;
  const busy = !!comparing;
  const text = {
    edit: emptyBoard() ? '等 AI 交方案' : info.canConfirm ? '摆放合法，确认后 AI 开始布线' : info.reason || '摆放中',
    waiting: '等 AI 开始布线……', ready: '布线好了，可以进入布线看板',
    stale: info.canConfirm ? '摆放在布线开始之后改过：请让 AI 重新布线' : '摆放在布线开始之后改过，需要重新布线；' + info.reason
  }[info.phase];
  $('placeState').hidden = info.phase === 'edit';
  $('placeState').textContent = { edit: '摆放中', waiting: '已确认摆放', ready: '布线好了', stale: '摆放改过了' }[info.phase];
  $('placeNote').textContent = $('placeNote').title = text;
  $('confirm').hidden = info.phase === 'ready';
  $('confirm').disabled = !info.canConfirm || busy;
  $('confirm').textContent = info.phase === 'stale' ? '摆放确认，请 AI 重新布线' : info.phase === 'waiting' ? '等 AI 开始布线' : '摆放确认，开始布线';
  $('confirm').title = info.canConfirm ? '' : info.reason || '';
  $('enter').hidden = info.phase !== 'ready';
  $('enter').disabled = busy;
}
