'use strict';
const $ = id => document.getElementById(id);
const stage = $('stage'), text = $('text');
const picks = { refs:new Set(), nets:new Set() };
let sch, sheet, svg, view, home, zoom = 1, watching, against = '', drag, noticeTimer, stepStamp, forceNext = false, busy = false;

async function api(route, data) {
  const response = await fetch(route, data ? { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(data) } : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}
function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 5000);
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
function shape(name, attrs, content) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (content != null) el.textContent = content;
  return el;
}
// 一次只做一件事，出错照实说。
async function act(fn) {
  if (busy) return;
  busy = true;
  try { return await fn(); } catch (e) { notice(e.message); } finally { busy = false; }
}

// ---------------------------------------------------------------- 图
function moveView() {
  svg.setAttribute('viewBox', [view.x, view.y, view.w, view.h].join(' '));
  $('scale').value = Math.round(zoom * 100) + '%';
}
function fit() { zoom = 1; view = { ...home }; moveView(); }
function scaleBy(factor, at = { x:view.x + view.w / 2, y:view.y + view.h / 2 }) {
  const next = Math.max(.5, Math.min(24, zoom * factor)), k = zoom / next;
  view = { x:at.x - (at.x - view.x) * k, y:at.y - (at.y - view.y) * k, w:view.w * k, h:view.h * k };
  zoom = next;
  moveView();
}
function goTo([x, y], size = 320) {
  zoom = Math.max(1, home.w / size);
  view = { x:x - home.w / zoom / 2, y:y - home.h / zoom / 2, w:home.w / zoom, h:home.h / zoom };
  moveView();
}
const pointOf = e => new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
function paintPicks() {
  svg.querySelector('.picks')?.remove();
  const layer = shape('g', { class:'picks', 'pointer-events':'none' });
  for (const { ref, box:[x1, y1, x2, y2] } of sheet.shown) if (picks.refs.has(ref))
    layer.append(shape('rect', { x:x1 - 5, y:y1 - 5, width:x2 - x1 + 10, height:y2 - y1 + 10, rx:4, 'vector-effect':'non-scaling-stroke' }));
  svg.append(layer);
  for (const g of svg.querySelectorAll('[data-net]')) g.classList.toggle('chosen', picks.nets.has(g.dataset.net));
  const bar = $('picked'), chips = [];
  for (const ref of picks.refs) {
    const p = sheet.shown.find(p => p.ref === ref);
    chips.push(['refs', ref, [ref, p?.value || p?.name].filter(Boolean).join(' '), p?.code]);
  }
  for (const net of picks.nets) {
    const pins = sheet.nets[net] || [];
    // N_ 开头的是没起名的线，写两头的引脚更好认。
    chips.push(['nets', net, /^N_/.test(net) ? '导线 ' + pins.slice(0, 2).join('–') : '网络 ' + net, pins.length + ' 个引脚：' + pins.slice(0, 20).join('、')]);
  }
  bar.hidden = !chips.length;
  bar.replaceChildren(...chips.map(([kind, id, label, tip]) => {
    const b = button('', () => { picks[kind].delete(id); paintPicks(); });
    b.append(element('span', label), ' ×');
    b.title = tip ? label + ' · ' + tip : label;
    b.setAttribute('aria-label', '移除 ' + label);
    return b;
  }));
}
function toggle(kind, id) { if (!picks[kind].delete(id)) picks[kind].add(id); }
// 导线很细，点在附近几个像素内也算。
function hit(e) {
  for (const [dx, dy] of [[0,0],[0,-4],[0,4],[-4,0],[4,0],[-5,-5],[5,5],[5,-5],[-5,5]]) {
    const g = document.elementFromPoint(e.clientX + dx, e.clientY + dy)?.closest?.('#stage [data-ref],#stage [data-net]');
    if (g) return g.dataset.ref ? ['refs', g.dataset.ref] : ['nets', g.dataset.net];
  }
  const p = pointOf(e), inside = sheet.shown.filter(({ box:[x1, y1, x2, y2] }) => p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2);
  const area = ({ box:[x1, y1, x2, y2] }) => (x2 - x1) * (y2 - y1);
  return inside.length ? ['refs', inside.sort((a, b) => area(a) - area(b))[0].ref] : null;
}
function gestures() {
  stage.onwheel = e => { e.preventDefault(); if (svg) scaleBy(e.deltaY < 0 ? 1.18 : 1 / 1.18, pointOf(e)); };
  stage.oncontextmenu = e => e.preventDefault();
  stage.onpointerdown = e => {
    if (!svg) return;
    stage.setPointerCapture(e.pointerId);
    const at = pointOf(e);
    drag = { pan:e.button !== 0, x:e.clientX, y:e.clientY, at, view:{ ...view }, k:svg.getScreenCTM().a };
    if (drag.pan) { e.preventDefault(); stage.classList.add('pan'); }
  };
  stage.onpointermove = e => {
    if (!drag) return;
    if (drag.pan) {
      view = { ...drag.view, x:drag.view.x - (e.clientX - drag.x) / drag.k, y:drag.view.y - (e.clientY - drag.y) / drag.k };
      return moveView();
    }
    if (!drag.box && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
    drag.box ??= svg.appendChild(shape('rect', { class:'lasso', 'vector-effect':'non-scaling-stroke' }));
    const p = pointOf(e), r = [Math.min(p.x, drag.at.x), Math.min(p.y, drag.at.y), Math.max(p.x, drag.at.x), Math.max(p.y, drag.at.y)];
    drag.rect = r;
    for (const [k, v] of Object.entries({ x:r[0], y:r[1], width:r[2] - r[0], height:r[3] - r[1] })) drag.box.setAttribute(k, v);
  };
  stage.onpointerup = e => {
    const d = drag;
    drag = null;
    stage.classList.remove('pan');
    if (!d || d.pan) return;
    if (d.box) {
      d.box.remove();
      const [x1, y1, x2, y2] = d.rect;
      for (const { ref, box } of sheet.shown) {
        const x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
        if (x >= x1 && x <= x2 && y >= y1 && y <= y2) picks.refs.add(ref);
      }
    } else {
      const found = hit(e);
      if (!found) return;
      toggle(...found);
    }
    paintPicks();
  };
  stage.onpointercancel = () => { drag?.box?.remove(); drag = null; stage.classList.remove('pan'); };
  stage.ondblclick = e => { if (svg && !hit(e)) fit(); };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    picks.refs.clear(); picks.nets.clear();
    if (svg) paintPicks();
  });
}

