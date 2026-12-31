import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

export const root = fileURLToPath(new URL('../../',import.meta.url));
const win = process.platform === 'win32';
const missing = '找不到 AI 程序，请先安装或填写可执行文件的完整路径。';
export const AI = {
  codex:{name:'Codex',url:'https://openai.com/codex/',login:'Codex 还没登录。打开它登录一次（命令行版运行 codex login）'},
  claude:{name:'Claude Code',url:'https://claude.com/claude-code',login:'Claude Code 还没登录。打开它登录一次（命令行版运行 claude）'}
};
const usable = f=>{ try { return path.isAbsolute(f) && (!win || /\.exe$/i.test(f)) && fs.statSync(f).isFile(); } catch { return false; } };

// 编辑器扩展里也带着能直接用的程序，取版本最新的一份。
function inEditors(provider) {
  const [prefix,inside] = provider==='claude' ? ['anthropic.claude-code-','resources/native-binary'] : ['openai.chatgpt-','bin'];
  return ['.vscode','.cursor','.windsurf'].flatMap(editor=>{
    const base = path.join(os.homedir(),editor,'extensions');
    let found = [];
    try { found = fs.readdirSync(base).filter(n=>n.startsWith(prefix)).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})); } catch { return []; }
    return found.flatMap(n=>{
      const dir = path.join(base,n,inside);
      if (provider==='claude') return [dir];
      try { return fs.readdirSync(dir).map(d=>path.join(dir,d)); } catch { return []; }
    });
  });
}
// 应用商店版 Codex 的位置。先查注册表，不到一秒；电脑忙时 PowerShell 要好几秒，只在查不到时用。
function storeCodex() {
  const run = (cmd,...args)=>{ try { return execFileSync(cmd,args,{windowsHide:true,encoding:'utf8',timeout:20000,stdio:['ignore','pipe','ignore']}); } catch { return ''; } };
  const keys = run('reg.exe','query','HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages','/k','/f','OpenAI.Codex_')
    .split(/\r?\n/).filter(l=>/\\OpenAI\.Codex_[^\\]+$/.test(l)).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));
  const at = dir=>dir && path.join(dir.trim(),'app/resources/codex.exe');
  for (const key of keys) {
    const file = at(/PackageRootFolder\s+REG_SZ\s+(.+)/.exec(run('reg.exe','query',key.trim(),'/v','PackageRootFolder'))?.[1]);
    if (file && usable(file)) return file;
  }
  const file = at(run('powershell.exe','-NoProfile','-Command','(Get-AppxPackage OpenAI.Codex).InstallLocation').trim());
  return file && usable(file) ? file : undefined;
}
/** 本机装的 AI 程序，找不到返回 undefined。 */
export function findAI(provider) {
  const name = provider + (win ? '.exe' : '');
  const dirs = [...process.env.PATH.split(path.delimiter),path.join(os.homedir(),'.local','bin'),
    ...(win ? [] : ['/usr/local/bin','/opt/homebrew/bin','/Applications/Codex.app/Contents/Resources'])];
  const candidates = dirs.filter(path.isAbsolute).map(d=>path.join(d,name));
  if (win && provider==='claude') candidates.push(path.join(process.env.APPDATA||'','npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'));
  if (win && provider==='codex') {
    const base=path.join(process.env.APPDATA||'','npm/node_modules/@openai/codex/node_modules/@openai');
    const arch=process.arch==='arm64'?'aarch64':'x86_64';
    candidates.push(path.join(base,'codex-win32-'+process.arch,'vendor',arch+'-pc-windows-msvc/codex/codex.exe'));
  }
  const found = candidates.find(usable);
  if (found) return found;
  return (win && provider==='codex' && storeCodex()) || inEditors(provider).map(d=>path.join(d,name)).find(usable);
}
export function program({provider, executable='', model='', effort='', access='full'}) {
  if (!Object.hasOwn(AI,provider) || typeof executable !== 'string' ||
      typeof model !== 'string' || !/^(?:[\w][\w./:-]{0,99})?$/.test(model) ||
      !['','low','medium','high','xhigh','max'].includes(effort) || !['full','limited'].includes(access)) throw Error('请检查 AI、模型、思考强度和权限');
  const {name,url} = AI[provider], file = executable ? usable(executable) && executable : findAI(provider);
  if (!file) throw Error(executable ? '填的路径找不到 '+name+'，请核对，或清空让它自动找' : '找不到 '+name+'。先到 '+url+' 安装并登录，再试一次；装在别处就在「更多设置」里填程序路径');
  return {file,provider,model,effort,access};
}

// 用自己配的接口或密钥时，“登录状态”说明不了能不能用。只看有没有配，不读出内容。
function ownAccount(provider,env) {
  const text = f=>{ try { return fs.readFileSync(f,'utf8'); } catch { return ''; } };
  if (provider==='codex') return !!env.CODEX_API_KEY || !!env.OPENAI_API_KEY ||
    /^\s*model_provider\s*=\s*["'](?!openai["'])/m.test(text(path.join(env.CODEX_HOME || path.join(os.homedir(),'.codex'),'config.toml')));
  return ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX'].some(k=>env[k]) ||
    /"(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|apiKeyHelper)"/.test(text(path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude'),'settings.json')));
}
/** true 已登录，false 没登录，null 说不准（自己配的接口、旧版本没有这条命令）。不记录输出，里面有账号。 */
export async function loggedIn({file,provider},env = process.env) {
  const said = await new Promise(done=>execFile(file,provider==='codex' ? ['login','status'] : ['auth','status'],
    {env,windowsHide:true,timeout:10000,encoding:'utf8'},(e,out,err)=>done(out+err)));
  if (!/not logged in|"loggedIn":\s*false/i.test(said)) return /logged in|"loggedIn":\s*true/i.test(said) ? true : null;
  return ownAccount(provider,env) ? null : false;
}

function failure(raw) {
  if (/quota|rate.limit|usage.limit|credit balance|429|额度|用量上限/i.test(raw)) return 'AI 额度用完或请求太频繁。过一会儿重试，或换一个 AI。';
  if (/unauthori|login|log in|logged in|sign in|authentication|api.key|401|未登录/i.test(raw)) return 'AI 尚未登录或登录已过期。打开它登录一次，再重试。';
  // 认不出的错误附上程序自己的说法，看不懂也能拿去问人。
  const line = raw.trim().split('\n').findLast(s=>s.trim()) || '', own = /"message":\s*"((?:[^"\\]|\\.)+)"/.exec(line)?.[1] ?? (/^[{[]/.test(line) ? '' : line);
  return 'AI 未能完成，请检查网络和模型设置，再重试。'+(own && !secret.test(own) ? '它说：'+mask(own).slice(0,160) : '');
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
  // 下载 ZIP 解压的文件夹不是 git 仓库，Codex 不加这一项就拒绝开工。
  const args = codex ? ['exec','--json','--ephemeral','--skip-git-repo-check','--add-dir',dir]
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
      try { e=JSON.parse(line); } catch { error=(error+'\n'+line).slice(-4096); return; }
      if (!e || typeof e!=='object') return;
      if (e.type==='turn.failed' || e.is_error || e.type==='error' || e.error) {
        failed ||= e.type!=='error' || !/reconnecting/i.test(line);
        error=(error+'\n'+line).slice(-4096);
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
