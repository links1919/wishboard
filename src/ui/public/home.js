'use strict';
const $ = id => document.getElementById(id);
const drop = $('drop'), file = $('file');
function notice(message) {
  $('notice').hidden = !message;
  $('notice').textContent = message;
}
async function request(route, options) {
  const res = await fetch(route, options);
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}
// 多板工程：列出板名让用户挑一块，原文件带着板名再传一次。
function chooseBoard(upload, boards) {
  const dialog = document.createElement('dialog'), title = document.createElement('h2'), note = document.createElement('p');
  dialog.className = 'boardPick';
  title.textContent = '选一块板导入';
  note.textContent = upload.name + ' 里有多块板，每次导入一块。';
  dialog.append(title, note);
  for (const name of boards) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = name; b.className = 'choice';
    b.onclick = () => { dialog.close(); openBoard(null, upload, false, null, name); };
    dialog.append(b);
  }
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.textContent = '取消'; cancel.onclick = () => dialog.close();
  dialog.append(cancel);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog); dialog.showModal();
}
async function openBoard(id, upload, restart = false, fresh = null, board = null) {
  if (document.body.hasAttribute('inert')) return;
  document.body.inert = true;
  notice(upload ? '正在导入工程…' : fresh ? '正在新建原理图…' : '正在打开板子…');
  try {
    const { url, boards } = upload ? await request('upload', { method: 'POST', body: upload,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(upload.name), ...(board && { 'X-Board': encodeURIComponent(board) }) } })
      : fresh ? await request('new', { method: 'POST', body: JSON.stringify(fresh), headers: { 'Content-Type': 'application/json' } })
      : await request('open', { method: 'POST', body: JSON.stringify({ id, restart }), headers: { 'Content-Type': 'application/json' } });
    if (boards) {
      notice(''); document.body.inert = false;
      return chooseBoard(upload, boards);
    }
    location.assign(url + (fresh ? '#draw' : ''));
  } catch (err) { notice(err.message); document.body.inert = false; }
}
// 字放在图内，随图居中，缩放后仍为 12px。
const emptyPreviews = new ResizeObserver(entries => {
  for (const {target:svg} of entries) {
    const scale = svg.getScreenCTM()?.a;
    if (scale > 0) svg.querySelector('.emptyLabel').setAttribute('font-size', 12 / scale);
  }
});
function markEmpty(svg, pcb) {
  const {x,y,width,height} = svg.viewBox.baseVal;
  const label = document.createElementNS(svg.namespaceURI, 'text');
  label.classList.add('emptyLabel');
  label.setAttribute('x', x + width / 2);
  label.setAttribute('y', y + height / 2);
  label.textContent = pcb ? '还没摆器件' : '还没画';
  svg.append(label);
  emptyPreviews.observe(svg);
}
// 每张图有自己的裁剪区，避免多块尺寸不同的板子引用第一个 SVG 的 id。
let serial = 0;
async function thumbnail(box) {
  const url = box.dataset.src;
  try {
    const response = await fetch(url);
    if (!response.ok) throw Error();
    const doc = new DOMParser().parseFromString(await response.text(), 'image/svg+xml');
    const svg = document.importNode(doc.documentElement, true);
    if (svg.localName !== 'svg' || !svg.hasAttribute('viewBox')) throw Error();
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.setAttribute('preserveAspectRatio', 'xMinYMax meet');
    const bounds = svg.querySelector('#board-clip rect');
    if (bounds) {
      box.classList.add('pcb');
      const prefix = 'thumb' + serial++ + '-';
      for (const node of svg.querySelectorAll('[id]')) node.id = prefix + node.id;
      for (const node of svg.querySelectorAll('[clip-path],[marker-end]')) {
        for (const attr of ['clip-path','marker-end']) {
          const value = node.getAttribute(attr);
          if (value) node.setAttribute(attr, value.replace('url(#', 'url(#' + prefix));
        }
      }
      // 板框裁剪区已扣除四边的 56 mil 留白和底部另留的说明区。
      svg.setAttribute('viewBox', ['x','y','width','height'].map(k => bounds.getAttribute(k)).join(' '));
    } else {
      svg.classList.add('paper');
    }
    if (!svg.querySelector(bounds ? '[data-kind="part"]' : '[data-ref]')) markEmpty(svg, !!bounds);
    box.replaceChildren(svg);
  } catch {
    const img = new Image();
    img.alt = '';
    img.src = url;
    box.replaceChildren(img);
  }
}
const previews = new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) if (isIntersecting) {
    previews.unobserve(target);
    thumbnail(target);
  }
}, {rootMargin:'300px'});
function card({ id, name, at, pending }) {
  const item = document.createElement('div'), box = document.createElement('div');
  const row = document.createElement('div'), open = document.createElement('button');
  const label = document.createElement('b'), phase = / · (原理图|摆放中|布线中)$/.exec(name);
  item.className = 'entry';
  box.className = 'preview';
  box.dataset.src = 'thumb/' + id;
  box.setAttribute('aria-hidden','true');
  previews.observe(box);
  row.className = 'caption';
  open.className = 'open';
  open.onclick = () => openBoard(id);
  label.textContent = phase ? name.slice(0, phase.index) : name;
  open.title = name;
  open.append(label);
  if (phase) open.append(' ', Object.assign(document.createElement('em'), {textContent:phase[1]}));
  row.append(open);
  item.append(box, row);
  if (at) {
    const details = document.createElement('small');
    const date = new Date(at).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
    details.textContent = '上次打开 ' + date;
    if (pending) details.append(Object.assign(document.createElement('span'), {textContent:' · ' + pending + ' 条在等 AI'}));
    item.append(details);
  } else {
    const restart = document.createElement('button');
    restart.className = 'restart';
    restart.textContent = '重新开始'; restart.title = '新建副本，保留旧的板子';
    restart.onclick = () => openBoard(id, null, true);
    row.append(restart);
  }
  return item;
}
// 新建后直接用上次的 AI 开工，所以在按钮下面写明这次用谁，点一下换另一个。
const makers = { codex: 'Codex', claude: 'Claude Code' };
function paintWho(provider) {
  if (!provider) return $('who').textContent = '第一次会先让你选用哪个 AI';
  const other = Object.keys(makers).find(k => k !== provider), change = document.createElement('button');
  change.type = 'button';
  change.textContent = '更改';
  change.title = '换成 ' + makers[other];
  change.onclick = async () => {
    try { await request('ai', { method: 'POST', body: JSON.stringify({ provider: other }), headers: { 'Content-Type': 'application/json' } }); paintWho(other); }
    catch (err) { notice(err.message); }
  };
  $('who').replaceChildren('用 ', Object.assign(document.createElement('b'), { textContent: makers[provider] }), ' · ', change);
}
function upload(f) {
  if (!f || !/\.epro2$/i.test(f.name)) return notice('请选择 .epro2 工程文件');
  if (f.size > 50 * 1024 ** 2) return notice('工程文件不能超过 50 MB');
  openBoard(null, f);
}
$('fresh').onsubmit = e => {
  e.preventDefault();
  openBoard(null, null, false, { name: $('freshName').value, wish: $('freshWish').value });
};
drop.onclick = () => file.click();
file.onchange = () => { upload(file.files[0]); file.value = ''; };
const prompt = drop.querySelector('span'), normal = prompt.textContent;
function highlight(active) {
  if (drop.classList.contains('over') === active) return;
  drop.classList.toggle('over', active);
  prompt.textContent = active ? '松手就导入' : normal;
}
window.ondragover = e => {
  e.preventDefault();
  highlight(e.dataTransfer.types.includes('Files'));
};
window.ondragleave = e => { if (!e.relatedTarget) highlight(false); };
window.ondrop = e => { e.preventDefault(); highlight(false); upload(e.dataTransfer.files[0]); };
window.onpageshow = async () => {
  document.body.inert = false; notice('');
  try {
    const { ai, recent, samples } = await request('list');
    paintWho(ai);
    previews.disconnect();
    emptyPreviews.disconnect();
    $('recent').replaceChildren(...recent.map(card));
    if (!recent.length) $('recent').textContent = '还没有板子。左边写一句话新建，或者打开下面的示例。';
    $('samples').replaceChildren(...samples.map(card));
  } catch (err) { notice(err.message); }
};
