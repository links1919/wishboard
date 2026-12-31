// 客户端操作的唯一入口（任务 04）：所有需要嘉立创EDA专业版客户端的操作都通过这个模块调用。
//
//   - 本地导入 .epro2 用官方 CLI 的空会话和 invoke。其余调用官方 easyeda-eprj3 Skill 的 build.js 和
//     eda.js 的 doctor、sch-drc、screenshot、route、run 子命令；不调用 open.js、init.js（任务 04 第 9 节）；
//   - 画板五步和取器件用仓库自带的几个官方脚本；十步流水线要 build.js，仍用用户装的完整 Skill（full）；
//   - 客户端里运行的脚本是 WishBoard 自己写的，放在 src/client/scripts/，经 `eda.js run --file` 执行；
//   - 每条命令都经 runlog 记到工作目录的 logs/（命令行、开始结束时间、退出码、完整输出）；
//   - 找不到客户端或版本太旧时，给出统一的中文提示 CLIENT_MISSING_TEXT，调用方据此停下，不报错退出。
//
// 环境变量：
//   WISH_NO_CLIENT=1   当作没有客户端（离线回放、测试用）；
//   WISH_EPRJ3_DIR     指定官方 Skill 的目录；
//   LCEDA_PRO_CLI      指定客户端程序，平时自动找（find.js）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { findSkill, bridgeSkill } from '../verify/official.js';
import { findClient } from './find.js';
import { createRunLog, jsonFromOutput } from './runlog.js';

export const MIN_CLIENT_VERSION = '4.1.126';
export const CLIENT_MISSING_TEXT = `需要嘉立创EDA专业版 ≥ ${MIN_CLIENT_VERSION}。离线部分（第 1～7、9 步）已经完成，可以停在这里。`;
export const DOWNLOAD_URL = 'https://lceda.cn/page/download';
export const ONLINE_TEXT = '嘉立创EDA 现在是全在线模式，连不上。点它右上角的齿轮，把运行模式改成半离线';
export const SILENT_TEXT = '嘉立创EDA 没有回应。把它打开，等开始页出来再试，运行模式要选半离线';
/** `lceda-pro mode query` 的结果 → online / half / offline；老版本没有这条命令，记 null。 */
export const modeOf = (j) => ({ ONLINE: 'online', HALF_OFFLINE: 'half', OFFLINE: 'offline' })[j?.value?.mode?.toUpperCase()] ?? null;
export const SCRIPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'scripts');

/** 版本比较：'4.1.126.e878aa07' ≥ '4.1.126'。 */
export function versionAtLeast(v, min) {
  const a = String(v || '').split('.').map((x) => parseInt(x, 10));
  const b = String(min).split('.').map((x) => parseInt(x, 10));
  for (let i = 0; i < b.length; i += 1) {
    const x = Number.isFinite(a[i]) ? a[i] : 0;
    if (x !== b[i]) return x > b[i];
  }
  return true;
}

/** 官方 Skill 里客户端相关的两个脚本。 */
function clientSkill(env, home) {
  const skill = findSkill(home ? { env, home } : { env });
  if (skill.notFound) return { error: `找不到官方 easyeda-eprj3 Skill（试过：${skill.tried.join('；')}）` };
  for (const s of ['build.js', 'eda.js']) {
    if (!fs.existsSync(path.join(skill.dir, 'scripts', s))) return { error: `官方 Skill ${skill.dir} 缺少 scripts/${s}` };
  }
  return { skill };
}

/** 不启动客户端的快速判断（wish next 的步骤卡用）：返回停下的原因，或 null。真正的版本检查在 connect()。
 *  home 只给测试用（默认 os.homedir()，与 wish verify 找官方 Skill 的顺序相同）。 */
export function clientUnavailable(env = process.env, { home = null } = {}) {
  if (env.WISH_NO_CLIENT === '1') return `${CLIENT_MISSING_TEXT}（WISH_NO_CLIENT=1）`;
  const cs = clientSkill(env, home);
  return cs.error ? `${CLIENT_MISSING_TEXT}（${cs.error}）` : null;
}

/**
 * 打开一个客户端连接（只做检查，不启动任何窗口）：找客户端，运行 `eda.js doctor` 检查版本，再看运行模式。
 * @param {{logDir: string, env?: object, runlog?: object, full?: boolean}} o full：要 build.js，用用户装的完整 Skill
 * @returns {Client | {ok: false, message: string, reason: string}}
 */
