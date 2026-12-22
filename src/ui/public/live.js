'use strict';
let connection;
function paintLive(s) {
  connection=s;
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
    element('span',s.error || s.detail));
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