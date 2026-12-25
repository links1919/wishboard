import { assist, placeHint } from '../assist.js';
import { groupOverlay,candidateInput } from '../placement/confirmed.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { previewSvg } from '../../tools/preview-svg.js';
import { routeDesign } from '../route/router.js';
import { routeVariantsSync } from '../route/variants.js';
import { resolveDefaultMultiVariants } from '../route/params.js';
import { formatFailure } from '../route/report.js';
import { svgToPng } from '../route/preview.js';
import { checkRoutePlan, formatPlanCheck } from '../route/plan.js';
import { copperLayers } from '../geom/layers.js';
import {
  initReviewFromRouted, loadReviewState,
  reviewShow, reviewTry, reviewPick, reviewDone,
  formatReviewStart, formatReviewShow, formatReviewTry, formatReviewPick, formatReviewDone
} from '../route/review.js';
import { placementView, writePlacement } from '../placement/view.js';
import { parseArgs } from '../cli/args.js';
import { resolveGroups, describeGroups } from '../placement/choices.js';
import { arrange,moveGroup } from '../placement/arrange.js';
import { load, read, json } from './pack.js';
import { layoutChecks, layoutText } from '../placement/checks.js';
import { check, frame, positionedFrame } from './placement.js';
import { plain, save } from '../util/atomic.js';
import { measure } from './metrics.js';

export function resolveExamVariants(override = undefined) {
  if (override !== undefined && override !== null) return Number(override);
  return 1;
}

export function resolveExamReviewVariants(override = undefined) {
  if (override !== undefined && override !== null) return Number(override);
  return resolveDefaultMultiVariants();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const obj = JSON.parse(raw);
      const pid = Number(obj.pid);
      return Number.isInteger(pid) && pid > 0
        ? { pid, cmd: obj.cmd || null, startedAt: obj.startedAt || null }
        : null;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? { pid: n, cmd: null, startedAt: null } : null;
  } catch {
    return null;
  }
}

/**
 * 申请考场独占锁（写进程号）：
 *   - 进程仍在运行：报“上一条命令还在运行，请等它结束”（不暴露 EEXIST）；
 *   - 进程已退出（超时被杀/中断残留锁）：自动接管并在 记录.jsonl 记一行“上一条命令被中断”，被中断命令不计次数。
 */
function acquireExamLock(lockPath, logPath, cmd) {
  const payload = `${JSON.stringify({ pid: process.pid, cmd, startedAt: new Date().toISOString() })}\n`;
  for (let i = 0; i < 3; i += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const info = readLockInfo(lockPath);
      if (!info) {
        const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        if (!st) continue; // 刚被释放，重试
        // 空锁刚创建不到 1 秒时视为另一进程正在写入；否则按异常残留旧锁处理
        if (Date.now() - st.mtimeMs < 1000) {
          throw Error('上一条命令还在运行，请等它结束');
        }
      }
      if (info && isPidAlive(info.pid)) {
        throw Error('上一条命令还在运行，请等它结束');
      }
      try { fs.unlinkSync(lockPath); } catch (ue) { if (ue && ue.code !== 'ENOENT') throw ue; }
      let fd;
      try {
        fd = fs.openSync(lockPath, 'wx');
      } catch (re) {
        if (re && re.code === 'EEXIST') continue;
        throw re;
      }
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      fs.appendFileSync(logPath, `${JSON.stringify({
        时间: new Date().toISOString(),
        命令: '中断记录',
        说明: '上一条命令被中断',
        开始时间: info?.startedAt,
        被中断命令: info?.cmd || null,
        被中断PID: info?.pid || null
      })}\n`);
      return;
    }
  }
  throw Error('上一条命令还在运行，请等它结束');
}

function releaseExamLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
}

export function assemble(data, rows) {
  const errors = check(data, rows);
  if (errors.length) throw Error(errors.join('\n'));
  return frame(data, rows);
}

