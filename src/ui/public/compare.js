'use strict';
// 对比只替换画布，绝不把候选图当成编辑模型。所有决定绑定到本次回复。
let comparing;
const responseKey = m => ({ id: m.id, token: m.response.token });
const compareData = (m, no) => api('compare', { ...session(), ...responseKey(m), no });
function responseCard(m, article) {
  const { response: r, decision, questions } = m;
  const actions = element('div'); actions.className = 'actions';
  const viewStep = no => enqueue(() => showStep(m, no));
  const decide = (action, no) => enqueue(() => sendDecision(m, action, no));
  article.className = 'response'; article.dataset.id = m.id;
  article.append(element('b', decision?.label || (r.options ? 'AI 请你选择' : 'AI 已回复')), element('p', r.question || r.message));
  questions.forEach((q,i) => {
    const issue = r.issues?.[i], p = element('p', `${i+1}. ${q}`);
    p.className = 'original'; article.append(p);
    if (issue) article.append(element('p', issue.message), issue.version ?
      button('看对比 · ' + issue.version, () => viewStep(i+1)) : element('small','没有送回版本'));
  });
  if (r.options) {
    const grid = element('div'); grid.className = 'options';
    r.options.forEach(({ name, message, version },i) => {
      const cell = element('div');
      if (version) {
        const thumb = button('看对比 · ' + version, () => viewStep(i+1));
        cell.append(thumb);
        compareData(m,i+1).then(data => {
          const image = picture(data.after, data, true);
          if (data.bounds) {
            const [x,y,u,v] = data.bounds;
            image.setAttribute('viewBox', [...xy(x-80,v+80),u-x+160,v-y+160].join(' '));
          }
          thumb.prepend(image);
        }).catch(() => {}); // 缩略图失败仍可打开大图。
      }
      const select = button((version ? '采用 · ' : '选择 · ') + name, () => decide('choose', i+1));
      select.disabled = !!decision;
      cell.append(element('p', message), select); grid.append(cell);
    });
    article.append(grid);
  } else if (!decision) {
    if (r.issues?.some(i => i.version)) {
      for (const [action, label] of [['adopt', '采用到这一步'], ['refine', '采用并继续改…']]) {
        const step = button(label, () => decide(action, comparing?.no));
        step.className = 'adopt'; step.dataset.action = action; step.disabled = true; step.title = '先点「看对比」，看过再采用';
        actions.append(step);
      }
    }
    actions.append(button('退回', () => decide('return')));
  }
  if (!decision || decision.partial) actions.append(button(r.options ? '都不要，因为…' : '退回并说说哪里不对', () => decide('feedback')));
  article.append(actions);
  if (decision) article.append(element('small', decision.summary));
  return article;
}
function picture(side, data, after) {
  const image = new DOMParser().parseFromString(side.svg, 'image/svg+xml').documentElement;
  image.querySelector('.numbers').remove();
  const ids = new Set(side.ids), moved = new Set(data.moved);
  for (const el of image.querySelectorAll('[data-kind]')) {
    const { kind, id } = el.dataset;
    if (kind === 'track') {
      for (const line of el.children) line.classList.add(ids.has(line.dataset.segment) ? 'changed' : 'dim');
      continue;
    }
    const changed = kind === 'via' ? ids.has(id) : moved.has(kind === 'pad' ? id.split('.')[0] : id);
    el.classList.add(changed ? 'changed' : 'dim');
  }
  if (after) for (const r of data.boxes) {
    const [x,y] = xy(r.x1,r.y2);
    image.append(vector('rect', { x,y, width:r.x2-r.x1, height:r.y2-r.y1, fill:'none', stroke:'var(--pick)',
      'stroke-width':2, 'stroke-dasharray':'5 4', 'vector-effect':'non-scaling-stroke' }));
  }
  return image;
}
function syncActions() {
  for (const button of document.querySelectorAll('.adopt')) {
    const selected = comparing && button.closest('article').dataset.id === comparing.id && !comparing.decided;
    button.disabled = !selected || !comparing.no;
    if (button.dataset.action === 'adopt') button.textContent = button.disabled ? '采用到这一步' : `采用到这一步（问题 ${comparing.no}）`;
  }
}
function setComparison(on) {
  $('tools').disabled = on;
  $('editor').disabled = on;
  $('steps').hidden = !on;
  document.body.classList.toggle('comparingBoard', on);
  stage.classList.toggle('comparing', on);
  document.querySelectorAll('.stats').forEach(el => el.remove());
  syncActions();
}
async function exitComparison() {
  if (!comparing) return;
  const original = comparing.original;
  comparing = null; setComparison(false);
  await loadBoard(true, { ...page, draft });
  setTool('q');
  view = original.view;
  zoom = original.zoom;
  showView();
}
async function showStep(m, no) {
  if (sketch) return notice('请先回到正式版再看对比');
  const expanded = $('history').querySelector('.stats')?.open;
  const entries = m.response.options || m.response.issues;
  const data = no ? await compareData(m,no) : comparing.data;
  const article = [...$('history').children].find(el => el.dataset.id === m.id);
  if (!article || m.response.token !== article.dataset.token) throw Error('回复已更新，请重新查看');
  stage.onpointercancel(); setTool('q');
  const before = picture(data.before,data,false);
  svg = picture(data.after,data,true);
  comparing = { original: comparing?.original || { view: { ...view }, zoom }, ...responseKey(m), no, data, before, decided: !!m.decision };
  setComparison(true);
  const details = element('details'); details.className = 'stats'; details.open = !!expanded;
  details.append(element('summary', '完整数字 · 改前 → 改后'), element('p',data.summary));
  for (const n of data.numbers) {
    const item = element('div', `${n.label}：${n.a} → ${n.b}`);
    if (n.status) item.className = n.status;
    details.append(item);
  }
  article.querySelector('.actions').before(details);
  const steps = $('steps'); steps.replaceChildren();
  function step(label,i) {
    const b = button(label, () => enqueue(() => showStep(m,i)));
    b.setAttribute('aria-pressed', i === no); steps.append(b);
  }
  step('改前 ' + m.base,0);
  entries.forEach((entry,i) => {
    if (!entry.version) return;
    steps.append(m.response.options ? '·' : '→'); step(`${entry.name || '问题 ' + (i+1)} ${entry.version}`,i+1);
  });
  const divider = element('div'); divider.id = 'split'; divider.append(element('span','↔'));
  const hold = button('按住看改前'); hold.disabled = !no;
  const split = pct => {
    before.style.clipPath = `inset(0 ${100-pct}% 0 0)`;
    divider.style.left = pct + '%'; divider.hidden = pct === 100;
  };
  let position = no ? 25 : 100;
  divider.onpointerdown = e => { e.stopPropagation(); divider.setPointerCapture(e.pointerId); };
  divider.onpointermove = e => {
    if (!divider.hasPointerCapture(e.pointerId)) return;
    const r = stage.getBoundingClientRect();
    split(position = Math.max(1,Math.min(99,(e.clientX-r.left)*100/r.width)));
  };
  hold.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') split(100); };
  hold.onkeyup = hold.onblur = () => split(position);
  hold.onpointerdown = e => { hold.setPointerCapture(e.pointerId); split(100); };
  hold.onlostpointercapture = () => split(position);
  steps.append(hold, button('退出对比', () => enqueue(exitComparison)));
  mountBoard(svg, before, divider); split(position);
  $('actionHint').textContent = '左侧改前 · 右侧改后 · 拖动分隔线';
  hint(no ? data.summary : '改前 ' + m.base + ' · 高亮处是本次改动的位置');
  filter(false); focusSelection(data.bounds);
  article.querySelector('.actions').scrollIntoView({ block:'nearest' });
}
function question(message, choices, input = false) {
  return new Promise(resolve => {
    const dialog = element('dialog'), field = element('textarea');
    dialog.append(element('p',message));
    if (input) { field.maxLength = 500; field.placeholder = '请写下你的想法'; dialog.append(field); }
    const buttons = element('div'); buttons.className = 'actions';
    for (const [value,label] of Object.entries(choices)) buttons.append(button(label, () => {
      if (input && !field.value.trim()) { field.focus(); return; }
      dialog.close(input ? field.value : value);
    }));
    buttons.firstElementChild.className = 'primary';
    buttons.append(button('取消', () => dialog.close())); dialog.append(buttons);
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue); };
    document.body.append(dialog); dialog.showModal();
  });
}
async function sendDecision(m, action, no) {
  const body = { ...responseKey(m), action, no };
  if (action === 'feedback' || action === 'refine') {
    body.text = action === 'refine'
      ? await question('在这一步的基础上还要怎么改？会沿用原问题的选区。', { send:'采用并发给 AI' }, true)
      : await question('哪里不合适？会沿用原问题的选区。', { send:'发给 AI' }, true);
    if (!body.text) return;
  }
  for (;;) {
    const result = await api('decide', { ...session(), ...body });
    if (result.draft) {
      const type = await question('你有没保存的手动修改。', { save:'保存草稿', discard:'放弃草稿' });
      if (!type) return;
      await exitComparison(); await commit({ type }); continue;
    }
    if (result.conflict) {
      const pick = await question(page.place ? `你在 AI 改的期间自己动过摆放，这一版没有包含你的改动。${result.conflict}` : `这一版没有包含你后来做的改动。与当前 ${result.current} 相比：${result.conflict}`,
        { replace:'照样采用，以 AI 的版本为准', redo:'退回并请 AI 在最新版上重做' });
      if (!pick) return;
      if (pick === 'redo') body.action = 'redo'; else body.confirmVersion = result.current;
      continue;
    }
    await exitComparison();
    if (result.decision.version && ['adopt','refine','choose'].includes(body.action)) { await loadBoard(true); fit(); }
    await refresh(); notice(result.decision.label); break;
  }
}
