'use strict';
// AI 的草稿：画布下方一条时间轴。只换画布上的图，正式板的数据一直不动；在草稿上点器件、写一句话发给 AI。
// sketch.mode：auto 正式板还空着，自动跟最新；live 用户要跟最新；still 停在这一版。
let sketch = null, sketchInfo, sketchBoard, sketchList = [], sketchRev, sketchAim = 0, sketchQuiet = false, sketchPlaying = null;
const sketchPages = new Map();
const sketchRow = no => sketchList.find(r => r.no === no);
const sketchMode = no => no !== sketchInfo.last ? 'still' : sketchInfo.follow === no ? 'auto' : 'live';

function sketchPage(row) {
  const key = row.no + ':' + row.routes;
  if (!sketchPages.has(key)) {
    const page = api('sketch/' + row.no);
    page.catch(() => sketchPages.delete(key));
    sketchPages.set(key, page);
    if (sketchPages.size > 24) sketchPages.delete(sketchPages.keys().next().value);
  }
  return sketchPages.get(key);
}
async function showSketch(no, mode) {
  const row = sketchRow(no);
  if (!row) return;
  sketchAim = no;
  paintSketchBar();
  const data = await sketchPage(row);
  await enqueue(() => {
    // 取图时又去了别的版本、开始对比，或正在拖动，就不换。
    if (sketchAim !== no || comparing || sending || drag && mode !== 'still') return;
    const image = new DOMParser().parseFromString(data.svg, 'image/svg+xml').documentElement;
    if (image.localName !== 'svg') throw Error('草稿图无效');
    if (!sketch) { stage.onpointercancel(); setTool('q'); }
    const ids = new Set(data.parts.map(p => p.ref));
    sketch = { no, routes: row.routes, mode, data, board: sketch?.board || svg, refs: new Set([...sketch?.refs || []].filter(ref => ids.has(ref))) };
    svg = image;
    document.body.classList.add('sketching');
    paintTip();
    mountBoard(svg);
    updateTabs();
    showView(); filter(false); paintSketchPicks(); paintSketchBar();
    hint('正式板没有动，点器件可以提意见');
  });
}
// 换回正式板。由 loadBoard 在换图之前调用。
function dropSketch() {
  const wasSketch = !!sketch;
  sketch = null; sketchAim = 0; sketchPlaying = null;
  document.body.classList.remove('sketching');
  if (wasSketch) { updateTabs(); paintSketchBar(); paintTip(); }
}
const leaveSketch = () => enqueue(async () => {
  if (!sketch) return;
  await loadBoard(true, boardMoved(sketchBoard) ? await api('board', {}) : { ...page, draft });
  paintSketchBar();
});

/** 每次轮询调用一次：清单变了就重取，该自动换图时换图。 */
async function sketchTick(info, board) {
  sketchInfo = info; sketchBoard = board;
  if (info && info.rev !== sketchRev) {
    const next = await api('sketches');
    sketchList = next.list; sketchRev = next.rev;
  }
  const reading = document.body.classList.contains('reading');
  if (sketch && (!info || reading || sketch.mode === 'auto' && !info.follow)) return leaveSketch();
  if (info && !comparing && !reading && !sending && !drag && !sketchPlaying) {
    const want = sketch ? { auto: info.follow, live: info.last, still: sketchAim }[sketch.mode]
      : sketchQuiet || document.activeElement === text ? 0 : info.follow;
    if (want && (want !== sketch?.no || sketchRow(want)?.routes !== sketch.routes)) await showSketch(want, sketch?.mode || 'auto');
  }
  paintSketchBar();
}