export function connect({ logDir, env = process.env, runlog = null, home = null, full = false }) {
  const log = runlog || createRunLog(logDir);
  if (env.WISH_NO_CLIENT === '1') {
    return { ok: false, reason: 'WISH_NO_CLIENT=1（当作没有客户端）', message: CLIENT_MISSING_TEXT, log };
  }
  const cs = full ? clientSkill(env, home) : { skill: bridgeSkill(env) };
  const bin = findClient(env), error = cs.error || (bin ? null : `没找到嘉立创EDA 专业版，请到 ${DOWNLOAD_URL} 下载安装`);
  if (error) {
    log.note('client-missing', error);
    return { ok: false, reason: error, message: CLIENT_MISSING_TEXT, log };
  }
  process.env.LCEDA_PRO_CLI = bin; // 官方脚本和它的子进程按这个找
  const client = makeClient(cs.skill, log);
  const d = client.doctor();
  if (!d.ok) return { ok: false, reason: d.reason, message: CLIENT_MISSING_TEXT, log, doctor: d };
  client.version = d.version;
  client.mode = modeOf(jsonFromOutput(log.run('mode', bin, ['mode', 'query'], { timeout: 20000 }).stdout));
  if (client.mode === 'online') return { ok: false, reason: ONLINE_TEXT, message: CLIENT_MISSING_TEXT, log };
  return client;
}

const openBoard = (board) => `const __pcb = (await pcbsOf()).find((p) => p.parentBoardName === ${JSON.stringify(board)});
if (!__pcb) throw new Error('工程里没有板子 ' + ${JSON.stringify(board)});
await eda.dmt_EditorControl.openDocument(__pcb.uuid);
await new Promise((r) => setTimeout(r, 1500));
`;

const UNREAD = '客户端读不到交付文件';
/** 把文件按 base64 分段存进客户端的全局变量。返回在客户端里拼成 File（变量 f）的代码。send(第几段, 代码) 应返回同一个序号。 */
export function sendParts(bytes, name, send, size = 800000) {
  const slot = `wishboard_${process.pid}_${Date.now()}`, parts = bytes.toString('base64').match(new RegExp(`.{1,${size}}`, 'g')) || [''];
  parts.forEach((part, i) => send(i, `${i ? '' : `globalThis.${slot} = [];\n`}if (globalThis.${slot}?.length !== ${i}) throw Error('前一段没有留下');
globalThis.${slot}.push('${part}');
return ${i};`));
  return `const parts = globalThis.${slot}; delete globalThis.${slot};
const f = new File([Uint8Array.from(atob(parts.join('')), c => c.charCodeAt(0))], ${JSON.stringify(name)}, { type: 'application/octet-stream' });
if (f.size !== ${bytes.length}) throw Error('送进客户端的文件长度不对');`;
}

/**
 * @typedef {object} Client
 * @property {true} ok
 * @property {{dir: string, version: string}} skill
 * @property {string} version 客户端版本（doctor 报的 rawVersion）
 */