const rowOf = v => sch.versions.find(x => x.v === v);
const other = () => against === 'from' ? rowOf(watching)?.from : against === 'confirmed' ? sch.confirmed : null;
async function load(v, keep = false) {
  watching = v;
  if (against && (other() === v || !other())) against = '';
  const next = await api('sheet', { v, against:other() || undefined, page:sheet?.pages.includes($('pages').value) ? $('pages').value : undefined });
  if (watching !== v) return;
  sheet = next;
  const doc = new DOMParser().parseFromString(sheet.svg, 'image/svg+xml');
  // 没放大过就跟着新图重新铺满，放大看细节时停在原处。
  const old = keep && view && (zoom !== 1 || view.x !== home.x || view.y !== home.y) ? { view, zoom } : null;
  svg = document.importNode(doc.documentElement, true);
  svg.removeAttribute('width'); svg.removeAttribute('height');
  const [x, y, w, h] = svg.getAttribute('viewBox').split(' ').map(Number);
  home = { x, y, w, h };
  svg.classList.add('paper');
  // 原始图框可能比按内容生成的纸张大。坐标内移，给放大的字留出上下边距。
  const ticks = svg.querySelectorAll(':scope > text[fill="#888"][x]');
  for (const tick of ticks) {
    if (tick.getAttribute('text-anchor') === 'middle') {
      const inset = tick.textContent.length * 5;
      tick.setAttribute('x', Math.max(x+inset, Math.min(x+w-inset, Number(tick.getAttribute('x')))));
      tick.setAttribute('y', Number(tick.getAttribute('y')) < y+h/2 ? y+20 : y+h-9);
    } else {
      tick.setAttribute('x', tick.getAttribute('text-anchor') === 'start' ? x+6 : x+w-6);
    }
  }
  if (sheet.title) {
    const [x1, y1, x2, y2] = sheet.title, g = shape('g', { class:'titleBlock', 'pointer-events':'none' });
    g.append(shape('rect', { x:x1, y:y1, width:x2 - x1, height:y2 - y1 }), shape('text', { x:(x1 + x2) / 2, y:(y1 + y2) / 2, 'text-anchor':'middle' }, '标题栏，这里不放器件'));
    // 放在底色和网格上面、器件下面。
    svg.insertBefore(g, svg.querySelector(':scope > :is(polygon,polyline,g,text[transform])'));
  }
  for (const tick of ticks) svg.append(tick);
  const clip = shape('clipPath', {id:'sheetBounds'}), content = shape('g', {'clip-path':'url(#sheetBounds)'});
  clip.append(shape('rect', {x,y,width:w,height:h}));
  while (svg.firstChild) content.append(svg.firstChild);
  svg.append(clip,content);
  stage.replaceChildren(svg);
  const blank = !sheet.shown.length && !sheet.svg.includes('data-removed');
  if (blank) {
    const note = element('div');
    note.className = 'blankNote';
    note.append(element('b', '还是一张空图'), element('p', sch.wish ? '需求：' + sch.wish : ''), element('p'));
    stage.append(note);
  }
  if (old) { ({ view, zoom } = old); moveView(); } else fit();
  for (const ref of picks.refs) if (!sheet.shown.some(p => p.ref === ref)) picks.refs.delete(ref);
  for (const net of picks.nets) if (!Object.hasOwn(sheet.nets, net)) picks.nets.delete(net);
  $('pagePicker').hidden = sheet.pages.length < 2;
  $('pages').replaceChildren(...sheet.pages.map(p => new Option(p, p, false, p === sheet.page)));
  $('size').value = sheet.shown.length + ' 个器件 · ' + Object.keys(sheet.nets).length + ' 个网络';
  forceNext = false;
  paint();
  paintPicks();
}

