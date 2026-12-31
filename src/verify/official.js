// 官方 eprj3 Skill 的离线检查：validate.js、erc.js、netcheck.js、drc.js、intent.js，全部加 --json。
// 规则：只在临时副本上运行（先把工程目录和 design.json 复制到系统临时目录），不碰原工程；
// 只调用这五个离线脚本，不调用 build.js、eda.js 等会启动客户端的脚本。
// validate 的一种已知误报（空记录体的删除记录）在副本还在时识别，降为“已识别的误报”，见 false-positives.js。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { classifyValidateErrors } from './false-positives.js';

export const SKILL_NAME = 'easyeda-eprj3';

/** 五项官方检查。args 里的 P、D 分别代表临时副本中的工程目录和 design.json。 */
export const OFFICIAL_CHECKS = [
  { id: 'validate', script: 'validate.js', title: '工程文件格式', args: ['--dir', 'P', '--json'] },
  { id: 'erc', script: 'erc.js', title: '电气规则 ERC', args: ['--dir', 'P', '--design', 'D', '--json'] },
  { id: 'netcheck', script: 'netcheck.js', title: '原理图与 PCB 网表一致', args: ['--dir', 'P', '--design', 'D', '--json'] },
  { id: 'drc', script: 'drc.js', title: '本地 DRC', args: ['--dir', 'P', '--design', 'D', '--json'] },
  { id: 'intent', script: 'intent.js', title: '设计意图', args: ['--design', 'D', '--json'] }
];

/** 查找顺序：WISH_EPRJ3_DIR → ~/.claude/skills → ~/.codex/skills → ~/.agents/skills。 */
export function skillCandidates({ env = process.env, home = os.homedir() } = {}) {
  const list = [];
  if (env.WISH_EPRJ3_DIR) list.push({ dir: path.resolve(env.WISH_EPRJ3_DIR), from: '环境变量 WISH_EPRJ3_DIR' });
  for (const base of ['.claude', '.codex', '.agents']) {
    list.push({ dir: path.join(home, base, 'skills', SKILL_NAME), from: `~/${base}/skills/${SKILL_NAME}` });
  }
  return list;
}

/**
 * 找到第一个包含全部五个脚本的目录。
 * @returns {{dir, from, version} | {notFound: true, tried: string[]}}
 */
export function findSkill(opts = {}) {
  const cands = opts.candidates || skillCandidates(opts);
  const tried = [];
  for (const c of cands) {
    const missing = OFFICIAL_CHECKS.filter((k) => !fs.existsSync(path.join(c.dir, 'scripts', k.script)));
    if (missing.length) { tried.push(`${c.from}（${c.dir}）${fs.existsSync(c.dir) ? `缺少 ${missing.map((k) => k.script).join('、')}` : '不存在'}`); continue; }
    let version = null;
    try { version = JSON.parse(fs.readFileSync(path.join(c.dir, 'package.json'), 'utf8')).version || null; } catch { version = null; }
    return { dir: c.dir, from: c.from, version };
  }
  return { notFound: true, tried };
}

// 仓库自带官方 Skill 里写工程、连客户端的那几个脚本（来源见 NOTICE）。画板五步和取器件总用这份，
// 用户不用另装 Skill；只有设了 WISH_EPRJ3_DIR 才换成指定的那份。十步流水线的 build.js 和官方检查仍要完整的 Skill。
export const BUNDLED = fileURLToPath(new URL('../../vendor/easyeda-eprj3', import.meta.url));
export function bridgeSkill(env = process.env) {
  const own = env.WISH_EPRJ3_DIR && path.resolve(env.WISH_EPRJ3_DIR);
  const dir = own && ['eda.js', 'lib/eprj3.js', 'lib/cli.js', 'lib/pcb-preamble.js'].every((f) => fs.existsSync(path.join(own, 'scripts', f))) ? own : BUNDLED;
  return { dir, version: JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null };
}

/** --project 可以是工程目录，也可以是其中的 .eprj3 文件。 */
export function projectDirOf(project) {
  const p = path.resolve(project);
  if (!fs.existsSync(p)) return { error: `找不到工程：${project}` };
  const dir = fs.statSync(p).isDirectory() ? p : path.dirname(p);
  const hasProject = fs.readdirSync(dir).some((f) => f.toLowerCase().endsWith('.eprj3'));
  if (!hasProject) return { error: `${project} 里没有 .eprj3 工程文件` };
  return { dir };
}

const text = (x) => (typeof x === 'string' ? x : x && (x.msg || x.message || x.text) ? (x.msg || x.message || x.text) : JSON.stringify(x));
const codeOf = (x) => (x && typeof x === 'object' && (x.code || x.id)) || null;
const item = (level, x, extra = {}) => ({ level, code: codeOf(x), msg: text(x), ...extra });