function makeClient(skill, log) {
  const script = (name) => path.join(skill.dir, 'scripts', name);
  const node = (tag, name, args, timeout) => log.run(tag, process.execPath, [script(name), ...args], { cwd: skill.dir, timeout });
  /** eda.js 的输出：{ ok, value, error }。解析失败时 ok=false，带日志编号。 */
  const envelope = (r) => {
    const j = jsonFromOutput(r.stdout);
    if (!j) return { ok: false, error: r.timedOut ? '超时' : `没有 JSON 输出（退出码 ${r.exit}）`, log: r.n, raw: r };
    return { ok: !!j.ok && r.exit === 0, value: j.value, error: j.error || null, log: r.n, raw: r };
  };

  return {
    ok: true,
    skill: { dir: skill.dir, version: skill.version },
    version: null,
    log,

    doctor() {
      const r = node('doctor', 'eda.js', ['doctor'], 180000);
      const e = envelope(r);
      // 没开、正在启动或电脑太忙，都是这几种，和版本无关。
      if (r.timedOut || ['CLI_NOT_CONNECTED', 'CLI_VERSION_UNKNOWN'].includes(e.error?.code)) return { ok: false, reason: SILENT_TEXT, log: r.n };
      if (!e.ok || !e.value) return { ok: false, reason: `eda.js doctor 失败（日志 #${r.n}）：${e.error && (e.error.message || e.error) || '未知原因'}`, log: r.n };
      const v = e.value.rawVersion || e.value.version;
      if (!e.value.connected) return { ok: false, reason: SILENT_TEXT, log: r.n };
      if (!versionAtLeast(e.value.version, MIN_CLIENT_VERSION)) return { ok: false, reason: `客户端版本 ${v} 低于 ${MIN_CLIENT_VERSION}（日志 #${r.n}）`, log: r.n };
      return { ok: true, version: v, log: r.n };
    },

    /** build.js --plan：离线预检，不写工程。 */
    plan(design, dir) {
      const r = node('build-plan', 'build.js', ['--design', design, '--dir', dir, '--plan'], 300000);
      return { ok: r.exit === 0, log: r.n, out: r.stdout, err: r.stderr };
    },

    /** build.js --geometry：解析符号和封装几何（JSON 打印到标准输出），不写工程。 */
    geometry(design, dir) {
      const r = node('build-geometry', 'build.js', ['--design', design, '--dir', dir, '--geometry'], 600000);
      const j = r.exit === 0 ? jsonFromOutput(r.stdout) : null;
      return { ok: !!j, geometry: j, log: r.n, err: r.stderr };
    },

    /** build.js：构建工程；force 时覆盖已有工程。allowDrc：靠铺铜连通的网络（GND）在构建时必然报 D004，
     *  加 --allow-drc 让构建继续，DRC 结果由调用方逐条复核（见 stage.js）。 */
    build(design, dir, { report, force = false, allowDrc = false } = {}) {
      const args = ['--design', design, '--dir', dir, '--report', report];
      if (force) args.push('--force');
      if (allowDrc) args.push('--allow-drc');
      const r = node(force ? 'build-force' : 'build', 'build.js', args, 900000);
      return { ok: r.exit === 0, exit: r.exit, log: r.n, out: r.stdout, err: r.stderr };
    },

    // open 不接受 .epro2。让客户端从交付文件导入到空目录，仅在本地检查。
    // 客户端读不到用户目录下的板库（返回空文件），所以先复制到系统临时目录再导入。
    importCopy(file, dir) {
      fs.mkdirSync(dir);
      const temp = fs.mkdtempSync(path.join(os.tmpdir(),'wishboard-check-'));
      const copy = path.join(temp,path.basename(file));
      fs.copyFileSync(file,copy);
      const cli = createRequire(import.meta.url)(script('lib/cli.js'));
      const bin = cli.findCli(), session = cli.openProject(bin,null);
      try {
        const code = path.join(dir,'import.js');
        const invoke = (tag,program) => {
          fs.writeFileSync(code,program);
          return envelope(log.run(tag,bin,['invoke','--session',String(session),
            '--ext-uuid','eda','--code-file',path.resolve(code),'--timeout','120000'],{cwd:dir,timeout:150000}));
        };
        const load = source => source+`
return await eda.sys_FileManager.importProjectByProjectFile(f,'JLCEDA Pro',
  {importOption:'ImportDocument'}, {operation:'Offline Client Local Path',folderPath:${JSON.stringify(temp)},fileFormat:'eprj2'});`;
        const said = r => String(r.error?.message || r.error || '');
        let result = invoke('import-copy',load(`const f = await eda.sys_FileSystem.readFileFromFileSystem(${JSON.stringify(copy)});
if (!f?.size) throw Error('${UNREAD}');`));
        // 几 MB 的工程客户端有时读不出来，改成分段送进去再拼。
        if (!result.ok && said(result).includes(UNREAD)) result = invoke('import-parts',load(sendParts(fs.readFileSync(copy),path.basename(copy),(i,program)=>{
          const r = invoke('send-'+(i+1),program);
          if (!r.ok || r.value!==i) throw Error('客户端导入副本失败：第 '+(i+1)+' 段没有送到。'+said(r));
        })));
        if (!result.ok || !result.value?.uuid) throw Error('客户端导入副本失败：'+(result.error?.message || result.error || '客户端没有返回工程，请确认它不在全在线模式'));
        const files = fs.readdirSync(temp).filter(f=>/\.eprj2$/i.test(f));
        if (files.length !== 1) throw Error('客户端未生成唯一的本地检查工程');
        return path.join(temp,files[0]);
      } finally { cli.closeSession(bin,session); }
    },

    /** 在客户端里运行 src/client/scripts/<name>.js（eda.js run）。 */
    run(projectDir, name, args = {}, { pcb = true, board, tag = null, timeout = 600000 } = {}) {
      let file = path.isAbsolute(name) ? name : path.join(SCRIPTS_DIR, name.endsWith('.js') ? name : `${name}.js`);
      tag ??= path.basename(file, '.js');
      // 官方的 --pcb 总是打开第一块 PCB，多板工程要自己按板名打开。
      if (board) {
        const temp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wishboard-run-')), `${tag}.js`);
        fs.writeFileSync(temp, openBoard(board) + fs.readFileSync(file, 'utf8'));
        file = temp; pcb = false;
      }
      const a = ['run', '--dir', projectDir, '--file', file, '--args', JSON.stringify(args), '--timeout', String(timeout)];
      if (pcb) a.splice(5, 0, '--pcb');
      try { return envelope(node(tag, 'eda.js', a, timeout + 60000)); }
      finally { if (board) fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
    },

    schDrc(projectDir) {
      return envelope(node('sch-drc', 'eda.js', ['sch-drc', '--dir', projectDir], 300000));
    },

    /** 截图：doc = 'sch' 或 'pcb'，PNG 写到 outDir。 */
    screenshot(projectDir, outDir, doc = 'pcb') {
      return envelope(node(`screenshot-${doc}`, 'eda.js', ['screenshot', '--dir', projectDir, '--out', outDir, '--doc', doc], 300000));
    },

    /** 客户端自动布线（只在临时副本上用，任务 04 第 6 节）。 */
    autoroute(projectDir, { timeout = 900000 } = {}) {
      return envelope(node('autoroute', 'eda.js', ['route', '--dir', projectDir, '--timeout', String(timeout)], timeout + 60000));
    }
  };
}