function sketchClock(at) {
  const d = new Date(at), time = d.toTimeString().slice(0, 5);
  return d.toDateString() === new Date().toDateString() ? time : d.getDate() + ' 日 ' + time;
}
function paintSketchBar() {
  const bar = $('sketchBar'), info = sketchInfo, on = !!sketchAim;
  bar.hidden = !info || !!comparing;
  $('sketchAsk').hidden = !sketch;
  $('tools').disabled = !!(sketch || comparing);
  if (bar.hidden) return;
  const row = sketchRow(sketchAim), at = sketchList.indexOf(row), text = $('sketchLabel');
  text.replaceChildren(row ? [sketch ? '' : '正在取图…', '第 ' + row.no + ' 版 / 共 ' + info.last + ' 版', sketchClock(row.at), row.cross == null ? '' : '交叉 ' + row.cross,
    row.vias == null ? '' : '过孔 ' + row.vias, row.missing ? '没摆 ' + row.missing : ''].filter(Boolean).join(' · ') : '共 ' + info.last + ' 版');
  if (row?.errors) {
    const bad = element('em', row.errors + ' 处错误');
    bad.className = 'worse';
    text.append(bad);
  }
  text.title = row ? '来源 ' + row.from + (row.open == null ? '' : '，试布 ' + row.routedFrom + '：' + (row.open ? '还有 ' + row.open + ' 个网络没连通' : '全部连通') + '，另有接地过孔 ' + row.groundVias + ' 个') : '';
  for (const id of ['sketchPrev', 'sketchSlide', 'sketchNext', 'sketchPlay']) $(id).hidden = !on;
  $('sketchSlide').max = sketchList.length - 1;
  $('sketchSlide').value = at;
  $('sketchPrev').disabled = at <= 0;
  $('sketchNext').disabled = at >= sketchList.length - 1;
  $('sketchPlay').textContent = sketchPlaying ? '暂停' : '播放';
  $('sketchLive').hidden = !on || sketchAim === info.last || !!sketchPlaying;
  $('sketchToggle').textContent = on ? '回到正式版' : '看草稿 · ' + info.last + ' 版';
}
const stepSketch = (index, mode) => {
  const row = sketchList[index];
  if (!row) return;
  sketchPlaying = null;
  showSketch(row.no, mode || sketchMode(row.no)).catch(e => notice(e.message));
};
async function playSketch() {
  if (sketchPlaying) { sketchPlaying = null; return paintSketchBar(); }
  const run = sketchPlaying = {};
  let i = sketchList.indexOf(sketchRow(sketchAim));
  if (i >= sketchList.length - 1) i = -1;
  try {
    while (sketchPlaying === run && ++i < sketchList.length) {
      const pause = new Promise(done => setTimeout(done, 800));
      await showSketch(sketchList[i].no, 'still');
      // 先取下一版，免得等网络时一顿一顿。
      if (sketchList[i + 1]) sketchPage(sketchList[i + 1]).catch(() => {});
      await pause;
    }
  } finally {
    if (sketchPlaying === run) {
      sketchPlaying = null;
      if (sketch) sketch.mode = sketchMode(sketch.no);
      paintSketchBar();
    }
  }
}

// ---------------------------------------------------------------- 画在草稿上的飞线、错误和选中框
function paintSketchLines() {
  svg.querySelector('.ratsnest')?.remove();
  const { lines, ground, bad, parts } = sketch.data, routed = !!sketch.routes;
  const layer = vector('g', { class: 'ratsnest', 'pointer-events': 'none' });
  if ($('ground').checked && (page.place || routed)) for (const l of ground) layer.append(pathLine(l.pair, '#2f855a', 1.2, '6 5'));
  for (const l of lines) layer.append(routed ? pathLine(l.pair, '#976006', 3, '11 6') : pathLine(l.pair, l.power ? '#dc6900' : '#2165bc', l.power ? 2.6 : 1.3));
  for (const { ref, bbox: b } of parts) if (bad.includes(ref)) {
    const [x, y] = xy(b.x1, b.y2);
    layer.append(vector('rect', { x, y, width: b.x2 - b.x1, height: b.y2 - b.y1, fill: '#ed2016', 'fill-opacity': .1, stroke: '#ed2016', 'stroke-width': 4 }));
  }
  svg.insertBefore(layer, svg.querySelector('.marks'));
}
function markSketch(pixels) {
  svg.querySelector('.marks')?.remove();
  const marks = vector('g', { class: 'marks', 'pointer-events': 'none' });
  for (const { ref, bbox: b } of sketch.data.parts) if (sketch.refs.has(ref)) {
    const [x, y] = xy(b.x1, b.y2);
    marks.append(vector('rect', { x, y, width: b.x2 - b.x1, height: b.y2 - b.y1, fill: '#00735f', 'fill-opacity': .16, stroke: '#00735f', 'stroke-width': Math.max(2.5, 2.6 / pixels) }),
      vector('text', { x, y: y - 5 / pixels, fill: '#00735f', stroke: 'white', 'stroke-width': 4 / pixels, 'paint-order': 'stroke', 'font-size': 15 / pixels, 'font-weight': 700 }, ref));
  }
  svg.append(marks);
}