/** 把各脚本的 JSON 归一成 { errors[], warnings[], summary }。 */
export function normalize(id, j) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  switch (id) {
    case 'netcheck': {
      const s = j.summary || {};
      const pads = arr(s.pcb).map((p) => p.pads).reduce((a, b) => a + (b || 0), 0);
      const issues = arr(j.issues).map((x) => item(x && x.level === 'warn' ? 'warning' : 'error', x));
      const errors = issues.filter((x) => x.level === 'error');
      if (j.match === false && !errors.length) errors.push({ level: 'error', code: null, msg: '原理图和 PCB 网表不一致' });
      return {
        errors, warnings: issues.filter((x) => x.level === 'warning'),
        summary: j.match ? `网表一致（${s.schematic ? s.schematic.pins : '?'} 个引脚 ↔ ${pads} 个焊盘）` : `网表不一致，${errors.length} 处问题`
      };
    }
    case 'drc': {
      const f = arr(j.findings);
      const errors = f.filter((x) => x.level === 'error').map((x) => item('error', x, { ref: x.ref || null, fix: x.fix || null }));
      const warnings = f.filter((x) => x.level !== 'error').map((x) => item('warning', x, { ref: x.ref || null, fix: x.fix || null }));
      const c = j.counts || {};
      return {
        errors, warnings,
        summary: `${typeof j.errors === 'number' ? j.errors : errors.length} 个错误，${typeof j.warnings === 'number' ? j.warnings : warnings.length} 个警告，得分 ${j.score ?? '?'}（${c.tracks ?? '?'} 段走线，${c.vias ?? '?'} 个过孔，${c.pours ?? '?'} 块铺铜）`,
        score: j.score ?? null
      };
    }
    default: {
      const errors = arr(j.errors).map((x) => item('error', x));
      const warnings = arr(j.warnings).map((x) => item('warning', x));
      let extra = '';
      if (id === 'intent') extra = `，执行了 ${arr(j.checks).length} 项检查`;
      if (id === 'erc' && j.stats && Array.isArray(j.stats.sheets)) extra = `，${j.stats.sheets.length} 页原理图`;
      return { errors, warnings, summary: `${errors.length} 个错误，${warnings.length} 个警告${extra}` };
    }
  }
}

/**
 * 在临时副本上运行五项官方检查。
 * @param {{skill: {dir}, project: string, design: string, keep?: boolean, timeoutMs?: number}} o
 * @returns {{ tmp: string|null, checks: Array<{id,title,command,exit,status:'pass'|'fail'|'error',errors,warnings,knownFalse?,summary}> }}
 */
export function runOfficial({ skill, project, design, keep = false, timeoutMs = 120000 }) {
  const pd = projectDirOf(project);
  if (pd.error) throw new Error(pd.error);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-verify-'));
  const P = path.join(tmp, 'project');
  const D = path.join(tmp, 'design.json');
  try {
    fs.cpSync(pd.dir, P, { recursive: true });
    fs.copyFileSync(design, D);
    const checks = [];
    for (const k of OFFICIAL_CHECKS) {
      const args = k.args.map((x) => (x === 'P' ? P : x === 'D' ? D : x));
      const shown = `node scripts/${k.script} ${k.args.map((x) => (x === 'P' ? '<副本>/project' : x === 'D' ? '<副本>/design.json' : x)).join(' ')}`;
      const r = spawnSync(process.execPath, [path.join(skill.dir, 'scripts', k.script), ...args], { cwd: tmp, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
      let j = null;
      try { j = JSON.parse(r.stdout); } catch { j = null; }
      if (!j) {
        const why = r.error ? r.error.message : (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' / ') || '没有输出';
        checks.push({ id: k.id, title: k.title, command: shown, exit: r.status, status: 'error', errors: [{ level: 'error', code: null, msg: `脚本没有输出 JSON：${why}` }], warnings: [], summary: '运行失败' });
        continue;
      }
      // 错误信息里的临时目录换成占位，报告在不同机器上可以比较
      const n = normalize(k.id, j);
      if (k.id === 'validate') {
        const c = classifyValidateErrors(n.errors, { root: tmp });
        if (c.knownFalse.length) {
          n.errors = c.errors;
          n.knownFalse = c.knownFalse;
          n.summary = `${n.errors.length} 个错误，${n.warnings.length} 个警告；已识别的误报 ${c.knownFalse.length} 条（降为警告）`;
        }
      }
      const clean = (s) => String(s).split(tmp).join('<副本>').split(tmp.split(path.sep).join('/')).join('<副本>')
        .replace(/<副本>[\\/][^\s:]*/g, (m) => m.replace(/\\/g, '/'));
      for (const x of [...n.errors, ...n.warnings]) x.msg = clean(x.msg);
      for (const x of n.knownFalse || []) x.original = clean(x.original);
      checks.push({ id: k.id, title: k.title, command: shown, exit: r.status, status: n.errors.length ? 'fail' : 'pass', ...n });
    }
    return { tmp: keep ? tmp : null, checks };
  } finally {
    if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 只跑官方 intent.js（设计意图），用于 wish block check：design.json 先写到系统临时目录，脚本只读这个副本。
 * @param {{skill: {dir}, design: object, timeoutMs?: number}} o
 * @returns {{status:'pass'|'fail'|'error', command, errors, warnings, summary}}
 */
export function runIntentOnly({ skill, design, timeoutMs = 60000 }) {
  const k = OFFICIAL_CHECKS.find((c) => c.id === 'intent');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-intent-'));
  const D = path.join(tmp, 'design.json');
  try {
    fs.writeFileSync(D, `${JSON.stringify(design, null, 2)}\n`);
    const command = 'node scripts/intent.js --design <副本>/design.json --json';
    const r = spawnSync(process.execPath, [path.join(skill.dir, 'scripts', k.script), '--design', D, '--json'], { cwd: tmp, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { j = null; }
    if (!j) {
      const why = r.error ? r.error.message : (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' / ') || '没有输出';
      return { status: 'error', command, errors: [{ level: 'error', code: null, msg: `脚本没有输出 JSON：${why}` }], warnings: [], summary: '运行失败' };
    }
    const n = normalize('intent', j);
    return { status: n.errors.length ? 'fail' : 'pass', command, ...n };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