// ---------------------------------------------------------------- 右侧
function paintBar() {
  const bar = $('five'), here = button('原理图', () => act(() => load(sch.current)));
  here.setAttribute('aria-pressed', true);
  here.setAttribute('aria-current','step');
  stepLabel(here, !sch.confirmed ? '进行中' : sch.confirmed === sch.current ? '已确认' : sch.current + ' 还没带到板子');
  bar.replaceChildren(here);
  const steps = sch.board?.steps || ['看懂电路','模块落位','小件就位','模块互连','检查交付'].map(name => ({ name, state:'确认原理图后开始' }));
  steps.forEach((s, i) => {
    const tab = button((i + 1) + '  ' + s.name, () => act(async () => { const { url, step } = await api('goto', { n:i + 1 }); location.assign(url + '#' + step); }));
    tab.disabled = !sch.board || s.state === '跳过';
    stepLabel(tab, s.state);
    if (!sch.board) tab.querySelector('small').remove();
    bar.append(tab);
  });
}
function paintGate() {
  const gate = $('decision'), box = element('section'), current = watching === sch.current, same = sch.board && sch.confirmed === sch.current;
  box.className = 'confirmation';
  const errors = sheet.errors.length, empty = !sheet.parts;
  if (current && !same && !empty) {
    const tip = element('p');
    tip.id = 'stepTip';
    tip.dataset.ok = String(!errors);
    box.append(tip);
  }
  if (!current) {
    box.append(element('b', '正在看 ' + watching + '，当前版是 ' + sch.current), element('p', '想用回这一版就点「用这一版」，后来的版本都留着。'),
      Object.assign(button('用这一版', () => act(async () => { sch = await api('use', { v:watching }); await load(watching, true); notice('当前版换成 ' + watching); })), { className:'primary' }),
      button('回到 ' + sch.current, () => act(() => load(sch.current, true))));
  } else if (same) {
    box.append(element('b', '板子用的就是 ' + sch.current), element('p', '要改电路就在下面告诉 AI。改好后在这里把改动带到板子，没动到的摆放和走线会保留。'));
  } else {
    box.append(element('b', empty ? '还没有画' : errors ? '检查有 ' + errors + ' 处错误' : sch.board ? sch.current + ' 改好了，还没带到板子' : sch.current + ' 画好了，等你确认'));
    box.append(element('p', empty ? '在下方补充要求，告诉 AI 怎么画。'
      : errors ? '点下面的错误看在哪里，也可以让 AI 来改。'
      : sch.board ? '带过去之前，会先列出对摆放和走线的影响。'
      : '核对电路和器件，确认后 AI 接着画板子。'));
    if (!empty && sch.waiting.length) box.append(element('p', '现在确认将跳过 ' + sch.waiting.length + ' 条待处理要求。'));
    const go = button(errors && forceNext ? '还有 ' + errors + ' 处错误，仍然确认' : sch.board ? '确认，把改动带到板子' : '确认原理图，开始画 PCB', submit);
    go.id = 'passStep';
    if (errors) go.dataset.errors = String(errors);
    go.classList.toggle('warn', !!errors && forceNext);
    if (!empty) box.append(go);
  }
  gate.replaceChildren(box);
  paintTip();
  juryNote();
}
async function submit() {
  const errors = sheet.errors.length;
  if (errors && !forceNext) { forceNext = true; paintGate(); return notice('检查还有 ' + errors + ' 处错误，要带着错误继续就再点一次'); }
  if (!sch.board) return act(pass);
  await act(async () => {
    $('passStep').dataset.sending = 'true';
    $('passStep').disabled = true;
    $('passStep').textContent = '正在算对板子的影响…';
    try {
      const { text:report } = await api('preview', { v:sch.current });
      $('impactText').replaceChildren(...report.split('\n').filter(s => s.trim() && !/^# /.test(s)).map(s =>
        element(/^## /.test(s) ? 'h3' : /^- /.test(s) ? 'li' : 'p', s.replace(/^(## |- )/, '').replace(/\*\*/g, ''))));
      $('impactError').textContent = '';
      $('impact').showModal();
    } finally { paintGate(); }
  });
}
async function pass() {
  const { url, step, errors } = await api('confirm', { v:sch.current, force:forceNext });
  if (errors) { forceNext = true; return paintGate(); }
  location.assign(url + '#' + step);
}
function paintChecks() {
  const box = $('checks'), rows = [], advice = element('details');
  advice.open = !!box.querySelector('details[open]');
  advice.append(element('summary',sheet.advice.length + ' 条提醒'));
  box.dataset.failed = sheet.errors.length || '';
  box.dataset.empty = String(!sheet.parts);
  for (const [items, kind] of [[sheet.errors, 'unmet'], [sheet.advice, 'tip']]) for (const i of items) {
    const b = button(i.text, () => act(async () => {
      if (i.page && i.page !== sheet.page) { $('pages').value = i.page; await load(watching, true); }
      picks.refs.clear(); picks.nets.clear();
      for (const id of i.refs || []) if (sheet.shown.some(p => p.ref === id)) picks.refs.add(id); else if (Object.hasOwn(sheet.nets, id)) picks.nets.add(id);
      paintPicks();
      if (i.at) goTo(i.at);
    }));
    b.className = kind;
    b.title = i.at ? '点一下定位' : '';
    if (kind === 'tip') advice.append(b); else rows.push(b);
  }
  if (!sheet.parts) return box.replaceChildren(element('small','画了以后自动检查'));
  const head = element('h2',sheet.errors.length ? sheet.errors.length + ' 处错误' : sheet.advice.length ? '没有错误' : '没有发现问题');
  head.className = sheet.errors.length ? 'worse' : 'met';
  box.replaceChildren(head, ...rows);
  if (sheet.advice.length) box.append(advice);
}
function paintVersions() {
  $('total').textContent = sch.versions.length;
  const opened = new Set([...$('versionList').querySelectorAll('details[open]')].map(d => d.dataset.v));
  $('versionList').replaceChildren(...[...sch.versions].reverse().map(x => {
    const li = element('li'), top = element('div');
    li.classList.toggle('watching', x.v === watching);
    top.append(element('b', x.v));
    if (x.v === sch.current) top.append(element('em', '当前'));
    if (x.v === sch.confirmed) top.append(element('em', '已确认'));
    top.append(element('small', x.who + ' · ' + new Date(x.at).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false })));
    if (x.v !== watching) top.append(button('看这一版', () => act(() => load(x.v, true))));
    li.append(top);
    if (x.note) li.append(element('p', x.note));
    if (x.did.length) {
      const more = element('details');
      more.dataset.v = x.v;
      more.open = opened.has(x.v);
      more.append(element('summary', '做了 ' + x.did.length + ' 步'), ...x.did.map(s => {
      const row = element('div', s);
      row.className = s.startsWith('加了：') ? 'new' : s.startsWith('删了：') ? 'del' : /^(改了|挪了|网络)/.test(s) ? 'mod' : '';
      return row;
    }));
      li.append(more);
    }
    return li;
  }));
}
function paint() {
  const note = stage.querySelector('.blankNote');
  if (note) note.lastChild.textContent = !connection?.connected ? '点「连接 AI」，让它按需求画出第一版。'
    : connection.busy || connection.queued ? 'AI 正在画，交出第一版后会自动显示。' : '在右栏写下要求，点「告诉 AI」开始画。';
  document.title = sch.name + ' · 原理图';
  $('title').textContent = sch.name;
  $('version').textContent = watching;
  const row = rowOf(watching);
  $('hint').textContent = watching + (watching === sch.current ? ' · 当前版' : ' · 旧版') + (row?.note ? ' · ' + row.note : '');
  $('hint').title = $('hint').textContent;
  const with_ = other();
  for (const b of $('layers').children) {
    const base = b.dataset.against === 'from' ? row?.from : b.dataset.against === 'confirmed' ? sch.confirmed : '-';
    b.setAttribute('aria-pressed', b.dataset.against === against);
    b.disabled = !base || base === watching;
    b.title = b.disabled ? '没有可比的版本' : base === '-' ? '' : '和 ' + base + ' 比';
  }
  $('legend').hidden = $('diff').hidden = !with_ || !sheet.against;
  if (sheet.against) {
    $('diffWith').textContent = sheet.against + ' → ' + watching;
    $('diffText').replaceChildren(...sheet.diff.split('\n').map(s => {
      const row = element('div', s);
      row.className = s.startsWith('加了：') ? 'new' : s.startsWith('删了：') ? 'del' : /^(改了|挪了|网络)/.test(s) ? 'mod' : '';
      return row;
    }));
  }
  paintBar(); paintGate(); paintChecks(); paintVersions(); paintWaiting(); syncTabs([]);
  liveState = connectionState(connection);
}
function paintWaiting() {
  const box = $('waiting'), rows = connection?.busy || connection?.queued ? [] : sch.waiting;
  box.hidden = !rows.length;
  if (!rows.length) return box.replaceChildren();
  const pending = element('span', rows.length + ' 条要求在等 AI · ' + rows.at(-1).text);
  pending.title = rows.map(row => row.text).join('\n');
  box.replaceChildren(pending,
    button('复制给 AI', () => act(async () => { await navigator.clipboard.writeText((await api('copy', {})).text); notice('已复制，粘贴给这台电脑上的 AI'); })),
    button('撤回最后一条', () => act(async () => { sch = await api('withdraw', { id:sch.waiting.at(-1).id }); paintWaiting(); paintGate(); })));
}

// ---------------------------------------------------------------- 刷新和按钮
let liveState;
const connectionState = s => [s.busy, s.queued, s.connected].join();
async function refresh() {
  let data;
  try { data = await api('state'); } catch {
    $('ai').classList.add('closed');
    $('ai').textContent = '看板已关闭。双击 wishboard 文件夹里的“打开看板.cmd”，在最近的板子里点它就能接着用。';
    return;
  }
  const { live, sch:next, jury } = data;
  $('ai').classList.remove('closed');
  if (!live.connected) document.body.classList.add('away');
  const before = sch;
  sch = next;
  paintLive(live);
  if (sheet) {
    paintJury(jury);
    syncTabs([]);
  }
  const born = before && !before.board && sch.board;
  // 一口气画完时 AI 自己过了第 0 步，页面跟着去看板。
  if (born && !busy) return act(async () => { const { url, step } = await api('goto', { n:sch.board.step }); location.assign(url + '#' + step); });
  if (!sheet || busy) return;
  const moved = before.current !== sch.current;
  if (moved && watching === before.current) {
    const first = !sheet.shown.length;
    await act(() => load(sch.current, !first));
    notice('AI 交了新的一版 ' + sch.current);
  } else if (JSON.stringify(before) !== JSON.stringify(sch) || liveState !== connectionState(live)) {
    if (moved) notice('有新的一版 ' + sch.current + '，你在看的是 ' + watching);
    paint();
  }
}
function wire() {
  $('back').onclick = () => act(async () => location.assign((await api('home', {})).url));
  $('fit').onclick = fit;
  $('plus').onclick = () => scaleBy(1.25);
  $('minus').onclick = () => scaleBy(1 / 1.25);
  $('pages').onchange = () => act(() => load(watching));
  for (const b of $('layers').children) b.onclick = () => act(async () => {
    against = b.dataset.against;
    await load(watching, true);
    if (against) {
      selectTab($('versionTab'));
      $('versionPage').scrollTop = 0;
    }
  });
  $('export').onclick = () => act(async () => {
    const res = await fetch('export', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ v:watching }) });
    if (!res.ok) throw Error((await res.json()).error);
    const a = element('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = sch.name + '-' + watching + '.epro2';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    notice('已导出 ' + watching + '，可以在嘉立创 EDA 专业版里打开');
  });
  const typed = () => { $('counter').textContent = text.value.length ? text.value.length + ' / 1000' : ''; $('send').disabled = !text.value.trim(); };
  text.oninput = typed;
  text.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('ask').requestSubmit(); };
  $('ask').onsubmit = e => {
    e.preventDefault();
    if (!text.value.trim()) return;
    if (watching !== sch.current) return notice('AI 会在当前版 ' + sch.current + ' 上改。先点「用这一版」或回到当前版');
    act(async () => {
      sch = await api('send', { text:text.value, refs:[...picks.refs], nets:[...picks.nets] });
      text.value = '';
      picks.refs.clear(); picks.nets.clear();
      typed(); paintPicks(); paintWaiting(); paintGate();
      notice(connection?.connected ? '已告诉 AI' : '已存下，连接 AI 后它会接着做');
    });
  };
  $('impactNo').onclick = () => $('impact').close();
  $('impactYes').onclick = () => act(async () => {
    $('impactYes').disabled = true;
    $('impactError').textContent = '';
    // 出错留在弹窗里，按原因处理完可以直接再点一次
    try { await pass(); } catch (e) { $('impactError').textContent = '没带成：' + e.message; } finally { $('impactYes').disabled = false; }
  });
}
async function init() {
  initLive(); gestures(); wire();
  const data = await api('state');
  sch = data.sch;
  if (!data.live.connected) document.body.classList.add('away');
  paintLive(data.live);
  await load(sch.current);
  await refresh();
  setInterval(refresh, 1200);
  if (location.hash === '#draw') {
    history.replaceState(null, '', location.pathname); // 刷新页面不再开工
    await startDrawing();
  }
}
if (document.body.classList.contains('sch')) init().catch(e => { $('title').textContent = '无法打开原理图'; notice(e.message); });