// ---------------------------------------------------------------- 点选器件，写一句话
function pickSketch({ type, coords }) {
  const inside = type === 'point' ? ({ x1, y1, x2, y2 }) => coords[0] >= x1 && coords[0] <= x2 && coords[1] >= y1 && coords[1] <= y2
    : ({ x1, y1, x2, y2 }) => Math.min(coords[0], coords[2]) <= x2 && Math.max(coords[0], coords[2]) >= x1 && Math.min(coords[1], coords[3]) <= y2 && Math.max(coords[1], coords[3]) >= y1;
  if (!['point', 'box'].includes(type)) return;
  const area = ({ bbox: b }) => (b.x2 - b.x1) * (b.y2 - b.y1), { refs } = sketch;
  let hits = sketch.data.parts.filter(p => inside(p.bbox)).sort((a, b) => area(a) - area(b));
  if (type === 'point') hits = hits.slice(0, 1);
  for (const { ref } of hits) type === 'point' && refs.has(ref) ? refs.delete(ref) : refs.add(ref);
  sketch.hit = hits.length > 0;
  paintSketchPicks();
}
function paintSketchPicks() {
  // 选了东西或在写字，就停在这一版，免得说的是这版、发的是下一版。
  const busy = sketch.refs.size || $('sketchText').value.trim();
  if (busy && sketch.mode !== 'still') Object.assign(sketch, { mode: 'still', resume: true });
  else if (!busy && sketch.resume) Object.assign(sketch, { mode: sketchInfo?.follow ? 'auto' : 'live', resume: false });
  markSketch(svg.getScreenCTM().a);
  $('sketchTitle').textContent = '对第 ' + sketch.no + ' 版草稿说一句';
  const drop = ref => { sketch.refs.delete(ref); paintSketchPicks(); };
  $('sketchPicked').replaceChildren(...[...sketch.refs].map(ref => button(ref + ' ×', () => drop(ref))));
  $('sketchSend').disabled = !$('sketchText').value.trim();
  paintSketchBar();
}
function sketchKey(e) {
  if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  const at = sketchList.indexOf(sketchRow(sketchAim));
  if (e.key === 'ArrowLeft') stepSketch(at - 1);
  else if (e.key === 'ArrowRight') stepSketch(at + 1);
  else if (e.key === 'Escape') { if (drag) stage.onpointercancel(); else { sketch.refs.clear(); paintSketchPicks(); } }
  else return;
  e.preventDefault();
}
function sketchInit() {
  $('sketchSlide').oninput = e => stepSketch(Number(e.target.value));
  $('sketchPrev').onclick = () => stepSketch(sketchList.indexOf(sketchRow(sketchAim)) - 1);
  $('sketchNext').onclick = () => stepSketch(sketchList.indexOf(sketchRow(sketchAim)) + 1);
  $('sketchPlay').onclick = () => playSketch().catch(e => notice(e.message));
  $('sketchLive').onclick = () => stepSketch(sketchList.indexOf(sketchRow(sketchInfo.follow || sketchInfo.last)), sketchInfo.follow ? 'auto' : 'live');
  $('sketchToggle').onclick = () => {
    sketchQuiet = !!sketchAim;
    if (sketch) return leaveSketch();
    if (sketchAim) { sketchAim = 0; return paintSketchBar(); }
    stepSketch(sketchList.length - 1);
  };
  $('sketchText').oninput = paintSketchPicks;
  $('sketchText').onkeydown = e => { if (e.ctrlKey && e.key === 'Enter') $('sketchSend').click(); };
  $('sketchSend').onclick = async () => {
    const words = $('sketchText').value.trim();
    if (!words || !sketch) return;
    $('sketchSend').disabled = true;
    try {
      const { busy } = await api('sketch', { no: sketch.no, refs: [...sketch.refs], text: words });
      $('sketchText').value = '';
      sketch?.refs.clear();
      notice(!connection?.connected ? '已记下，连接 AI 后就会送到' : busy ? '已发给 AI，排队中' : '已发给 AI');
      await refresh();
    } catch (e) { notice(e.message); }
    finally { if (sketch) paintSketchPicks(); }
  };
}
