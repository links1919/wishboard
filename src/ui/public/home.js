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
async function openBoard(id, upload, restart = false, fresh = null) {
  if (document.body.hasAttribute('inert')) return;
  document.body.inert = true;
  notice(upload ? '正在导入工程…' : fresh ? '正在新建原理图…' : '正在打开板子…');
  try {
    const { url } = upload ? await request('upload', { method: 'POST', body: upload,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(upload.name) } })
      : fresh ? await request('new', { method: 'POST', body: JSON.stringify(fresh), headers: { 'Content-Type': 'application/json' } })
      : await request('open', { method: 'POST', body: JSON.stringify({ id, restart }), headers: { 'Content-Type': 'application/json' } });
    location.assign(url);
  } catch (err) { notice(err.message); document.body.inert = false; }
}
function card({ id, name, at, pending }) {
  const el = document.createElement('button');
  const img = document.createElement('img'); img.src = `thumb/${id}`; img.alt = '';
  const label = document.createElement('b'); label.textContent = name;
  el.append(img, label);
  if (at) {
    const details = document.createElement('small');
    const date = new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    details.textContent = `上次打开 ${date} · ${pending} 条未回复`;
    el.append(details);
  }
  el.onclick = () => openBoard(id);
  if (at) return el;
  const sample = document.createElement('div'); sample.className = 'sample';
  const restart = document.createElement('button'); restart.className = 'restart';
  restart.textContent = '重新开始'; restart.title = '新建副本，保留旧的板子';
  restart.onclick = () => openBoard(id, null, true);
  sample.append(el, restart);
  return sample;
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
window.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
window.ondragleave = () => drop.classList.remove('over');
window.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); upload(e.dataTransfer.files[0]); };
window.onpageshow = async () => {
  document.body.inert = false; notice('');
  try {
    const { recent, samples } = await request('list');
    $('recent').replaceChildren(...recent.map(card));
    if (!recent.length) $('recent').textContent = '还没有板子。打开自己的工程，或者试试下面的示例。';
    $('samples').replaceChildren(...samples.map(card));
  } catch (err) { notice(err.message); }
};
