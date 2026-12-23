'use strict';
let connection;
// 告诉用户现在该做什么。
function paintTip() {
  const tip=$('stepTip'), s=connection;
  if (!tip) return;
  tip.textContent=s?.busy || s?.queued ? 'AI 正在做，你不用动手。做完这里会变绿。'
    : tip.dataset.ok==='true' ? '看一眼，没问题就点「确认，继续」，AI 会接着做下一步。'
    : finalReport ? '终审还有没过的地方，原因在下面。要在嘉立创里改的（比如原理图标签），改好后再让 AI 重跑。'
    : s?.connected ? 'AI 停下了，这一步还没完成。点「我要改」告诉它怎么继续。'
    : '点右上角「连接 AI」，它会自动开始。';
}
function paintLive(s) {
  // 刚知道 AI 连着时重取一次步骤，第 4 步起才会自动跳到布线页。
  if (s.connected && !connection?.connected) stepStamp=undefined;
  connection=s;
  paintTip();
  $('stopAI').hidden=!s.busy && !s.queued;
  $('activity').hidden=!s.connected;
  $('linkAI').textContent=s.connected?'连接设置':'连接 AI';
  if (!s.connected) return;
  document.body.classList.remove('away');
  const name=s.provider==='codex'?'Codex':'Claude Code';
  $('ai').textContent=name+' · '+(s.error?'出错':s.busy?'正在做':'空闲')+(s.queued?' · 排队 '+s.queued:'');
  const time=s.elapsed!=null ? (s.elapsed/1000).toFixed(1)+' 秒'+(s.tokens!=null?' · '+s.tokens+' tokens':''):'';
  $('activity').classList.toggle('failed',!!s.error);
  $('activity').replaceChildren(element('b',s.busy?'AI 正在做':s.error?'调用出错':time||'已连接，等你说话'),
    element('span',(s.error || s.detail)+(s.quiet>2 ? ' · 已经 '+s.quiet+' 分钟没有新动静。可能在想，也可能网络断了，它会自己重连。不想等就点「停止」，已做的会保留。' : '')));
  if ($('passStep')) $('passStep').disabled=s.busy || !!s.queued || $('passStep').dataset.blocked==='true';
}
function initLive() {
  const dialog=$('settings');
  $('linkAI').onclick=()=>{
    if (!connection) return;
    $('paths').textContent=connection.root+'\n'+connection.dir;
    $('unlink').hidden=!connection.connected;
    $('pause').value=connection.mode||'key';
    $('provider').value=connection.provider||'codex';
    $('access').value=connection.access||'full';
    $('liveError').textContent='';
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
  $('connection').onsubmit=e=>{ e.preventDefault(); sendControl('connect'); };
  $('stopAI').onclick=()=>sendControl('stop');
  $('unlink').onclick=()=>sendControl('disconnect');
}