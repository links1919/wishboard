'use strict';
let connection, saidSize=0;
// 最新的在最上面。平常的话全文显示，超过 12 行的汇报先收起，用按钮展开。
async function paintSaid(size) {
  if (!size || size===saidSize || !$('said').open) { $('said').hidden=!size; return; }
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
  for (const li of $('saidList').children) {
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
  if (!tip) return;
  tip.textContent=s?.busy || s?.queued ? 'AI 正在做，你不用动手。做完这里会变绿。'
    : tip.dataset.ok==='true' ? (/交付/.test($('passStep')?.textContent) ? '看一眼，没问题就点「确认交付」，这块板就完成了。' : '看一眼，没问题就点「确认，继续」，AI 会接着做下一步。')
    : finalReport ? '终审还有没过的地方，原因在下面。要在嘉立创里改的（比如原理图标签），改好后再让 AI 重跑。'
    : s?.connected ? 'AI 停下了，这一步还没完成。点「我要改」告诉它怎么继续。'
    : '点右上角「连接 AI」，它会自动开始。';
}
function paintLive(s) {
  // 刚知道 AI 连着时重取一次步骤，第 4 步起才会自动跳到布线页。
  if (s.connected && !connection?.connected) stepStamp=undefined;
  connection=s;
  paintSaid(s.said).catch(()=>{ saidSize=0; });
  paintSpent(s.spent);
  paintTip();
  $('stopAI').hidden=!s.busy && !s.queued;
  $('activity').hidden=!s.connected;
  $('linkAI').textContent=s.connected?'连接设置':'连接 AI';
  if (!s.connected) return;
  document.body.classList.remove('away');
  const name=s.provider==='codex'?'Codex':'Claude Code';
  $('ai').textContent=name+' · '+(s.error?'出错':s.busy?'正在做':'空闲')+(s.queued?' · 排队 '+s.queued:'');
  const time=s.elapsed!=null ? '刚才这段 '+longTime(s.elapsed)+(s.tokens!=null?' · '+manyTokens(s.tokens):''):'';
  $('activity').classList.toggle('failed',!!s.error);
  $('activity').replaceChildren(element('b',s.busy?'AI 正在做':s.error?'调用出错':time||'已连接，等你说话'),
    element('span',(s.error || s.detail)+(s.quiet<3 ? '' : s.tool ? ' · 这条命令已经跑了 '+s.quiet+' 分钟，布线和试布本来就慢，等它跑完就好。'
      : ' · 已经 '+s.quiet+' 分钟没有新动静。可能在想，也可能网络断了，它会自己重连。不想等就点「停止」，已做的会保留。')));
  if ($('passStep')) $('passStep').disabled=s.busy || !!s.queued || !!$('passStep').dataset.sending || $('passStep').dataset.blocked==='true';
}
function initLive() {
  initJury();
  $('said').ontoggle=()=>{ if (connection) paintSaid(connection.said).catch(()=>{ saidSize=0; }); };
  const dialog=$('settings');
  $('linkAI').onclick=()=>{
    if (!connection) return;
    $('paths').textContent=connection.root+'\n'+connection.dir;
    $('unlink').hidden=!connection.connected;
    $('pause').value=connection.mode||'end';
    $('provider').value=connection.provider||'codex';
    $('access').value=connection.access||'full';
    $('liveError').textContent='';
    fillJury();
    dialog.showModal();
  };
  $('provider').onchange=()=>{ $('model').value=$('executable').value=$('effort').value=''; };
  $('cancelAI').onclick=()=>dialog.close();
  async function sendControl(action) {
    try {
      paintLive(await api('live',{action,provider:$('provider').value,executable:$('executable').value.trim(),
        model:$('model').value.trim(),effort:$('effort').value,access:$('access').value,mode:$('pause').value}));
      dialog.close();
      await refresh();
    } catch(e) { if (dialog.open) $('liveError').textContent=e.message; else notice(e.message); }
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