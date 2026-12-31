'use strict';
// 陪审团的意见：看板和原理图页共用。只提意见，采纳了才告诉画板的 AI。
let juryNow, juryLast = '', juryOn = null, juryWants = false;
const juryEdits = new Map(); // 用户改过、还没采纳的话
const juryNames = { codex: 'Codex', claude: 'Claude Code' };
const juryTime = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + s % 60 + ' 秒'; };
const juryTokens = n => n == null ? '' : ' · 用了 ' + (n < 10000 ? n : (n / 10000).toFixed(n < 1e6 ? 1 : 0) + ' 万') + ' token';
const juryDo = async body => { try { paintJury(await api('jury', body)); } catch (e) { notice(e.message); } };

function juryLook() {
  if (juryNow.ready) return juryDo({ action: 'look' });
  // 从没连过 AI，先让用户看过程序和权限，存好就开始看。
  juryWants = true;
  $('linkAI').click();
}

// ---------------------------------------------------------------- 板上高亮
const juryBoxes = refs => document.body.classList.contains('sch')
  ? sheet.shown.filter(p => refs.includes(p.ref)).map(({ ref, box: [x1, y1, x2, y2] }) => ({ ref, x: x1, y: y1, w: x2 - x1, h: y2 - y1 }))
  : page.info.parts.filter(p => refs.includes(p.ref)).map(({ ref, bbox: b }) => { const [x, y] = xy(b.x1, b.y2); return { ref, x, y, w: b.x2 - b.x1, h: b.y2 - b.y1 }; });
function juryMark() {
  svg?.querySelector('.juryMarks')?.remove();
  if (!svg || !juryOn || document.body.matches('.sketching,.reading')) return;
  const boxes = juryBoxes(juryOn.refs), { x, y, width, height } = svg.viewBox.baseVal, ns = 'http://www.w3.org/2000/svg', pad = 8;
  if (!boxes.length) return;
  // 四周压暗，只留涉及的器件；带 pcb-overlay 的图形不会进发给 AI 的截图。
  const layer = document.createElementNS(ns, 'g'), shade = document.createElementNS(ns, 'path'), big = 4 * Math.max(width, height);
  const hole = b => `M${b.x - pad} ${b.y - pad}h${b.w + 2 * pad}v${b.h + 2 * pad}h${-b.w - 2 * pad}z`;
  layer.setAttribute('class', 'pcb-overlay juryMarks');
  shade.setAttribute('d', `M${x - big} ${y - big}h${2 * big + width}v${2 * big + height}h${-2 * big - width}z` + boxes.map(hole).join(''));
  shade.setAttribute('class', 'shade');
  layer.append(shade);
  for (const b of boxes) {
    const edge = document.createElementNS(ns, 'path');
    edge.setAttribute('d', hole(b));
    layer.append(edge);
  }
  svg.append(layer);
}
async function juryShow(key, refs = []) {
  juryOn = !key || juryOn?.key === key ? null : { key, refs };
  for (const card of $('jury').querySelectorAll('.opinion')) card.classList.toggle('current', card.dataset.key === juryOn?.key);
  if (juryOn) {
    if (document.body.classList.contains('sketching')) await leaveSketch(); // 意见说的是正式板
    if (svg) fit();
    if (!document.body.classList.contains('reading') && !juryBoxes(refs).length) notice(refs.length ? '现在这张图上没有它说的器件' : '这条说的是整块板');
  }
  juryMark();
}