export function evaluate({ design, geometry }, data, routes = undefined, opts = {}) {
  let report;
  let alternatives = [];
  if (routes === undefined) {
    const variants = resolveExamVariants(opts.variants);
    const routeOpts = { stripTracks: true, stitch: true, context: 'standalone', explainFailures: true };
    if (variants > 1) {
      ({ design, report, alternatives } = routeVariantsSync(design, geometry, { ...routeOpts, variants }));
    } else {
      ({ design, report } = routeDesign(design, geometry, routeOpts));
    }
  } else {
    const nets = new Set(data.nets.map(n => n.网络));
    const xy = a => Array.isArray(a) && a.length === 2 && a.every(Number.isFinite);
    const positive = v => Number.isFinite(v) && v > 0;
    if (!Array.isArray(routes?.tracks) || !Array.isArray(routes.vias)) throw Error('需要 tracks、vias 数组');
    routes.tracks.forEach((t,i) => {
      if (!nets.has(t?.net) || !copperLayers(design).includes(t.layer) || !positive(t.width) || !Array.isArray(t.points) || t.points.length < 2 || !t.points.every(xy)) throw Error(`tracks[${i}] 走线格式错误`);
    });
    routes.vias.forEach((v,i) => {
      if (!nets.has(v?.net) || !xy(v.at) || !positive(v.diameter) || !positive(v.drill)) throw Error(`vias[${i}] 过孔格式错误`);
    });
    const meta = routes.teardrops && Array.isArray(routes.teardrops)
      ? { ...design.meta, layout: { ...(design.meta?.layout || {}), teardrops: routes.teardrops } }
      : design.meta;
    design = { ...design, meta, pcb: { ...design.pcb, mode: 'routed', tracks: routes.tracks, vias: routes.vias } };
  }
  return { design, geometry, report, alternatives, ...measure({design,geometry},data.parts) };
}

export function summary({ stats: s, report, dead, drc, opens, failures }) {
  const lines = [`布通 ${s.布通}，非地过孔 ${s.非地过孔}，非地线长 ${s.非地线长} mil，DRC 错误 ${s.DRC错误}，死头 ${s.死头}，lint ${s.lint}`];
  for (const n of opens) lines.push(`${n.net} 断开：${n.islands.map(a => a.join('、')).join(' / ')}`);
  for (const f of report?.failures || []) {
    lines.push(...formatFailure(f).filter(l => !l.includes('可选的修改') && !/^    /.test(l)));
    if (f.explain) lines.push(`  --explain：实际线长 ${f.explain.actual.length_mil} mil`);
  }
  for (const e of drc) lines.push(`${/^DL-0[1-4]$/.test(e.code) ? e.distance <= 0 ? '短路' : '间距不足' : e.code} ${e.text} @ ${e.at || ''}`);
  for (const d of dead) lines.push(`死头 ${d.net} 第 ${d.layer} 层 @ ${d.at}`);
  for (const x of failures) lines.push(`${x.id} ${x.title}`);
  return lines.join('\n');
}

function writeExamPreview(dir, result) {
  const svgStr = previewSvg(result);
  const svgPath = path.join(dir, '预览.svg');
  const pngPath = path.join(dir, '预览.png');
  fs.writeFileSync(svgPath, svgStr);
  const wm = /\bwidth="(\d+(?:\.\d+)?)"/.exec(svgStr);
  const hm = /\bheight="(\d+(?:\.\d+)?)"/.exec(svgStr);
  const width = wm ? Number(wm[1]) : 1200;
  const height = hm ? Number(hm[1]) : 900;
  svgToPng(svgPath, pngPath, { width, height });
}

