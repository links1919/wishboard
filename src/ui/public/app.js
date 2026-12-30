'use strict';
const $ = id => document.getElementById(id);
const stage = $('stage'), text = $('text');
let svg, page, zoom, view, layer = 0, drag, draft, loading = false, noticeTimer;
let pending = Promise.resolve(), sending = false, lastHistory = '';

async function api(route, data) {
  const response = await fetch(route, data ? { method: 'POST', keepalive: route === 'select', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 4000);
}
function element(tag, label) {
  const el = document.createElement(tag);
  if (label != null) el.textContent = label;
  return el;
}
function button(label, onClick) {
  const b = element('button', label);
  b.type = 'button';
  b.onclick = onClick;
  return b;
}
function session() { return { revision: draft.revision, version: page.board.version }; }
function eventPoint(e) { return new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()); }
function boardPoint(p) { return [p.x - page.margin, page.height + page.margin - p.y].map(x => Math.round(x * 10) / 10); }
function moveView() {
  comparing?.before.setAttribute('viewBox', [view.x, view.y, view.w, view.h].join(' '));
  svg.setAttribute('viewBox', [view.x, view.y, view.w, view.h].join(' '));
}
function showView() {
  moveView();
  $('scale').value = `${Math.round(zoom * 100)}%`;
  if (comparing) return;
  const pixels = svg.getScreenCTM().a;
  if (sketch) markSketch(pixels);
  else if (draft) mark(svg, draft.issues, draft.active, pixels);
  markFinal();
  svg.querySelector('.numbers').setAttribute('display', pixels >= 1.1 ? 'inline' : 'none');
}
function fit() {
  zoom = 1;
  const border = 32, inset = page.margin - border;
  view = { x: inset, y: inset, w: page.width + 2 * border, h: page.height + 2 * border };
  showView();
}
function scaleBy(factor, at = { x: view.x + view.w / 2, y: view.y + view.h / 2 }) {
  const next = Math.max(0.5, Math.min(24, zoom * factor));
  const k = zoom / next;
  view = { x: at.x - (at.x - view.x) * k, y: at.y - (at.y - view.y) * k, w: view.w * k, h: view.h * k };
  zoom = next;
  showView();
}
// 仅供页面的 CSS 引用。和临时编辑线一起从发送用的副本中移除。
function mountBoard(image, ...siblings) {
  const defs = vector('defs', { class: 'pcb-overlay' });
  const pattern = vector('pattern', { id: 'errHatch', patternUnits: 'userSpaceOnUse',
    width: 22, height: 22, patternTransform: 'rotate(45)' });
  pattern.append(vector('rect', { width: 22, height: 22, 'fill-opacity': .08 }),
    vector('rect', { width: 5, height: 22, 'fill-opacity': .6 }));
  defs.append(pattern);
  image.append(defs);
  stage.replaceChildren(image, ...siblings);
}
function box(a, b) {
  const r = document.createElementNS(svg.namespaceURI, 'rect');
  const attrs = { x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), width: Math.abs(a.x-b.x), height: Math.abs(a.y-b.y),
    fill: '#008a75', 'fill-opacity': 0.085, stroke: '#007765', 'stroke-width': 2, 'stroke-dasharray': '6 3', 'vector-effect': 'non-scaling-stroke' };
  for (const [key, value] of Object.entries(attrs)) r.setAttribute(key, value);
  svg.append(r);
  return r;
}
const colors = ['#00735f','#8a3cb0','#b54912','#2655b4','#be2462','#496d12','#077791','#7a4632','#5042ae','#405369'];
const xy = (x,y) => [page.margin + x, page.margin + page.height - y];
function vector(name, attrs, content) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  if (content != null) el.textContent = content;
  return el;
}
function badge(no, color, x, y, radius) {
  const g = vector('g', { transform: `translate(${x} ${y})` });
  g.append(vector('circle', { r: radius, fill: color, stroke: 'white', 'stroke-width': radius * .14 }),
    vector('text', { y: radius * .36, 'text-anchor': 'middle', 'font-size': radius * 1.08, 'font-weight': 700, fill: 'white' }, no));
  return g;
}
// 重画独立的标注层，不改原图形。画布和发送图片共用此逻辑。
function mark(root, issues, active, scale, focus = null) {
  root.querySelector('.marks')?.remove();
  const marks = vector('g', { class: 'marks' });
  const nodes = new Map();
  for (const node of root.querySelectorAll('[data-kind],[data-segment]')) {
    const { kind, id, segment } = node.dataset;
    nodes.set(segment ? 'track:' + segment : `${kind}:${id}`, node);
  }
  const labels = [], slots = new Map();
  const order = issues.map((_,i) => i).sort((a,b) => Number(a === active) - Number(b === active));
  for (const i of order) {
    if (focus !== null && focus !== i) continue;
    const { items, rect } = issues[i].selection, color = colors[i];
    const group = vector('g', { opacity: active < 0 || i === active ? 1 : .52 });
    marks.append(group);
    const width = Math.max(2.5, 2.6 / scale);
    if (rect) {
      const [x,y] = xy(rect[0], rect[3]);
      group.append(vector('rect', { x, y, width: rect[2]-rect[0], height: rect[3]-rect[1], fill: color, 'fill-opacity': .06,
        stroke: color, 'stroke-width': width, 'stroke-dasharray': `${width*3} ${width*2}` }));
    }
    for (const item of items) {
      const node = nodes.get(`${item.kind}:${item.id}`);
      if (!node || node.closest('[display="none"]')) continue;
      const outline = node.cloneNode(true);
      outline.setAttribute('stroke', color);
      outline.setAttribute('fill', 'none');
      if (item.kind === 'track') {
        const sw = Number((node.dataset.segment ? node.parentNode : node).getAttribute('stroke-width'));
        outline.setAttribute('stroke-width', sw + 1.6 * width);
        outline.setAttribute('stroke-linecap', 'round');
      } else outline.setAttribute('stroke-width', width);
      group.append(outline);
    }
    const radius = Math.min(35, (active < 0 ? 17 : 11) / scale);
    for (const item of items.length ? items : rect ? [{ bounds: rect }] : []) {
      const [a,b,c,d] = item.bounds;
      const [x,y] = xy(item.kind === 'track' ? (a+c)/2 : a, item.kind === 'track' ? (b+d)/2 : d);
      const key = `${Math.round(x/radius)},${Math.round(y/radius)}`;
      const offset = slots.get(key) || 0;
      slots.set(key, offset + 1);
      const label = badge(i + 1, color, x + offset * radius * 2.2, y - radius * .6, radius);
      if (active >= 0 && i !== active) label.setAttribute('opacity', .7);
      labels.push(label);
    }
  }
  marks.append(...labels); root.append(marks);
}
function focusSelection(bounds) {
  fit();
  if (!bounds) return;
  const [a,b,c,d] = bounds;
  const [x,y] = xy((a+c)/2, (b+d)/2);
  const factor = Math.min(5, view.w/(c-a+300), view.h/(d-b+300));
  view.x = x-view.w/2; view.y = y-view.h/2;
  scaleBy(Math.max(1, factor), { x, y });
}
function enqueue(fn) {
  pending = pending.then(fn).catch(e => notice(e.message));
  return pending;
}
function select(action) {
  if (sketch) return pickSketch(action);
  if (comparing || sending || !draft) return;
  if (['activate', 'add'].includes(action.type)) setTool('q');
  const args = { ...action, layer, ground: $('ground').checked };
  const switchIssue = ['activate','add','delete'].includes(action.type);
  if (switchIssue) text.readOnly = true;
  return enqueue(async () => {
    try {
      const result = await api('select', { ...session(), ...args });
      if (action.type === 'text') draft = result;
      else render(result, switchIssue);
      if (action.type === 'activate') focusSelection(result.issues[result.active].selection.bounds);
      if (action.type === 'add') { fit(); text.focus(); }
    } finally { if (switchIssue) text.readOnly = false; }
  });
}
function render(next, resetText = false) {
  draft = next;
  const { issues, active } = draft;
  if (resetText) text.value = issues[active].text;
  const { items, bounds, scope, region } = issues[active].selection;
  $('editing').textContent = '写要求';
  const number = vector('svg', { viewBox: '0 0 26 26', 'aria-label': '问题 ' + (active+1) });
  number.append(badge(active+1, colors[active], 13, 13, 12));
  $('editing').prepend(number);
  $('editing').onclick = () => select({ type: 'activate', index: active });
  $('editing').hidden = $('scope').hidden = issues.length > 1;
  $('removeIssue').onclick = () => select({ type: 'delete', index: active });
  hint(`问题 ${active + 1} · 点一下加选，再点去掉`);
  $('scope').textContent = $('scope').title = scope || (region ? `区域 ${region.slice(1)}` : '整块板子');
  $('clear').hidden = !bounds && !issues[active].missing.length;
  $('counts').replaceChildren();
  for (const [kind, label] of Object.entries({ part: '器件', track: '走线', pad: '焊盘', via: '过孔' })) {
    const n = items.filter(i => i.kind === kind).length;
    if (!n) continue;
    $('counts').append(button(`${label} ${n} ×`, () => select({ type: 'remove', kind })));
    if (n !== items.length && ['part','track'].includes(kind)) $('counts').append(button(`只留${label}`, () => select({ type: 'only', kind })));
  }
  $('items').replaceChildren(...items.map(i => {
    const el = button((i.kind === 'track' ? i.id + ' · ' : '') + i.description, () => select({ type: 'remove', kind: i.kind, id: i.id }));
    el.title = `移除 ${i.id}`;
    return el;
  }));
  $('locked').hidden = !items.some(i => i.locked);
  $('issues').replaceChildren(...issues.map((issue, i) => {
    const row = element('div'); row.className = 'issue' + (i === active ? ' current' : '');
    const choose = button('', () => select({ type: 'activate', index: i }));
    const icon = vector('svg', { viewBox: '0 0 26 26' }); icon.append(badge(i+1, colors[i], 13, 13, 12));
    const label = element('span'); label.append(element('b'), element('small'));
    choose.append(icon, label);
    row.append(choose, button('删除', () => select({ type: 'delete', index: i })));
    if (issue.missing.length) {
      row.classList.add('error');
      row.title = `未找到 ${issue.missing.join('、')}，请重新圈选后确认，或清空`;
      if (i === active) $('counts').prepend(button('确认现有选区', () => select({ type: 'confirm' })));
    }
    return row;
  }));
  $('add').disabled = issues.length >= 10;
  if (resetText) {
    const row = $('issues').children[active];
    $('scroll').scrollTop = row.offsetTop;
    $('editor').scrollTop = $('editor').scrollHeight;
  }
  mark(svg, issues, active, svg.getScreenCTM().a);
  updateForm();
}
// 四层板在顶层、底层之间插入两个内层开关；双层板页面保持原样。
function layerButtons() {
  const bar = $('layers');
  for (const b of bar.querySelectorAll('.inner')) b.remove();
  for (const s of page.layers?.filter(s => s.net !== undefined) || []) {
    const b = button(null, () => chooseLayer(s.id));
    b.className = 'inner'; b.dataset.layer = s.id; b.title = s.title;
    b.append(element('i'), s.name, element('small',s.use));
    bar.insertBefore(b, bar.querySelector('[data-layer="2"]'));
  }
  // 换层下拉只给四层板。
  const to = $('toLayer'), keep = to.value;
  to.replaceChildren(new Option('顶 ↔ 底', ''), ...(page.layers || []).map(s => new Option(s.name, s.id)));
  to.value = keep;
  if (!page.layers && layer > 2) layer = 0;
}
function filter(edit = true) {
  for (const b of $('layers').children) b.setAttribute('aria-pressed', Number(b.dataset.layer) === layer);
  for (const el of stage.querySelectorAll('[data-layer], [data-ground]')) {
    const side = Number(el.dataset.layer);
    // 摆放页的开关管地飞线，草稿里的地过孔照画。
    const hidden = layer && side && layer !== side || !$('ground').checked && el.dataset.ground === 'true' && !(sketch && page.place);
    el.setAttribute('display', hidden ? 'none' : 'inline');
  }
  for (const el of stage.querySelectorAll('.plane')) el.setAttribute('fill-opacity', Number(el.dataset.layer) === layer ? .1 : 0);
  if (sketch) paintSketchLines();
  else if (page.place && overlay?.parentNode === svg) paintRatsnest();
  if (edit && tool === 'q') select({ type: 'filter' });
}
function gestures() {
  $('fit').onclick = fit;
  $('plus').onclick = () => scaleBy(1.4);
  $('minus').onclick = () => scaleBy(1 / 1.4);
  $('clear').onclick = () => select({ type: 'clear' });
  $('ground').onchange = filter;
  for (const b of $('layers').children) b.onclick = () => chooseLayer(Number(b.dataset.layer));
  stage.onwheel = e => { e.preventDefault(); scaleBy(e.deltaY < 0 ? 1.24 : 1 / 1.24, eventPoint(e)); };
  stage.onpointerdown = e => {
    if (drag || e.button > 2 || sending) return;
    e.preventDefault();
    stage.focus({ preventScroll: true });
    stage.setPointerCapture(e.pointerId);
    stage.classList.toggle('pan', e.button !== 0);
    drag = { x: e.clientX, y: e.clientY, start: eventPoint(e), view: { ...view }, pan: !!comparing || e.button !== 0 };
    if (!drag.pan && tool === 'm') drag.part = partAt(boardPoint(drag.start));
  };
  stage.onpointermove = e => {
    if (!comparing && !drag?.pan && editorMove(e)) return;
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (drag.pan) {
      // 右键轻点取消；一旦开始平移，即使拖回原处也不取消。
      if (!drag.panned && Math.hypot(dx, dy) < 4) return;
      drag.panned = true;
      const scale = svg.getScreenCTM().a;
      view.x = drag.view.x - dx / scale;
      view.y = drag.view.y - dy / scale;
      moveView();
    } else if (drag.box || Math.hypot(dx,dy) >= 4) {
      drag.box?.remove();
      drag.box = box(drag.start, eventPoint(e));
    }
  };
  stage.onpointercancel = () => { resetDrag(); stage.classList.remove('pan'); drag?.box?.remove(); drag = null; };
  stage.onpointerup = e => {
    if (!drag) return;
    const { x, y, pan, panned, box: rubber, start, delta, refs } = drag;
    stage.onpointercancel();
    if (pan) {
      if (e.button === 2 && !panned && Math.hypot(e.clientX - x, e.clientY - y) < 4) cancelDrawing();
      return;
    }
    if (page.place && !rubber && !delta && $('groups').checked) focusGroup(boardPoint(start));
    if (tool !== 'q') return editorUp(e, { start, rubber, delta, refs });
    if (rubber) select({ type: 'box', coords: [...boardPoint(start), ...boardPoint(eventPoint(e))] });
    else select({ type: 'point', coords: boardPoint(start), radius: 8 / svg.getScreenCTM().a });
  };
  // 捕获指针后双击目标可能是画布；等服务端确认确实点在空白处。
  stage.ondblclick = async () => {
    if (tool !== 'q') return;
    await pending;
    if (sketch ? !sketch.hit : !draft.issues[draft.active].selection.hit) fit();
  };
  stage.oncontextmenu = e => e.preventDefault();
  window.onkeydown = e => {
    if (document.querySelector('dialog[open]')) return;
    if (sketch) return sketchKey(e);
    if (!comparing) return editorKey(e);
    if (e.key === 'Escape') enqueue(exitComparison);
  };
  new ResizeObserver(showView).observe(stage);
}