// ---------------------------------------------------------------- 一条意见
function juryCard(round, i, connected) {
  const key = round.id + ':' + i.no, card = element('article'), title = button(i.title, () => juryShow(key, i.refs)), open = !i.state;
  card.className = 'opinion' + (i.state ? ' ' + i.state : '') + (juryOn?.key === key ? ' current' : '');
  card.dataset.key = key;
  title.className = 'say';
  title.title = '点一下，在图上看是哪里';
  card.onclick = e => { if (!e.target.closest('button,textarea')) juryShow(key, i.refs); };
  card.append(title);
  if (open && i.why) card.append(element('p', i.why));
  const act = element('div');
  act.className = 'actions';
  if (i.state === 'taken') {
    if (i.said) card.append(element('small', '你改成：' + i.said));
    act.append(element('b', i.told || connected ? '已采纳，已告诉 AI' : '已采纳，连上 AI 就告诉它'));
  } else {
    const adopt = button(open ? '采纳' : '还是采纳', () => {
      juryOn = null;
      juryDo({ action: 'adopt', id: round.id, items: [i.no], edits: juryEdits.has(key) ? { [i.no]: juryEdits.get(key) } : {} });
    });
    adopt.className = 'primary';
    if (open) {
      const how = element('p', '怎么改：' + (i.how || '由 AI 定')), fact = element('small', i.cost ? '代价：' + i.cost + ' ' : '');
      fact.append(element('b', i.sure ? '查实了' : '估计'));
      const field = element('textarea');
      field.maxLength = 500; field.value = juryEdits.get(key) ?? i.how; field.hidden = !juryEdits.has(key);
      field.setAttribute('aria-label', '想怎么改');
      field.oninput = () => juryEdits.set(key, field.value);
      const change = button('改一句', () => { juryEdits.set(key, field.value); how.hidden = true; field.hidden = false; change.hidden = true; field.focus(); });
      how.hidden = change.hidden = !field.hidden;
      card.append(how, field, fact);
      if (i.detail) {
        const more = element('small', '给 AI 的细节：' + i.detail);
        more.className = 'detail';
        card.append(more);
      }
      act.append(adopt, button('不用', () => { if (juryOn?.key === key) juryShow(null); juryDo({ action: 'drop', id: round.id, items: [i.no] }); }), change);
    } else act.append(element('small', '你说不用'), adopt);
  }
  card.append(act);
  return card;
}
function juryRound(round, connected) {
  const box = element('div'), left = round.items.filter(i => !i.state);
  box.className = 'round';
  const head = element('div'), note = { done: round.items.length ? '' : '没有看出值得改的。', unclear: '这次没看出结果，可以再点一次。', stopped: '你停下了，这次没有意见。', failed: round.error }[round.state];
  head.className = 'about';
  head.append(element('small', '看的是 ' + round.label + ' · ' + juryTime(round.elapsed) + juryTokens(round.tokens) + (round.provider ? ' · ' + juryNames[round.provider] : '')));
  if (round.old) head.append(element('em', '是对上一版说的'));
  box.append(head);
  if (note) box.append(element('p', note));
  box.append(...round.items.map(i => juryCard(round, i, connected)));
  if (left.length > 1) {
    const all = button('全部采纳（' + left.length + ' 条）', () => {
      juryOn = null;
      juryDo({ action: 'adopt', id: round.id, items: left.map(i => i.no), edits: Object.fromEntries(left.filter(i => juryEdits.has(round.id + ':' + i.no)).map(i => [i.no, juryEdits.get(round.id + ':' + i.no)])) });
    });
    all.className = 'all';
    box.append(all);
  }
  return box;
}

