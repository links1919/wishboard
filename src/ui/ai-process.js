import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

export const root = fileURLToPath(new URL('../../',import.meta.url));
const win = process.platform === 'win32';
const missing = '找不到 AI 程序，请先安装或填写可执行文件的完整路径。';

export function program({provider, executable='', model='', effort='', access='full'}) {
  if (!['codex','claude'].includes(provider) || typeof executable !== 'string' ||
      typeof model !== 'string' || !/^(?:[\w][\w./:-]{0,99})?$/.test(model) ||
      !['','low','medium','high','xhigh','max'].includes(effort) || !['full','limited'].includes(access)) throw Error('请检查 AI、模型、思考强度和权限');
  const name = provider + (win ? '.exe' : '');
  const dirs = [...process.env.PATH.split(path.delimiter),path.join(os.homedir(),'.local','bin')];
  const candidates = dirs.filter(path.isAbsolute).map(d=>path.join(d,name));
  if (win && provider==='claude') candidates.push(path.join(process.env.APPDATA||'','npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'));
  if (win && provider==='codex') {
    const base=path.join(process.env.APPDATA||'','npm/node_modules/@openai/codex/node_modules/@openai');
    const arch=process.arch==='arm64'?'aarch64':'x86_64';
    candidates.push(path.join(base,'codex-win32-'+process.arch,'vendor',arch+'-pc-windows-msvc/codex/codex.exe'));
  }
  if (!executable && win && provider==='codex') {
    try {
      const base = execFileSync('powershell.exe',['-NoProfile','-Command','(Get-AppxPackage OpenAI.Codex).InstallLocation'],
        {windowsHide:true,encoding:'utf8',timeout:5000}).trim();
      if (base) candidates.push(path.join(base,'app/resources/codex.exe'));
    } catch { /* PATH 仍可用 */ }
  }
  const file = (executable ? [executable] : candidates).find(f=>{
    try { return path.isAbsolute(f) && (!win || /\.exe$/i.test(f)) && fs.statSync(f).isFile(); } catch { return false; }
  });
  if (!file) throw Error(missing);
  return {file,provider,model,effort,access};
}

function failure(raw) {
  if (/quota|rate.limit|usage.limit|credit balance|429|额度|用量上限/i.test(raw)) return 'AI 额度用完或请求太频繁，请稍后再试或检查套餐。';
  if (/unauthori|login|log in|logged in|sign in|authentication|api.key|401|未登录/i.test(raw)) return 'AI 尚未登录或登录已过期，请先在本机登录。';
  return 'AI 未能完成，请检查网络、模型和本机权限。';
}

// 非交互运行没有人能批准命令，受限时 Codex 会拒绝所有命令，所以由用户在连接时选定权限。
function permission(codex,access) {
  if (codex) return ['--sandbox',access==='full'?'danger-full-access':'workspace-write','-c','approval_policy="never"'];
  return access==='full' ? ['--permission-mode','bypassPermissions']
    : ['--permission-mode','acceptEdits','--allowedTools','Bash(node bin/wish.js:*)','PowerShell(node bin/wish.js:*)'];
}

const secret = /sk-|bearer |api[_ -]?key|password|secret|token\s*[:=]|密钥|口令|密码/i;
// 板目录名本身就是一长串编号。长串只打码，不因此丢掉整段汇报。指向本机文件的链接在页面上点不开，只留文字。
const mask = s=>s.replace(/\[([^\]\n]*)\]\((?!https?:)(?:<[^>\n]*>|[^()\s]*)\)/g,'$1').replace(/[A-Za-z0-9_-]{32,}/g,'…');
const commands = [[/ui reply/,'正在把方案送回看板'],[/place propose/,'正在提交候选摆放'],[/place (?:check|show)/,'正在检查摆放'],[/place/,'正在试摆器件'],[/route review show/,'正在看布线图'],[/route/,'正在布线'],
  [/stage finish/,'正在做终审'],[/stage/,'正在核对本步条件'],[/lint/,'正在检查设计规则'],[/nets/,'正在核对网络用途'],
  [/sch propose/,'正在交一版原理图'],[/sch/,'正在看原理图'],[/part/,'正在选器件']];