async function screenshot(issues, focus = null) {
  const clone = svg.cloneNode(true);
  clone.querySelectorAll('.pcb-overlay').forEach(el => el.remove());
  clone.querySelector('.numbers').remove();
  for (const node of clone.querySelectorAll('[display="none"]')) node.removeAttribute('display');
  let x = 0, y = 0, w = page.width + 2 * page.margin, h = page.height + 2 * page.margin;
  if (focus !== null) {
    const [a,b,c,d] = issues[focus].selection.bounds;
    [x,y] = xy(a-100,d+100); w = c-a+200; h = d-b+200;
  }
  const scale = (focus === null ? 2000 : 1400) / Math.max(w,h);
  const canvas = element('canvas');
  canvas.width = Math.round(scale*w); canvas.height = Math.round(scale*h);
  clone.setAttribute('width', canvas.width); clone.setAttribute('height', canvas.height);
  clone.setAttribute('viewBox', [x,y,w,h].join(' '));
  mark(clone, issues, -1, scale, focus);
  const img = new Image();
  img.src = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
  try {
    await img.decode();
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f2f5f6'; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img, 0,0);
    const png = canvas.toDataURL().split(',')[1];
    if (png.length > 2 * 1024 ** 2) throw Error('图片超过 1.5 MB，请缩小选区');
    return png;
  } finally { URL.revokeObjectURL(img.src); }
}
function updateForm() {
  let count = 0;
  draft.issues.forEach(({ selection, missing, text: saved }, i) => {
    const value = i === draft.active ? text.value : saved;
    if (value.trim() || selection.bounds) count++;
    const row = $('issues').children[i];
    const summary = selection.items.map(item => item.id).join('、');
    row.querySelector('b').textContent = `问题 ${i+1} · ${summary || (selection.bounds ? '框选区域' : '整块板子')}`;
    row.querySelector('small').textContent = missing.length ? row.title : value || '还没写要求';
    if (value.trim() && !missing.length) row.classList.remove('error');
  });
  $('removeIssue').hidden = draft.issues.length > 1 || ($('clear').hidden && !text.value.length);
  $('counter').style.visibility = text.value.length ? 'visible' : 'hidden';
  $('counter').textContent = `${text.value.length} / 500`;
  $('send').textContent = count > 1 ? `告诉 AI（${count} 个问题）` : '告诉 AI';
  $('send').disabled = sending || !count;
}
for (const s of ['走直一点','少打过孔','离板边远一点','别从这里过','挪近一点']) {
  $('phrases').append(button(s, () => {
    if (text.value.length + s.length + 1 <= 500) text.value += (text.value ? '，' : '') + s;
    text.oninput(); text.focus();
  }));
}
text.oninput = () => { updateForm(); select({ type: 'text', text: text.value }); };
text.onkeydown = e => { if (e.ctrlKey && e.key === 'Enter') $('send').click(); };
$('add').onclick = () => select({ type: 'add' });
$('send').onclick = async () => {
  sending = true; $('editor').inert = true; updateForm();
  try {
    await pending;
    if (page.status.dirty && !page.place) {
      if (!confirm('先把手动草稿保存成新版本，再告诉 AI？')) return;
      await commit({ type: 'save' });
    }
    setTool('q');
    const rows = [], errors = [];
    draft.issues.forEach((issue, i) => {
      if (issue.missing.length || issue.selection.bounds && !issue.text.trim()) {
        $('issues').children[i].classList.add('error');
        errors.push(`问题 ${i+1} ${issue.missing.length ? '请确认选区' : '还没写要求'}`);
      }
      if (issue.text.trim()) rows.push(issue);
    });
    if (errors.length) throw Error(errors.join('；'));
    if (draft.issues[draft.active].text !== text.value) throw Error('要求尚未保存，请核对后重试');
    const png = await screenshot(rows), crops = [];
    for (const [index, row] of rows.entries()) crops.push(row.selection.bounds ? await screenshot(rows, index) : null);
    const result = await api('send', { ...session(), png, crops });
    render(result.draft, true);
    if (page.work) { page.done = false; finishState(false); }
    await refresh();
  } catch (err) { notice(err.message); }
  finally { sending = false; $('editor').inert = false; updateForm(); }
};
$('messages').onclick = () => {
  selectTab($('chatTab'));
  $('thread').open = true;
  $('chatPage').scrollTop = 0;
};
$('back').onclick = () => enqueue(async () => location.assign((await api('home', {})).url));
function card(message) {
  const { id, status, count } = message;
  const article = element('article');
  if (message.comment) article.append(element('p', '补充说明：' + message.comment));
  if (message.response) { article.dataset.token = message.response.token; return responseCard(message, article); }
  const img = element('img'); img.src = `image/${id}`; img.alt = '发送的板子和选区';
  img.tabIndex = 0;
  const row = element('div'); row.className = 'row';
  const state = { request: '已发送', taken: 'AI 已收到', reply: '已回复' }[status];
  row.append(element('span', `${state} · ${count} 个问题`));
  const copy = button('复制给 AI', async () => {
    try { await navigator.clipboard.writeText((await api('copy', { id })).text); notice('已复制原话、选区和图片路径'); }
    catch { notice('复制失败，请允许访问剪贴板'); }
  });
  copy.className = 'copy'; row.append(copy);
  if (status === 'request') row.append(button('撤回', async () => {
    enqueue(async () => {
      await exitComparison();
      render(await api('withdraw', { ...session(), id }), true);
      text.focus();
      await refresh();
    });
  }));
  article.append(img, element('small', '发给 AI 的图'), element('p', message.text), row);
  return article;
}
const boardMoved = board => ['version','routesHash','boardHash','groupHash'].some(k => board[k] !== page.board[k]);
async function refresh() {
  try {
    const { live, messages, ai, since, board, done, place, aiArrange, sketches, jury } = await api('state');
    if (!$('five').hidden) {
      if (connection?.busy && !live.busy) stepStamp=undefined;
      await showStage({poll:true});
    }
    finishState(done);
    if (place) placeBar(place);
    else if (!$('aiArrange').disabled) $('aiArrange').checked = aiArrange;
    if (comparing && !messages.some(m => m.response?.token === comparing.token && !!m.decision === comparing.decided)) enqueue(exitComparison);
    sketchTick(sketches, board).catch(e => { sketchRev = undefined; console.warn(e.message); });
    if (!comparing && !sketch && !sending && !drag && !loading && boardMoved(board)) {
      loading = true;
      enqueue(async () => { try { await loadBoard(true); } finally { loading = false; } });
    }
    const sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
    document.body.classList.toggle('away', ai === 'away');
    $('ai').classList.remove('closed');
    $('ai').textContent = ai === 'waiting' ? 'AI 在等你说话' : ai === 'busy' ? `AI 正在改（${Math.floor(sec / 60)} 分 ${sec % 60} 秒）` : 'AI 不在，消息会先存着';
    document.body.classList.toggle('externalBusy', !live.connected && ai === 'busy');
    paintLive(live);
    paintJury(jury);
    const waiting = m => !!m.response && !m.decision;
    const replies = messages.filter(waiting);
    const count = replies.length;
    $('thread').hidden = !messages.length;
    syncTabs(replies);
    const signature = JSON.stringify(messages);
    if (signature === lastHistory) return;
    lastHistory = signature;
    const thread = $('thread'), chat = $('chatPage'), history = $('history');
    const top = chat.scrollTop;
    const active = comparing && [...history.children].find(el => el.dataset.token === comparing.token);
    const ordered = [...messages].sort((a,b) => Number(waiting(b)) - Number(waiting(a)));
    history.replaceChildren(...ordered.map(m => active && m.response?.token === comparing.token && !!m.decision === comparing.decided ? active : card(m)));
    $('messages').hidden = !count;
    $('messages').textContent = count + ' 条 AI 回复等你决定 →';
    $('total').textContent = count ? count + ' 条待决定' : messages.length;
    thread.classList.toggle('pending', !!count);
    if (!chat.hidden) chat.scrollTop = top;
    syncActions();
  } catch {
    $('ai').classList.add('closed');
    document.body.classList.remove('turn','working');
    if ($('passStep')) $('passStep').disabled = true;
    $('ai').textContent = '看板已关闭。双击 wishboard 文件夹里的“打开看板.cmd”，在最近的板子里点它就能接着用。';
  }
}
function finishState(done) {
  $('finish').hidden = !page.work;
  $('finish').disabled = !!(comparing || done || page.status.dirty);
  $('finish').textContent = done ? '已完成' : '完成';
}
$('finish').onclick = () => enqueue(async () => {
  await api('finish', session()); finishState(true); notice('已写回流水线');
});
async function loadBoard(updated = false, payload = null) {
  const next = payload || await api('board', {});
  const image = new DOMParser().parseFromString(next.svg, 'image/svg+xml').documentElement;
  if (image.localName !== 'svg') throw Error('布线图无效');
  dropSketch();
  if (page && boardMoved(next.board)) stepStamp = undefined; // 确认卡的小图跟着换
  page = next; svg = image; draft = next.draft;
  $('title').textContent = $('title').title = page.name;
  $('version').textContent = page.board.version;
  $('size').textContent = `${(page.width * 0.0254).toFixed(1)} × ${(page.height * 0.0254).toFixed(1)} mm`;
  mountBoard(svg);
  layerButtons();
  if (!updated) fit(); else showView();
  filter(false); render(draft, !updated);
  const missing = draft.issues.flatMap((issue,i) => issue.missing.map(id => `问题 ${i+1} 的 ${id}`));
  editorBoard(!!payload); finishState(page.done);
  if ((updated && !payload) || missing.length) notice(`板子已更新到 ${page.board.version}` + (missing.length ? `，未找到 ${missing.join('、')}` : ''));
}
async function init() {
  initLive(); editorInit(); sketchInit(); await loadBoard(); gestures();
  await showStage({n:Number(location.hash.slice(1)) || undefined});
  await refresh(); setInterval(refresh, 1200);
}
init().catch(e => { $('title').textContent = '无法打开板子'; notice(e.message); });