function checkCoreFiles(dir, extraNames = []) {
  for (const name of ['placement.json','记录.jsonl','记录.jsonl.lock','器件.json','板子.json','网络.json','routes.json','改线说明.md','预览.svg','预览.png','摆放.svg','摆放.png',...extraNames]) {
    const f = path.join(dir, name);
    const stat = fs.lstatSync(f,{ throwIfNoEntry:false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('考场只接受独立普通文件');
  }
  const history = fs.lstatSync(path.join(dir, '摆放历史'), { throwIfNoEntry: false });
  if (history && !history.isDirectory()) throw Error('摆放历史 必须是考场内的普通目录');
  const revStat = fs.lstatSync(path.join(dir, 'review'), { throwIfNoEntry: false });
  if (revStat && !revStat.isDirectory()) throw Error('review 必须是考场内的普通目录');
}

/** 方式 C 文件参数校验：只允许考场目录里的普通文件名，拒绝任何路径、相对跳转或链接。 */
export function assertPlainExamFile(dir, name) {
  if (typeof name !== 'string' || !name.trim()) throw Error('文件名不能为空');
  if (name.includes('/') || name.includes('\\') || name.includes(':') || name.includes('\0') || name === '.' || name === '..' || name.includes('..')) {
    throw Error(`只接受考场目录里的普通文件名，不接受路径：${name}`);
  }
  if (path.basename(name) !== name) throw Error(`只接受考场目录里的普通文件名，不接受路径：${name}`);
  const full = path.join(dir, name);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat) throw Error(`考场目录里找不到文件：${name}`);
  if (!stat.isFile() || stat.nlink !== 1) throw Error(`只接受考场目录里的独立普通文件，不接受链接或目录：${name}`);
  return full;
}

// 只比较有效摆放字段（同装配精度），快照仍保留原始字节，便于方式 C 恢复指纹。
export function placementKey(rows) {
  return JSON.stringify(rows.map(({ ref, x, y, rot, side }) =>
    [ref, Math.round(x*1000), Math.round(y*1000), rot, side]).sort(([a],[b]) => a.localeCompare(b, 'en')));
}

export function snapshot(dir, rows, raw) {
  const history = path.join(dir, '摆放历史');
  if (!fs.existsSync(history)) fs.mkdirSync(history);
  if (!fs.lstatSync(history).isDirectory()) throw Error('摆放历史 必须是考场内的普通目录');
  const key = placementKey(rows);
  let last = 0, match;
  for (const name of fs.readdirSync(history)) {
    if (!/^\d{3,}\.json$/.test(name)) continue;
    const file = assertPlainExamFile(history, name);
    const number = name.slice(0,-5);
    last = Math.max(last, Number(number));
    if (placementKey(read(file)) === key) match = number;
  }
  if (match) return match;
  const number = String(last+1).padStart(3,'0');
  fs.writeFileSync(path.join(history, `${number}.json`), raw, { flag: 'wx' });
  return number;
}

export function checkBoard(dir,zoom) {
  if (!fs.existsSync(path.join(dir,'进度.json'))) throw Error('需要含进度.json 的板目录');
  return placementCheck(dir,load(dir),fs.readFileSync(path.join(dir,'placement.json')),{},path.join(dir,'记录.jsonl'),zoom);
}

function placementCheck(dir, data, raw, entry, log, zoom) {
  let rows, errors;
  const invalid = new Set();
  if (!raw) errors = ['缺少 placement.json'];
  else try { rows = JSON.parse(raw.toString().replace(/^\uFEFF/,'')); }
  catch (e) { errors = [`placement.json 不是合法的 JSON：${e.message}`]; }
  errors ??= check(data, rows, invalid);
  const { parts, missing, ex } = positionedFrame(data, rows);
  const view = placementView(ex, { parts, missing, invalid, errors: errors.length, zoom });
  const last = fs.existsSync(log) && fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
    .map(l => JSON.parse(l)).findLast(r => r.命令 === 'check' && r.指标);
  const previous = last && { ...last.指标, 已摆器件: last.已摆器件 };
  const note = writePlacement(view.image, path.join(dir, '摆放'));
  entry.指标 = view.stats;
  entry.已摆器件 = view.placedRefs;
  if (!errors.length) entry.摆放编号 = snapshot(dir, rows, raw);
  const summary = view.summary({ previous, number: entry.摆放编号, note });
  // arrange 已在自己的摘要中列过同一份检查。
  const enabled = assist(path.join(dir, 'ui'));
  const text = entry.整理 ? summary : [summary, layoutText(layoutChecks(ex, groupOverlay(dir).groups, enabled)),
    ...(enabled ? [placeHint] : [])].join('\n');
  if (errors.length) throw Error([text, ...errors].join('\n'));
  return text;
}

// 与次数共用原追加日志和排他锁；旧日志没有开始时间时从本条算起，不追溯扣时。
function finishCommand(log, entry, status) {
  const history = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const start = history.find(e => Number.isFinite(Date.parse(e.开始时间)))?.开始时间;
  entry.开始时间 = start || entry.时间;
  const elapsed = Math.max(0, (Date.now() - Date.parse(entry.开始时间)) / 60000);
  const mode = read(path.join(path.dirname(log), '板子.json')).方式;
  const limit = mode === 'C' ? 90 : 60;
  entry.已用分钟 = Number(elapsed.toFixed(2));
  entry.超时 = elapsed > limit;
  history.push(entry);
  const left = (cmd, max) => Math.max(0, max - history.filter(e => e.命令 === cmd).length);
  const tries = history.filter(e=>e.命令==='try');
  const starts = left('route review start', mode === 'C' ? 3 : 0);
  const messages = [];
  if (!start && entry.命令 !== 'start') messages.push('未运行 start，从这条命令算起');
  if (entry.命令 === 'route review start' && !tries.length) messages.push(`还没有用过 place try`);
  messages.push(`已用 ${elapsed.toFixed(1)} 分钟，还剩 ${Math.max(0, limit - elapsed).toFixed(1)} 分钟${entry.超时 ? '（已超时，仍可继续）' : ''}；place try 已用 ${tries.length} 次；route review start 还剩 ${starts} 次`);
  if (entry.命令==='try' && tries.length>=3 && tries.slice(-3).every(t=>
      (t.错误 || JSON.stringify(t.指标))===(entry.错误 || JSON.stringify(entry.指标))))
    messages.push('连续 3 次没有改善，建议换思路，或把目前最好的结果交给用户看。');
  fs.appendFileSync(log, JSON.stringify(entry) + '\n');
  status?.(messages.join('\n'));
}

function grouping(dir, cmd, opts, entry) {
  const file = name => path.join(dir, name + '.json');
  if (!opts.place && !fs.existsSync(file('原理图位置'))) throw Error('考场未开启分组');
  if (opts.reset && opts.choose !== undefined) throw Error('--reset 和 --choose 不能一起用');
  const data = { parts: read(file('器件')), nets: read(file('网络')) };
  const positions = fs.existsSync(file('原理图位置')) ? read(file('原理图位置')) : {};
  if (cmd === 'arrange' && !fs.existsSync(file('分组'))) throw Error('请先运行 place group');
  const previous = !opts.reset && fs.existsSync(file('分组')) ? read(file('分组')).选择 : {};
  const changes = opts.choose === undefined ? {} : read(opts.place ? path.resolve(opts.choose) : assertPlainExamFile(dir, opts.choose));
  const groups = resolveGroups(data, positions, previous, changes);
  entry.选择 = groups.选择 || {};
  if (cmd === 'group') {
    fs.writeFileSync(file('分组'), json(groups));
    fs.writeFileSync(path.join(dir, '分组.md'), describeGroups(groups));
  }
  return groups;
}

// 看板候选只读考场，不进入 attempt 的计时、日志、预览和快照流程。
export function arrangeFile(dir, opts) {
  const out = path.resolve(opts.out);
  const detail = out + '.details.json';
  plain(detail);
  const target = plain(out) ? fs.realpathSync(out) : path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
  const relative = path.relative(fs.realpathSync(dir), target);
  if (/^placement\.json$/i.test(path.basename(target)) || /^(placement\.json|记录\.jsonl|摆放历史([\\/].*)?)$/i.test(relative)) throw Error('--out 不能覆盖当前摆放、记录或摆放历史');
  const groups = grouping(dir, 'arrange', opts, {});
  const data = load(dir);
  const execute = opts.group ? moveGroup : arrange;
  const { rows, summary, details } = execute(data, candidateInput(dir,data,opts.file), groups, { ...opts,
    wholeBoard:fs.existsSync(path.join(dir,'进度.json')),
    roles:fs.existsSync(path.join(dir,'电路要点.json')) ? read(path.join(dir,'电路要点.json')).网络 : undefined,
    targets:opts.targets===undefined ? undefined : read(opts.targets), assist:assist(path.join(dir,'ui')) });
  const errors = check(data, rows);
  save(detail, Buffer.from(json({...details,errors})));
  save(out, Buffer.from(json(rows)));
  return { ok: !errors.length, text: [summary,errors.length ? '检查不合法：'+errors.join('；') : '检查合法'].join('\n') };
}

export function attempt(dir, cmd, zoom = null, status, opts = {}) {
  const file = path.join(dir,'placement.json'), log = path.join(dir,'记录.jsonl');
  const entry = { 时间: new Date().toISOString(), 命令: cmd, SHA256: null };
  // 不通过考生创建的链接向考场外写文件。
  const grouped = ['group','arrange'].includes(cmd);
  checkCoreFiles(dir, grouped ? ['分组.json','分组.md','原理图位置.json'] : []);
  const lock = log+'.lock';
  acquireExamLock(lock, log, `place ${cmd}`);
  try {
    if (cmd === 'start') return '考场计时已开启，重复运行不重置。';
    const raw = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (raw) entry.SHA256 = createHash('sha256').update(raw).digest('hex');
    if (grouped && opts.argv) opts = parseArgs(opts.argv, cmd === 'group'
      ? { values:['choose'], flags:['reset'] } : { values:['only','side','targets'], flags:['redo'] });
    const groups = grouped && grouping(dir, cmd, opts, entry);
    if (cmd === 'group') return `已写分组.json、分组.md，${groups.主件.length} 个主件，${Object.keys(entry.选择).length} 组已选。`;
    if (!raw && cmd !== 'check') throw Error('缺少 placement.json');
    const data = load(dir);
    if (cmd === 'arrange') {
      if (opts.targets!==undefined) opts.targets = read(assertPlainExamFile(dir,opts.targets));
      const result = arrange(data, JSON.parse(raw.toString().replace(/^\uFEFF/,'')), groups, { ...opts, assist: assist(path.join(dir, 'ui')) });
      const updated = json(result.rows);
      const detail = file+'.details.json';
      plain(detail);
      save(detail,Buffer.from(json({...result.details,errors:check(data,result.rows)})));
      fs.writeFileSync(file, updated);
      entry.SHA256 = createHash('sha256').update(updated).digest('hex');
      entry.整理 = { 仅: opts.only, 指定面: opts.side, 重摆: !!(opts.redo || opts.side), 摘要: result.summary };
      try { return result.summary + '\n' + placementCheck(dir,data,updated,entry,log,null).replace(/[\r\n]+/g,'；'); }
      catch (e) { throw Error(result.summary + '\n' + e.message.replace(/[\r\n]+/g,'；')); }
    }
    if (cmd === 'check') {
      if (zoom) entry.区域 = zoom;
      return placementCheck(dir, data, raw, entry, log, zoom);
    }
    const ex = assemble(data, JSON.parse(raw.toString().replace(/^\uFEFF/,'')));
    const result = evaluate(ex, data, data.board.方式 === 'B' ? read(path.join(dir,'routes.json')) : undefined, { variants: 1 });
    entry.指标 = result.stats;
    writeExamPreview(dir, result);
    return summary(result);
  } catch (e) {
    entry.错误 = e.message;
    throw e;
  } finally {
    try {
      if (cmd !== 'group' || fs.existsSync(path.join(dir,'板子.json'))) finishCommand(log, entry, status);
    } finally { releaseExamLock(lock); }
  }
}

/** 方式 C 的 route review / route plan-check 考场受控入口（记录到 记录.jsonl，严格校验参数与文件）。 */
export async function examRoute(dir, argv, status) {
  const file = path.join(dir, 'placement.json');
  const log = path.join(dir, '记录.jsonl');
  const reviewDir = path.join(dir, 'review');
  const entry = { 时间: new Date().toISOString(), 命令: argv.slice(0, 3).join(' '), 参数: argv, SHA256: null };
  checkCoreFiles(dir);
  const lock = `${log}.lock`;
  acquireExamLock(lock, log, entry.命令);
  try {
    const raw = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const placeSha = raw ? createHash('sha256').update(raw).digest('hex') : null;
    entry.SHA256 = placeSha;
    const data = load(dir);
    if (data.board.方式 !== 'C') throw Error('只有方式 C 考场允许运行 route review 与 route plan-check');
    if (argv[0] !== 'route') throw Error('只允许 route review 或 route plan-check');

    const sub = argv[1];
    if (sub === 'plan-check') {
      const a = parseArgs(argv.slice(2), { positional: 1, values: [], flags: ['json'] });
      if (a._.length !== 1) throw Error('用法：route plan-check <规划文件名.json>');
      const planPath = assertPlainExamFile(dir, a._[0]);
      const planDoc = read(planPath);
      let design;
      let geometry;
      if (fs.existsSync(path.join(reviewDir, 'review.json'))) {
        const rev = loadReviewState(reviewDir);
        design = read(path.join(reviewDir, rev.current, 'design.json'));
        geometry = read(path.join(reviewDir, 'geometry.json'));
      } else {
        if (!raw) throw Error('缺少 placement.json');
        const ex = assemble(data, JSON.parse(raw.toString().replace(/^\uFEFF/, '')));
        design = ex.design;
        geometry = ex.geometry;
      }
      const res = checkRoutePlan(planDoc, design, geometry);
      entry.指标 = { ok: res.ok, errors: res.errors.length, conflicts: res.conflicts.length, warnings: res.warnings.length };
      const out = a.json ? JSON.stringify(res, null, 2) : formatPlanCheck(res, a._[0]);
      if (!res.validInput) throw Error(out);
      return { ok: res.ok, text: out };
    }

    if (sub !== 'review') throw Error('只允许 route review 或 route plan-check');
    const action = argv[2];
    const rest = argv.slice(3);

    if (action === 'start') {
      const a = parseArgs(rest, { values: [], flags: ['json', 'no-png'] });
      if (a._.length) throw Error('route review start 不接受额外位置参数');
      const usedStarts = fs.existsSync(log)
        ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l && JSON.parse(l).命令 === 'route review start').length
        : 0;
      if (usedStarts >= 3) throw Error('route review start 最多 3 次，已用完');
      if (!raw) throw Error('缺少 placement.json');
      const ex = assemble(data, JSON.parse(raw.toString().replace(/^\uFEFF/, '')));
      const variants = resolveExamReviewVariants();
      const evalRes = evaluate(ex, data, undefined, { variants });
      const res = initReviewFromRouted({
        reviewDir,
        mode: 'exam',
        level: null,
        designObj: evalRes.design,
        geometryObj: evalRes.geometry,
        designLabel: 'placement.json',
        geometryLabel: 'geometry.json',
        variants,
        keep: false,
        v0VariantId: evalRes.report?.variants ? evalRes.report.variants.winnerId : 'default',
        alternatives: evalRes.alternatives || [],
        variantsReport: evalRes.report?.variants || null,
        examMeta: { placementSha256: placeSha, startCount: usedStarts + 1 },
        reset: true
      });
      entry.指标 = { startCount: usedStarts + 1, routesHash: res.review.versions.v0.routesHash, variants };
      return { ok: true, text: a.json ? JSON.stringify(res.review, null, 2) : formatReviewStart(res) };
    }

    if (action === 'show') {
      const a = parseArgs(rest, { values: ['version', 'zoom'], flags: ['congestion', 'json', 'no-png'] });
      if (a._.length) throw Error('route review show 不接受额外位置参数');
      loadReviewState(reviewDir, { mode: 'exam' });
      const res = reviewShow({
        dir: reviewDir,
        version: a.version || null,
        zoom: a.zoom || null,
        congestion: !!a.congestion,
        noPng: !!a['no-png']
      });
      entry.指标 = { version: res.version, routesHash: res.routesHash, zoom: res.zoom };
      return { ok: true, text: a.json ? JSON.stringify({ version: res.version, routesHash: res.routesHash, hotspots: res.hotspots.hotspots }, null, 2) : formatReviewShow(res) };
    }

    if (action === 'try') {
      const a = parseArgs(rest, { values: ['goal', 'edits', 'plan', 'only', 'from'], flags: ['json', 'no-png'] });
      if (a._.length) throw Error('route review try 不接受额外位置参数');
      loadReviewState(reviewDir, { mode: 'exam' });
      const editsPath = a.edits ? assertPlainExamFile(dir, a.edits) : null;
      const planPath = a.plan ? assertPlainExamFile(dir, a.plan) : null;
      const res = await reviewTry({
        dir: reviewDir,
        goal: a.goal || '',
        edits: editsPath,
        plan: planPath,
        only: a.only || null,
        from: a.from || null,
        noPng: !!a['no-png']
      });
      entry.指标 = {
        ok: res.ok,
        rejected: res.rejected,
        suggestion: res.suggestion,
        consumedRound: res.consumedRound,
        version: res.version || null,
        autoAdopted: !!res.autoAdopted,
        roundsUsed: res.review.roundsUsed
      };
      return { ok: res.ok, text: a.json ? JSON.stringify(entry.指标, null, 2) : formatReviewTry(res) };
    }

    if (action === 'pick') {
      const a = parseArgs(rest, { positional: 1, values: ['version', 'reason'], flags: ['json'] });
      loadReviewState(reviewDir, { mode: 'exam' });
      const ver = a._[0] || a.version;
      const res = reviewPick({ dir: reviewDir, version: ver, reason: a.reason || '' });
      entry.指标 = { version: res.version, worseNotice: res.worseNotice };
      return { ok: true, text: a.json ? JSON.stringify(entry.指标, null, 2) : formatReviewPick(res) };
    }

    if (action === 'done') {
      const a = parseArgs(rest, { values: ['reason'], flags: ['json'] });
      if (a._.length) throw Error('route review done 不接受额外位置参数');
      const rev = loadReviewState(reviewDir, { mode: 'exam' });
      if (!rev.exam || rev.exam.placementSha256 !== placeSha) {
        throw Error('placement.json 在 route review start 之后被修改过：请先重新运行 .\\wish.cmd route review start（其他系统 ./wish route review start）再改线和结束');
      }
      const res = await reviewDone({ dir: reviewDir, reason: a.reason || '' });
      entry.指标 = { finalVersion: res.finalVersion, routesHash: res.routesHash, worseNotice: res.worseNotice };
      return { ok: true, text: a.json ? JSON.stringify(entry.指标, null, 2) : formatReviewDone(res) };
    }

    throw Error('route review 只允许 start、show、try、pick、done');
  } catch (e) {
    entry.错误 = e.message;
    throw e;
  } finally {
    try { finishCommand(log, entry, status); } finally { releaseExamLock(lock); }
  }
}