export const plain = s=>s.split(/\n\s*[|`]/)[0].replace(/[*#`]+/g,'').replace(/\s+/g,' ').trim().replace(/^(.{89}).{2,}$/,'$1…');
// 优先显示 AI 自己说的话，其次按命令说明正在做什么。
const partsOf = e=>{ const parts=e.item ? [e.item] : e.message?.content; return Array.isArray(parts) ? parts : []; };
function spoken(e) {
  const said=partsOf(e).findLast(p=>/^(agent_message|text)$/.test(p?.type) && typeof p.text==='string')?.text.trim();
  return said && !secret.test(said) && !/^[{[`]/.test(said) ? mask(said) : '';
}
const usesTool = e=>partsOf(e).some(p=>/^(tool_use|command_execution)$/.test(p?.type));
function describe(e) {
  const parts=partsOf(e), said=spoken(e);
  if (said) return plain(said);
  const tool=parts.findLast(p=>/^(tool_use|command_execution|file_change)$/.test(p?.type));
  if (/file_change|Edit|Write/.test(tool?.name || tool?.type)) return '正在修改板子文件';
  const command=tool?.command || tool?.input?.command;
  if (command) return commands.find(([re])=>re.test(String(command).split('wish.js ')[1] || ''))?.[1] || '正在运行本机工具';
  return tool ? '正在读取板子资料' : '正在分析板子和要求';
}

export function runAI({file,provider,model,effort,access='full',turn,env:extra},dir,input,progress,signal,launch=spawn) {
  const codex = provider==='codex';
  const args = codex ? ['exec','--json','--ephemeral','--add-dir',dir]
    : ['-p','--verbose','--output-format','stream-json','--no-session-persistence','--add-dir',dir];
  args.push(...permission(codex,access));
  if (model) args.push('--model',model);
  if (effort) args.push(...(codex ? ['-c','model_reasoning_effort="'+effort+'"'] : ['--effort',effort]));
  if (codex) args.push('-');
  return new Promise((resolve,reject)=>{
    const env = {...process.env,...extra,WISHBOARD_AI_BOARD:path.resolve(dir),WISHBOARD_AI_TURN:turn || ''};
    for (const key of Object.keys(env)) if (/^(CODEX_(SESSION|THREAD|TOOL_CALL)_ID|CLAUDECODE)$/.test(key)) delete env[key];
    signal.throwIfAborted();
    const child = launch(file,args,{cwd:root,env,windowsHide:true,detached:!win});
    // 电脑忙时 taskkill 偶尔失败，没结束就隔 0.7 秒再试。
    const kill = tries=>{
      if (!tries || !child.pid || child.exitCode!=null || child.signalCode) return;
      const again=()=>setTimeout(kill,700,tries-1).unref();
      if (win) execFile('taskkill.exe',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,timeout:10000},again);
      else { try { process.kill(-child.pid,'SIGKILL'); } catch { again(); } }
    };
    const stop = ()=>kill(20);
    signal.addEventListener('abort',stop,{once:true});
    let error='', failed=false, answer='', tokens, completed=false;
    child.on('error',()=>reject(Error(missing)));
    child.stdin.on('error',()=>{});
    child.stdin.end(input+'\n');
    child.stderr.setEncoding('utf8').on('data',s=>{ error=(error+s).slice(-4096); });
    createInterface({input:child.stdout}).on('line',line=>{
      let e;
      try { e=JSON.parse(line); } catch { error=(error+line).slice(-4096); return; }
      if (!e || typeof e!=='object') return;
      if (e.type==='turn.failed' || e.is_error || e.type==='error' || e.error) {
        failed ||= e.type!=='error' || !/reconnecting/i.test(line);
        error=(error+line).slice(-4096);
      }
      if (e.type==='error' && /reconnecting/i.test(line)) progress('网络断了，AI 正在重连，进度不会丢');
      else if (e.type==='item.started' || e.type==='assistant' || e.item?.type==='agent_message') progress(describe(e),{said:spoken(e),tool:usesTool(e)});
      else if (e.type==='user' || e.type==='item.completed' && e.item?.type==='command_execution') progress('正在想下一步');
      if (e.item?.type==='agent_message') answer=e.item.text;
      if (e.type==='turn.completed' || e.type==='result') {
        completed=true;
        // Codex 说完后有时不退出，留 3 秒收尾再结束它。
        setTimeout(stop,3000).unref();
        if (e.result) answer=e.result;
        const u=e.usage;
        if (u) tokens=(u.input_tokens||0)+(u.output_tokens||0)+(u.cache_read_input_tokens||0)+(u.cache_creation_input_tokens||0);
      }
    });
    const done=()=>{
      signal.removeEventListener('abort',stop);
      if (signal.aborted) return reject(Error('已停止，已做的改动保留。'));
      if (failed || !completed) return reject(Error(failure(error)));
      resolve({tokens,answer:typeof answer!=='string' ? '' : secret.test(answer) ? '做完了。汇报里疑似有密钥，没有显示。' : mask(answer).slice(0,8000)});
    };
    child.on('close',done);
    child.on('exit',()=>setTimeout(done,2000).unref());
  });
}