// 意见在单独的分页里，所以在确认卡里也提一句，点了就过去。
function juryNote() {
  const box = document.querySelector('.confirmation'), old = $('seeJury'), now = juryNow?.rounds[0];
  const left = now && !now.old ? now.items.filter(i => !i.state).length : 0;
  const say = juryNow?.run ? '陪审团正在看' + ($('passStep') ? '，不想等可以直接确认' : '') : left ? '陪审团有 ' + left + ' 条意见，' + ($('passStep') ? '看看再确认 →' : '点开看 →') : '';
  if ($('juryTab')) $('juryTab').lastElementChild.textContent = juryNow?.run ? '在看' : left || '';
  if (!box || !say) return old?.remove();
  if (old) { if (old.textContent !== say) old.textContent = say; return; }
  const see = button(say, () => {
    selectTab($('juryTab'));
    $('juryPage').scrollTop = 0;
  });
  see.id = 'seeJury';
  box.append(see);
}
/** 每次轮询调用。没变化就只走时间，不打断正在改的那句话。 */
function paintJury(j) {
  const box = $('jury'), was = juryNow, fresh = j?.rounds[0];
  juryNow = j;
  box.hidden = !j;
  juryNote();
  if (!j) return;
  // 意见在单独的分页里，看完了说一声。
  if (was?.run && !j.run && fresh && fresh.id !== was.rounds[0]?.id && fresh.state !== 'stopped')
    notice(fresh.items.length ? '陪审团看完了，有 ' + fresh.items.length + ' 条意见，在右边栏里' : fresh.state === 'done' ? '陪审团看完了，没有看出值得改的' : '陪审团这次没看出结果，可以再点一次');
  const clock = box.querySelector('.clock');
  if (clock && j.run) { clock.textContent = juryTime(Date.now() - j.run.at); box.querySelector('.doing').textContent = j.run.detail; }
  if (juryOn && svg && !svg.querySelector('.juryMarks')) juryMark(); // 换过图就补画
  const mark = JSON.stringify([j.rounds, j.connected, j.lost, j.run && [j.run.label, j.run.stopping]]);
  if (mark === juryLast || box.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return;
  juryLast = mark;
  const head = element('h2', '陪审团的意见'), [now, ...before] = j.rounds, parts = [head];
  if (j.run) {
    const run = element('div'), time = element('b'), stop = button(j.run.stopping ? '正在停…' : '停止', () => juryDo({ action: 'stop' })), doing = element('span', j.run.detail);
    run.className = 'looking'; time.className = 'clock'; doing.className = 'doing';
    time.textContent = juryTime(Date.now() - j.run.at);
    stop.disabled = j.run.stopping;
    run.append(element('span', '正在看 ' + j.run.label + ' · '), time, stop, doing);
    parts.push(run, element('p', '不用等它，你随时可以照常确认。'));
  } else {
    head.append(button('请陪审团看看', juryLook));
    if (j.lost) parts.push(element('p', '上次看到一半看板关了，要的话再点一次。'));
    if (!now) parts.push(element('p', '另请一个 AI 站在你这边看图挑毛病。它只提意见，改不改你说了算。'));
  }
  if (now) parts.push(juryRound(now, j.connected));
  if (before.length) {
    const more = element('details'), count = before.flatMap(r => r.items).filter(i => !i.state).length;
    more.open = !!box.querySelector('details[open]');
    more.append(element('summary', '以前的意见' + (count ? '（' + count + ' 条没决定）' : '')), ...before.map(r => juryRound(r, j.connected)));
    parts.push(more);
  }
  box.replaceChildren(...parts);
}

// ---------------------------------------------------------------- 连接窗口里的那一项
const jurySave = () => api('jury', { action: 'config', auto: $('juryAuto').value === 'auto', provider: $('juryProvider').value, executable: $('juryPath').value.trim(),
    model: $('juryModel').value.trim(), effort: $('juryEffort').value, access: $('access').value });
function initJury() {
  const box = element('fieldset'), more = element('details'), field = (label, el, id) => { const row = element('label', label); el.id = id; row.append(el); return row; };
  const pick = options => { const el = element('select'); for (const [value, label] of options) el.append(new Option(label, value)); return el; };
  const input = hint => { const el = element('input'); el.placeholder = hint; return el; };
  const path = field('程序路径', input('留空自动查找'), 'juryPath'), model = field('模型', input('沿用 AI 设置'), 'juryModel');
  const provider = pick([['', '和画板的用同一个'], ['codex', 'Codex'], ['claude', 'Claude Code']]);
  const failed = element('p'), only = button('', async () => {
    try {
      await jurySave();
      if (juryWants) await api('jury', { action: 'look' });
      $('settings').close();
      await refresh();
    } catch (e) { failed.textContent = e.message; }
  });
  only.id = 'juryOnly'; failed.id = 'juryError'; failed.setAttribute('role', 'alert');
  provider.onchange = () => { path.hidden = model.hidden = !provider.value; };
  more.append(element('summary', '用哪个 AI'), field('使用', provider, 'juryProvider'), path, model,
    field('思考强度', pick([['', '沿用 AI 设置'], ...['low', 'medium', 'high', 'xhigh'].map(v => [v, v])]), 'juryEffort'));
  box.id = 'jurySet';
  box.append(element('legend', '陪审团'), field('什么时候看', pick([['auto', '停下等我确认时自动看一遍'], ['hand', '只在我点的时候看']]), 'juryAuto'), more,
    element('p', '另请一个 AI 站在你这边看图，只提意见，不改板。每看一次都是新对话，也消耗你的 AI 额度：实测中等强度看一遍摆放约 10 分钟、100 万 token。看完会写用了多少。'), failed, only);
  const config = $('connection').querySelector('.config');
  if (config) {
    more.open = true;
    config.after(box);
  } else $('access').closest('label').after(box);
  $('settings').addEventListener('close', () => { juryWants = false; });
  stage.addEventListener('pointerdown', e => { if (juryOn && !e.button) juryShow(null); }, true); // 开始在图上选东西，就不再压暗
}
function fillJury() {
  const { settings: s } = juryNow || {};
  $('jurySet').hidden = !s;
  if (!s) return;
  for (const [id, value] of [['juryAuto', s.auto ? 'auto' : 'hand'], ['juryProvider', s.provider], ['juryPath', s.executable], ['juryModel', s.model], ['juryEffort', s.effort]]) $(id).value = value;
  $('juryProvider').onchange();
  $('juryError').textContent = juryWants ? '还没连过 AI。看一眼上面的「权限」，没问题就点下面开始。' : '';
  $('juryOnly').textContent = juryWants ? '保存，开始看' : '只保存陪审团设置';
}
