'use strict';
let connection, saidSize=0;
function stepLabel(tab, status) {
  tab.title = tab.textContent + ' · ' + status;
  tab.setAttribute('aria-label',tab.title);
  tab.dataset.state = status;
  tab.append(element('small', status), element('i'));
}

// 各页保留自己的滚动容器。轮询只在状态切换或收到新回复时选页。
const tabs = [...document.getElementById('tabs').children];
const tabScroll = new Map();
let currentTab, lastWorking, waitingTokens = new Set();
function selectTab(tab) {
  if (currentTab === tab) return;
  if (currentTab) tabScroll.set(currentTab, $(currentTab.getAttribute('aria-controls')).scrollTop);
  currentTab = tab;
  for (const item of tabs) {
    const selected = item === tab;
    item.tabIndex = selected ? 0 : -1;
    item.setAttribute('aria-selected', selected);
    const panel = $(item.getAttribute('aria-controls'));
    panel.hidden = !selected;
    if (selected) panel.scrollTop = tabScroll.get(item) || 0;
  }
  expandReports();
}
for (const tab of tabs) tab.onclick = () => selectTab(tab);
document.getElementById('tabs').onkeydown = e => {
  if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  e.stopPropagation();
  const visible = tabs.filter(t => !t.hidden);
  const step = e.key === 'ArrowRight' ? 1 : -1;
  const tab = visible[(visible.indexOf(currentTab) + step + visible.length) % visible.length];
  selectTab(tab);
  tab.focus();
};
function updateTabs(preferred) {
  const checks = $('checkTab'), chat = $('chatTab'), gate = $('gate') || $('checks');
  checks.hidden = gate.hidden && !document.body.matches('[data-stage=place]:not(.sketching)');
  const failed = gate.hidden ? $('layoutFailures').childElementCount : gate.dataset.failed;
  checks.lastElementChild.textContent = failed || (gate.dataset.empty === 'true' ? '' : '✓');
  checks.classList.toggle('failedChecks', !!failed);
  $('juryTab').hidden = $('jury').hidden;
  const hasChat = document.body.classList.contains('working') || !!$('chatPage').querySelector(':scope > :not([hidden])');
  chat.hidden = !hasChat && (!checks.hidden || !$('juryTab').hidden);
  $('tabs').hidden = tabs.filter(t => !t.hidden).length < 2;
  if (preferred && !preferred.hidden) selectTab(preferred);
  else if (!currentTab || currentTab.hidden) selectTab(tabs.find(t => !t.hidden));
}
function syncTabs(replies) {
  const working = document.body.classList.contains('working');
  const tokens = new Set(replies.map(m => m.response.token));
  const incoming = [...tokens].some(token => !waitingTokens.has(token));
  let preferred;
  if (incoming || working !== lastWorking) {
    preferred = incoming || working ? $('chatTab') : $('checkTab');
  }
  lastWorking = working;
  waitingTokens = tokens;
  $('chatTab').lastElementChild.textContent = replies.length || '';
  if (incoming) $('thread').open = true;
  const typing = $('feed').contains(document.activeElement) && document.activeElement.matches('input,textarea,select,[contenteditable]');
  updateTabs(typing || document.body.classList.contains('comparingBoard') ? null : preferred);
}

// 最新的在最上面。看板直接显示全文，原理图保留长汇报折叠。
async function paintSaid(size) {
  if (!size || size===saidSize || $('said').open === false) { $('said').hidden=!size; return; }
  saidSize=size;
  const rows=await api('said'), opened=new Set([...$('saidList').querySelectorAll('.full')].map(li=>li.dataset.at));
  $('said').hidden=!rows.length;
  $('saidTotal').textContent=rows.length;
  $('saidList').replaceChildren(...rows.reverse().map(r=>{
    const li=element('li'), text=element('p',r.text);
    li.dataset.at=r.at;
    li.classList.toggle('done',!!r.done);
    li.classList.toggle('mine',!!r.user);
    li.classList.toggle('full',opened.has(String(r.at)));
    li.append(element('small',new Date(r.at).toTimeString().slice(0,5)+(r.user?' · 你说':'')+(r.step?' · 第 '+r.step+' 步':r.step===0?' · 原理图':'')+(r.done?' · 做完汇报':'')),text);
    return li;
  }));
  updateTabs();
  expandReports();
}
function expandReports() {
  if ($('said').localName !== 'details' || $('chatPage').hidden || !$('said').open) return;
  for (const li of $('saidList').children) {
    if (li.querySelector('.more')) continue;
    const text=li.querySelector('p'), was=li.classList.contains('full');
    li.classList.remove('full');
    const long=text.scrollHeight>text.clientHeight+2;
    li.classList.toggle('full',was && long);
    if (!long) continue;
    const more=element('button',was?'收起':'展开全文');
    more.type='button'; more.className='more';
    more.onclick=()=>{ more.textContent=li.classList.toggle('full') ? '收起' : '展开全文'; };
    li.append(more);
  }
}
// 连接窗口里的自查结果：AI 装没装、登没登录，嘉立创EDA 能不能用。
const checked={};
function paintReady() {
  const lines=[], line=(state,text,item)=>{
    const li=element('li',text);
    li.dataset.state=state;
    if (item?.url) {
      const a=element('a',item.id==='client' ? '去下载' : '去安装');
      a.href=item.url; a.target='_blank'; a.rel='noreferrer';
      li.append(' ',a);
    }
    lines.push(li);
  };
  const ai=checked.ai?.find(i=>i.id===$('provider').value), eda=checked.client?.[0];
  if (checked.error) line('bad',checked.error);
  if (ai && $('executable').value) line('ok','用你填的程序路径');
  else if (ai) line(ai.ok ? 'ok' : 'bad',ai.text+(ai.ok ? '' : ai.url ? '，装好登录后点「重新检查」' : '，再点「重新检查」'),ai);
  else if (!checked.error) line('wait','正在看 AI 装好没有…');
  if (eda) line(eda.ok ? 'ok' : 'warn',eda.text+(eda.ok ? '' : '，'+eda.lost+(eda.url ? '' : '。'+eda.fix)),eda);
  else if (!checked.error) line('wait','正在看嘉立创EDA…');
  if (!ai?.ok && ai || eda && !eda.ok || checked.error) {
    const again=button('重新检查',()=>checkReady());
    again.type='button';
    lines.at(-1).append(' ',again);
  }
  $('ready').replaceChildren(...lines);
}
async function checkReady(pick) {
  delete checked.ai; delete checked.client; delete checked.error;
  paintReady();
  await Promise.all(['ai','client'].map(async part=>{
    try { checked[part]=(await api('ready/'+part)).items; } catch(e) { checked.error=e.message; }
    // 没选过就先挑能用的那个。
    const works=checked.ai?.find(i=>i.ok);
    if (part==='ai' && pick && works && $('provider').value===pick && !checked.ai.find(i=>i.id===pick)?.ok) $('provider').value=works.id;
    paintReady();
  }));
}
const longTime=ms=>{ const m=Math.round(ms/60000); return m<1 ? '不到 1 分钟' : m<60 ? m+' 分钟' : Math.floor(m/60)+' 小时'+(m%60 ? ' '+m%60+' 分' : ''); };
const manyTokens=n=>n<10000 ? n+' token' : (n/10000).toFixed(n<1e6 ? 1 : 0)+' 万 token';
// 整块板累计用了多少时间和额度，展开看每一段对话。
function paintSpent(total) {
  const box=$('spent');
  box.hidden=!total;
  if (!total) return;
  const key=total.rounds.length+':'+total.ms;
  if (box.dataset.key===key) return;
  box.dataset.key=key;
  const name=n=>n===0 ? '原理图' : '第 '+n+' 步';
  box.querySelector('summary').textContent='这块板累计 '+longTime(total.ms)+(total.tokens ? ' · '+manyTokens(total.tokens) : '');
  box.querySelector('ol').replaceChildren(...[...total.rounds].reverse().map(r=>element('li',
    new Date(r.at).toTimeString().slice(0,5)+' · '+(r.from===r.to ? name(r.from) : r.from===0 ? '原理图到第 '+r.to+' 步' : '第 '+r.from+'–'+r.to+' 步')+' · '+longTime(r.ms)+(r.tokens==null ? ' · 用量未知' : ' · '+manyTokens(r.tokens)))));
}
// 告诉用户现在该做什么。
function paintTip() {
  const tip=$('stepTip'), s=connection;
  const draft = document.body.classList.contains('sketching');
  const external = document.body.classList.contains('externalBusy');
  const working = !!(s?.busy || s?.queued || external);
  const ready = tip?.dataset.ok === 'true';
  const turn = ready && !working && !s?.error && !draft;
  document.body.classList.toggle('working',working && !s?.error);
  document.body.classList.toggle('turn',turn);
  document.body.classList.toggle('offline',!s?.connected);
  $('connectNow').hidden = !!s?.connected || external;
  if (!tip) return;
  const pass = $('passStep');
  if (pass) pass.disabled = working || draft || !!pass.dataset.sending || (!ready && !pass.dataset.errors);
  let status = ready ? '轮到你确认' : s?.connected ? 'AI 停下了' : '连接后 AI 会自动开始。';
  if ($('reviseStep')) {
    confirmationPreview(pass.closest('.confirmation'));
    $('reviseStep').classList.toggle('primary',!ready && !working);
    const stopped = !!s?.connected && !s.error && !ready && !working && !draft;
    tip.closest('.confirmation').classList.toggle('stopped',stopped);
    const note = $('stepNote');
    note.textContent = (stopped ? '没过的项在下面，点「我要改」告诉它怎么继续' : note.dataset.normal) + note.dataset.hints;
  } else if (!ready) status = '';
  if (draft) status = '回到正式版后再确认。';
  else if (working || s?.error) status = '';
  tip.replaceChildren();
  if (status) tip.append(element('span',status));
  if (s?.elapsed != null && !working) {
    tip.append(element('small','用了 '+longTime(s.elapsed)+(s.tokens!=null?' · '+manyTokens(s.tokens):'')));
  }
}
function paintLive(s) {
  // 刚知道 AI 连着时重取一次步骤，第 4 步起才会自动跳到布线页。
  if (s.connected && !connection?.connected) stepStamp=undefined;
  connection=s;
  paintSaid(s.said).catch(()=>{ saidSize=0; });
  paintSpent(s.spent);
  paintTip();
  $('stopAI').hidden=!s.busy && !s.queued;
  $('linkAI').textContent=s.connected?'连接设置':'连接 AI';
  const box=$('activity'), key=JSON.stringify([s.error,s.busy,s.queued,s.elapsed,s.detail,s.quiet,s.tool]);
  box.hidden = false;
  if (!s.connected) {
    box.classList.remove('failed');
    delete box.dataset.key;
    const away = document.body.classList.contains('away');
    $('activity').textContent = away ? '还没连接 AI，消息会先存着。' : $('ai').textContent;
    if (away) $('ai').textContent = '未连接 AI';
    return;
  }
  document.body.classList.remove('away');
  const name=s.provider==='codex'?'Codex':'Claude Code';
  $('ai').textContent=name+' · '+(s.error?'出错':s.busy?'正在做':'空闲')+(s.queued?' · 排队 '+s.queued:'');
  const time=s.elapsed!=null ? '刚才这段 '+longTime(s.elapsed)+(s.tokens!=null?' · '+manyTokens(s.tokens):''):'';
  if (box.dataset.key===key) return; // 没变就不重画，免得正要点的按钮被换掉
  box.dataset.key=key;
  box.classList.toggle('failed',!!s.error);
  box.replaceChildren(element('b',s.error?'调用出错':s.busy || s.queued?'AI 正在做':time||'已连接，等你说话'),
    element('span',(s.error || s.detail)+(s.quiet<3 ? '' : s.tool ? ' · 这条命令已经跑了 '+s.quiet+' 分钟，布线和试布本来就慢，等它跑完就好。'
      : ' · 已经 '+s.quiet+' 分钟没有新动静。可能在想，也可能网络断了，它会自己重连。不想等就点「停止」，已做的会保留。')));
  if (!s.error) return;
  const retry=button('重试',async()=>{
    retry.disabled=true;
    try { paintLive(await api('live',{action:'again'})); } catch(e) { openSettings(e.message); } finally { retry.disabled=false; }
  });
  retry.className='primary';
  box.append(retry);
}
function openSettings(reason='') {
  if (!connection) return;
  const old=connection.saved || {}, now=connection.connected ? connection : old;
  $('paths').textContent=connection.root+'\n'+connection.dir;
  $('unlink').hidden=!connection.connected;
  $('provider').value=now.provider || 'codex';
  for (const id of ['executable','model','effort']) $(id).value=old.provider===$('provider').value && old[id] || '';
  $('pause').value=now.mode || 'end';
  $('access').value=now.access || 'full';
  $('liveError').textContent=reason;
  fillJury();
  $('more').open=juryWants;
  if (!$('settings').open) $('settings').showModal();
  checkReady(!now.provider && $('provider').value);
}
// 新建的板子：用上次选的 AI 直接开工，第一次或连不上就打开连接窗口。
async function startDrawing() {
  try {
    const s=await api('live',{action:'again'});
    paintLive(s);
    if (s.first) openSettings();
  } catch(e) { openSettings(e.message); }
}
function initLive() {
  initJury();
  $('connectNow').onclick = () => $('linkAI').click();
  $('said').ontoggle=()=>{ if (connection) paintSaid(connection.said).then(expandReports).catch(()=>{ saidSize=0; }); };
  const dialog=$('settings');
  $('linkAI').onclick=()=>openSettings();
  $('provider').onchange=()=>{ $('model').value=$('executable').value=$('effort').value=$('liveError').textContent=''; paintReady(); };
  $('executable').onchange=paintReady;
  $('cancelAI').onclick=()=>dialog.close();
  async function sendControl(action) {
    const go=$('connection').querySelector('.primary'), label=go.textContent;
    go.disabled=true;
    if (action==='connect') { go.textContent='正在连接…'; $('liveError').textContent=''; }
    try {
      paintLive(await api('live',{action,provider:$('provider').value,executable:$('executable').value.trim(),
        model:$('model').value.trim(),effort:$('effort').value,access:$('access').value,mode:$('pause').value}));
      dialog.close();
      await refresh();
    } catch(e) { if (dialog.open) $('liveError').textContent=e.message; else notice(e.message); }
    finally { go.disabled=false; go.textContent=label; }
  }
  $('connection').onsubmit=async e=>{
    e.preventDefault();
    try { if (juryNow) await jurySave(); } catch(err) { $('liveError').textContent=err.message; return; }
    const look=juryWants;
    await sendControl('connect');
    if (look && connection.connected) juryDo({action:'look'}); // 连上才知道画板用的是哪个，好换一个
  };
  $('stopAI').onclick=()=>sendControl('stop');
  $('unlink').onclick=()=>sendControl('disconnect');
}
