// 第 8 步 build 和第 10 步 export 的客户端流程（任务 04）。src/pipeline/impl/build.js、export.js 只是薄薄一层，调用这里。
// client 参数可以换成录制好的假客户端（test/fixtures/client/），所以整个流程不需要客户端也能测试。
//
// 第 8 步（runBuild）：
//   1. build.js --plan 离线预检，不通过就不启动客户端；
//   2. build.js --geometry → reports/geometry-built.json，与第 4 步缓存的 geometry.json 逐个焊盘比较（> 0.1 mil 列出，指明功能块）；
//   3. build.js 构建 → project/*.eprj3，构建报告 reports/build.json（工程已存在时按规则加 --force 重建）；
//   4. 按 meta.layout.teardrops 画泪滴（客户端没有泪滴 API，用同网络铜皮代替），再按 meta.layout.pours 铺铜、删除孤岛；
//   5. 客户端 PCB DRC、原理图 DRC → reports/pcb-drc.json、sch-drc.json（统一格式，见 parse.js）；
//   6. 截图 → reports/img/；构建后回读 → reports/readback.json，通孔焊盘的钻孔 → reports/holes.json；
//   汇总写 reports/client.json（wish verify 的“客户端检查”关卡读它）。
// 通过条件：构建成功；几何比较没有 > 0.1 mil 的差异；客户端 PCB DRC 0 违规；铺铜网络（GND）全部连通（孤岛数写进报告）。
//
// 第 10 步（runExport）：导出 Gerber（含钻孔）、BOM、坐标文件到 outputs/，再自动核对（exportcheck.js）→ reports/export.json。
import fs from 'node:fs';
import path from 'node:path';
import { issue } from '../pipeline/issues.js';
import { readJsonFile } from '../pipeline/files.js';
import { CLIENT_MISSING_TEXT } from './index.js';
import { parsePcbDrc, parseSchDrc, parsePour } from './parse.js';
import { compareGeometry } from './geomcmp.js';
import { holesFromReadback, holesVsGeometry } from './readback.js';
import { teardropFills } from './teardrops.js';
import { checkExports, smdRefsOf } from './exportcheck.js';
import { placePoint } from '../geom/index.js';

const writeJson = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};
const tail = (s, n = 6) => String(s || '').trim().split(/\r?\n/).filter(Boolean).slice(-n).join(' ／ ');
const failText = (env) => {
  const e = env && env.error;
  return e && typeof e === 'object' ? (e.message || e.code || JSON.stringify(e)) : (e || '没有输出');
};

/** 工程目录里有没有 .eprj3。 */
export function hasProject(dir) {
  return fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.toLowerCase().endsWith('.eprj3'));
}

/** 铺铜声明：meta.layout.pours（没有声明时不铺）。 */
export function poursOf(design) {
  const p = design.meta && design.meta.layout && design.meta.layout.pours;
  return Array.isArray(p) ? p.filter((x) => x && x.net).map((x) => ({ net: x.net, layers: x.layers || [1, 2], outline: x.outline || null })) : [];
}

/**
 * 第 8 步。
 * @param {{work: string, client: object, connectInfo?: object}} o client 是 connect() 的结果（或测试用的假客户端）
 */
export async function runBuild({ work, client }) {
  const issues = [];
  const notes = [];
  if (!client || !client.ok) return { stop: CLIENT_MISSING_TEXT, issues: [], notes: [client && client.reason ? `原因：${client.reason}` : '原因：找不到客户端'] };
  const reports = path.join(work, 'reports');
  const img = path.join(reports, 'img');
  const designFile = path.join(work, 'design.json');
  const geometryFile = path.join(work, 'geometry.json');
  const project = path.join(work, 'project');
  const d = readJsonFile(designFile);
  if (!d.ok) return { ok: false, issues: [issue('BLD-F01', 'error', 'design.json', '读不到 design.json', '回到第 4～7 步重新生成')], notes };
  const design = d.data;
  const g = readJsonFile(geometryFile);
  const geometry = g.ok ? g.data : null;
  const summary = { schema: 'wishboard-client/1', client: client.version || null, skill: client.skill || null, steps: {}, logs: [] };
  const logged = (key, env) => { if (env && env.log) summary.logs.push({ step: key, log: env.log }); return env; };
  const stopHere = (extra = {}) => { writeJson(path.join(reports, 'client.json'), { ...summary, ...extra, ok: false }); return { ok: false, issues, notes, summary }; };

  // 1. 离线预检
  const plan = logged('plan', client.plan(designFile, project));
  summary.steps.plan = { ok: plan.ok, log: plan.log };
  if (!plan.ok) {
    issues.push(issue('BLD-P01', 'error', `design.json（日志 #${plan.log}）`, `官方 build.js --plan 预检不通过：${tail(plan.err || plan.out)}`, '这是 design.json 的问题：回到第 4～7 步检查（通常是功能块模板或块参数）；不要手改 design.json'));
    return stopHere();
  }
  notes.push(`离线预检通过（build.js --plan，日志 #${plan.log}）：${tail(plan.out, 1)}`);

  // 2. 几何
  const geo = logged('geometry', client.geometry(designFile, project));
  if (!geo.ok) {
    issues.push(issue('BLD-G02', 'error', `build.js --geometry（日志 #${geo.log}）`, `导出几何失败：${tail(geo.err)}`, '重新运行 wish check；仍失败就把日志发给用户'));
    return stopHere();
  }
  writeJson(path.join(reports, 'geometry-built.json'), geo.geometry);
  const cmp = geometry ? compareGeometry(geo.geometry, geometry, design) : null;
  if (cmp) {
    writeJson(path.join(reports, 'geometry-compare.json'), cmp);
    summary.steps.geometry = { ok: cmp.ok, pads: cmp.pads, footprints: cmp.footprints, diffs: cmp.diffs.length + cmp.missing.length + cmp.extra.length, byBlock: cmp.byBlock, log: geo.log };
    notes.push(cmp.summary);
    for (const x of [...cmp.diffs, ...cmp.missing, ...cmp.extra].slice(0, 12)) {
      const where = `${x.ref}${x.num ? `.${x.num}` : ''}（功能块 ${x.block || '—'}${x.local ? `，块内位号 ${x.local}` : ''}）`;
      const what = x.field ? `${x.field} 缓存 ${x.cached}、构建 ${x.built}，差 ${x.delta ?? '—'} mil` : x.what;
      issues.push(issue('BLD-G01', 'error', where, `几何缓存与构建结果不一致：${what}`, x.block ? `功能块 ${x.block} 的几何缓存（blocks/${x.block}/block.json 的 geometry）过期：用官方 build.js --geometry 重新导出这个块的几何，写回缓存后从第 4 步重来` : '这个器件不属于任何功能块：检查 design.json 是怎么生成的'));
    }
  } else {
    issues.push(issue('BLD-G03', 'error', 'geometry.json', '没有第 4 步缓存的 geometry.json，无法比较几何', '回到第 4 步 compose'));
  }

  // 3. 构建（工程已存在：design.json 改过以后重新构建，按规则加 --force；铺铜、泪滴、截图都随之重做）
  const force = hasProject(project);
  if (force) {
    notes.push('工程已存在：按规则加 --force 重新构建（客户端里生成的泪滴、铺铜和截图是第 8 步的产物，一起重做）');
    fs.rmSync(img, { recursive: true, force: true });
  }
  const pourNets = new Set(poursOf(design).map((p) => p.net));
  const bld = logged('build', client.build(designFile, project, { report: path.join(reports, 'build.json'), force, allowDrc: pourNets.size > 0 }));
  const br = readJsonFile(path.join(reports, 'build.json'));
  const report = br.ok ? br.data : null;
  summary.steps.build = { ok: bld.ok, force, log: bld.log, pcb: report && report.pcb ? { parts: report.pcb.parts, tracks: report.pcb.tracks, vias: report.pcb.vias } : null };
  if (!bld.ok || !hasProject(project)) {
    issues.push(issue('BLD-B01', 'error', `build.js（日志 #${bld.log}）`, `官方 build.js 构建失败：${tail(bld.out + bld.err, 4)}`, '按日志里第一条 error 改上游：原理图版面（L0xx）多半是功能块模板的原理图，DRC（D0xx）多半是布局或走线；改完从对应步骤重来'));
    return stopHere();
  }
  // 构建报告里的本地 DRC：铺铜网络在铺铜之前没连通（D004）是预期的，其余错误照常报告
  for (const f of (report && report.drc && report.drc.findings) || []) {
    if (f.level !== 'error') continue;
    if (f.code === 'D004' && pourNets.has(f.net)) { notes.push(`构建时本地 DRC 的 ${f.code}（${f.net} 未连通）是铺铜之前的预期结果，铺铜后由客户端飞线确认`); continue; }
    issues.push(issue('BLD-B02', 'error', `构建报告 reports/build.json → drc（${f.ref || f.net || f.code}）`, `${f.code}：${f.msg}`, f.fix || '改 design.json 的上游（布局或走线），从对应步骤重来'));
  }
  notes.push(`构建成功（日志 #${bld.log}${force ? '，--force' : ''}）：${report && report.pcb ? `${report.pcb.parts} 个封装、${report.pcb.tracks} 段走线、${report.pcb.vias} 个过孔` : '见 reports/build.json'}`);

  // 4a. 泪滴（铺铜之前画）
  const td = teardropFills(design, geometry);
  if (td.declared) {
    const env = logged('teardrops', client.run(project, 'teardrops', { fills: td.fills, replace: true, save: true }, { tag: 'teardrops' }));
    const created = env.ok ? (env.value.created || []).length : 0;
    const errs = env.ok ? env.value.errors || [] : [failText(env)];
    summary.steps.teardrops = { declared: td.declared, drawn: created, skipped: td.problems, errors: errs, log: env.log, method: '同网络 FILL 铜皮（客户端没有泪滴 API）' };
    writeJson(path.join(reports, 'teardrops.json'), { ...summary.steps.teardrops, fills: td.fills });
    notes.push(`泪滴：声明 ${td.declared} 处，画了 ${created} 块铜皮（日志 #${env.log}）${td.problems.length ? `；${td.problems.length} 处没画（原因见提醒）` : ''}`);
    for (const p of td.problems) {
      const fix = /没有直通的主干/.test(p)
        ? '不影响通过；这里是几段走线在拐点相接，不是走线中段的 T 形接头，不需要你改。开发者备注：wish route 把它记进了 meta.layout.teardrops'
        : '不影响通过；想要这个泪滴，就让分支走线离别的网络远一点（改布局后重新布线）';
      issues.push(issue('BLD-T01', 'warning', 'meta.layout.teardrops', p, fix));
    }
    for (const e of errs) issues.push(issue('BLD-T02', 'warning', `泪滴（日志 #${env.log}）`, `客户端画泪滴失败：${e}`, '不影响通过；把日志发给开发者'));
  }

  // 4b. 铺铜
  const decl = poursOf(design);
  let pour = null;
  if (decl.length) {
    const env = logged('pour', client.run(project, 'pour', { pours: decl, inset: 20, removeIslands: true, save: true }, { tag: 'pour' }));
    if (!env.ok) {
      issues.push(issue('BLD-R02', 'error', `铺铜（日志 #${env.log}）`, `客户端铺铜失败：${failText(env)}`, '重新运行 wish check；仍失败就把日志发给用户'));
    } else {
      pour = parsePour(env.value, { nets: [...pourNets] });
      writeJson(path.join(reports, 'pour.json'), { ...pour, log: env.log, raw: env.value });
      summary.steps.pour = { ok: pour.ok, layers: pour.layers, connected: pour.connected, ratlines: pour.ratlines, log: env.log };
      notes.push(`铺铜（日志 #${env.log}）：${pour.summary}`);
      for (const [net, c] of Object.entries(pour.connected)) {
        if (c !== true) issues.push(issue('BLD-R01', 'error', `网络 ${net}`, `铺铜后 ${net} 没有全部连通（剩 ${pour.ratlines.byNet[net] || '?'} 条飞线）`, `给没连上的 ${net} 焊盘加缝合过孔或扇出过孔：回到第 7 步（布线会补 GND 扇出和缝合过孔），或在 floorplan 里给它留出铺铜通道`));
      }
      for (const l of pour.layers.filter((x) => x.regions === 0)) issues.push(issue('BLD-R03', 'error', `${l.net} 第 ${l.layer} 层`, '这一层铺不出铜', '检查 meta.layout.pours 的 outline 是否在板内'));
    }
  } else notes.push('design.json 没有声明铺铜（meta.layout.pours），不铺铜');

  // 5. DRC
  const pd = logged('pcb-drc', client.run(project, 'pcb-drc', {}, { tag: 'pcb-drc' }));
  let pcbDrc = null;
  if (!pd.ok) issues.push(issue('BLD-D02', 'error', `客户端 PCB DRC（日志 #${pd.log}）`, `运行失败：${failText(pd)}`, '重新运行 wish check；仍失败就把日志发给用户'));
  else {
    pcbDrc = parsePcbDrc(pd.value);
    writeJson(path.join(reports, 'pcb-drc.json'), { ...pcbDrc, log: pd.log });
    summary.steps.pcbDrc = { ok: pcbDrc.ok, count: pcbDrc.count, byRule: pcbDrc.byRule, ruleSet: pcbDrc.ruleSet, log: pd.log };
    notes.push(`${pcbDrc.summary}（日志 #${pd.log}）`);
    for (const v of pcbDrc.violations.slice(0, 10)) {
      const fill = v.objects.some((o) => o.type === 'fill');
      issues.push(issue('BLD-D01', 'error', `${v.at ? `(${v.at.join(', ')})` : '位置未知'}，第 ${v.layers.join('/') || '?'} 层，${v.refs.join('、') || v.net || ''}`,
        `客户端 PCB DRC：${v.rule}${v.net ? `（网络 ${v.net}）` : ''}`,
        fill ? '是泪滴铜皮离别的网络太近：报告给开发者（src/client/teardrops.js 的间距复核）' : `改布局或走线：回到第 5～7 步（L1 是板模板 boards/ 的问题，报告给开发者）`));
    }
    if (pcbDrc.count > 10) issues.push(issue('BLD-D01', 'error', 'reports/pcb-drc.json', `另有 ${pcbDrc.count - 10} 条违规`, '见 reports/pcb-drc.json'));
  }
  const sd = logged('sch-drc', client.schDrc(project));
  let schDrc = null;
  if (!sd.ok) issues.push(issue('BLD-S02', 'warning', `客户端原理图 DRC（日志 #${sd.log}）`, `运行失败：${failText(sd)}`, '不影响第 8 步通过；verify 的客户端检查会记为“跳过”'));
  else {
    schDrc = parseSchDrc(sd.value);
    writeJson(path.join(reports, 'sch-drc.json'), { ...schDrc, log: sd.log });
    summary.steps.schDrc = { ok: schDrc.ok, counts: schDrc.counts, byRule: schDrc.byRule, log: sd.log };
    notes.push(`${schDrc.summary}（日志 #${sd.log}）`);
    for (const v of schDrc.violations.filter((x) => x.level === 'fatal' || x.level === 'error')) {
      issues.push(issue('BLD-S01', 'error', `原理图 ${v.refs.join('、') || v.net || ''}`, `客户端原理图 DRC：${v.rule}`, '原理图的问题来自功能块模板（blocks/<块>/block.json 的 sch），报告给开发者'));
    }
  }

  // 6. 截图、回读
  fs.mkdirSync(img, { recursive: true });
  const shots = [];
  for (const doc of ['sch', 'pcb']) {
    const s = logged(`screenshot-${doc}`, client.screenshot(project, img, doc));
    if (s.ok) for (const f of (s.value && s.value.files) || []) {
      const want = path.join(img, doc === 'pcb' ? 'pcb.png' : `sch-${path.basename(f.file)}`);
      try { if (path.resolve(f.file) !== path.resolve(want)) fs.renameSync(f.file, want); shots.push(path.relative(work, want).split(path.sep).join('/')); } catch { shots.push(path.relative(work, f.file).split(path.sep).join('/')); }
    } else issues.push(issue('BLD-I01', 'warning', `截图 ${doc}（日志 #${s.log}）`, `截图失败：${failText(s)}`, '不影响通过'));
  }
  // 局部放大截图：泪滴、连接器和开关（朝向）、一个安装孔。失败只是提醒
  const regions = zoomRegions(design, geometry, summary.steps.teardrops ? td.fills : []);
  if (regions.length) {
    const z = logged('zoom', client.run(project, 'zoom', { regions }, { tag: 'zoom' }));
    const bad = [];
    for (const sh of (z.ok && z.value && z.value.shots) || []) {
      if (!sh.b64) { bad.push(`${sh.name}：${sh.error}`); continue; }
      const f = path.join(img, `zoom-${sh.name}.png`);
      fs.writeFileSync(f, Buffer.from(sh.b64, 'base64'));
      shots.push(path.relative(work, f).split(path.sep).join('/'));
    }
    if (!z.ok) bad.push(failText(z));
    if (bad.length) issues.push(issue('BLD-I01', 'warning', `局部截图（日志 #${z.log}）`, `局部截图失败：${bad.slice(0, 3).join('；')}`, '不影响通过'));
  }
  summary.steps.screenshots = shots;
  const rb = logged('readback', client.run(project, 'readback', { ratlines: true }, { tag: 'readback' }));
  if (rb.ok) {
    writeJson(path.join(reports, 'readback.json'), rb.value);
    const holes = holesFromReadback(rb.value);
    const hv = holesVsGeometry(holes, geometry, design);
    writeJson(path.join(reports, 'holes.json'), hv);
    summary.steps.holes = { count: holes.length, missingInCache: hv.missing.map((m) => `${m.ref}.${m.num}`), log: rb.log };
    notes.push(`构建后回读（日志 #${rb.log}）：${hv.summary}`);
    if (hv.missing.length) {
      const blocks = [...new Set(hv.missing.map((m) => m.block).filter(Boolean))];
      issues.push(issue('BLD-H01', 'warning', hv.missing.map((m) => `${m.ref}.${m.num}`).join('、'),
        '这些焊盘在工程里是通孔，几何缓存里没有钻孔数据（lint、drc-lite 会把它们当贴片焊盘）',
        `不影响通过。这是功能块库的缓存问题（${blocks.join('、') || '—'}），报告给开发者；开发者用 wish block holes --work <工作目录> --write 写回`));
    }
  } else issues.push(issue('BLD-I02', 'warning', `构建后回读（日志 #${rb.log}）`, `回读失败：${failText(rb)}`, '不影响第 8 步；第 10 步核对钻孔时改用 geometry'));

  const ok = !issues.some((i) => i.level === 'error');
  writeJson(path.join(reports, 'client.json'), { ...summary, ok, at: new Date().toISOString() });
  return { ok, issues, notes, summary };
}

/** 局部截图的区域（mil，Y 向上）：每处泪滴 ±80；连接器、开关的封装外框外扩 60；第一个安装孔 ±200。 */
export function zoomRegions(design, geometry, fills = []) {
  const out = [];
  const box = (name, x1, y1, x2, y2) => out.push({ name, x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2) });
  const seen = new Set();
  for (const f of fills) {
    const k = `${f.at[0]},${f.at[1]}`;
    if (seen.has(k)) continue;
    seen.add(k);
    box(`teardrop-${seen.size}-${String(f.net).replace(/[^\w-]+/g, '_')}`, f.at[0] - 80, f.at[1] - 80, f.at[0] + 80, f.at[1] + 80);
  }
  const place = (design.pcb && design.pcb.place) || {};
  for (const fp of (geometry && geometry.footprints) || []) {
    const pl = place[fp.ref];
    if (!pl || !fp.bbox) continue;
    const hole = /^H\d+$/.test(fp.ref);
    if (!/^(J|SW|USB|CN)\d+$/.test(fp.ref) && !(hole && !out.some((r) => r.name.startsWith('H')))) continue;
    if (hole) { box(fp.ref, pl[0] - 200, pl[1] - 200, pl[0] + 200, pl[1] + 200); continue; }
    const pts = [[fp.bbox.x1, fp.bbox.y1], [fp.bbox.x2, fp.bbox.y1], [fp.bbox.x1, fp.bbox.y2], [fp.bbox.x2, fp.bbox.y2]].map((p) => placePoint(pl, p));
    const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
    box(fp.ref, Math.min(...xs) - 60, Math.min(...ys) - 60, Math.max(...xs) + 60, Math.max(...ys) + 60);
  }
  return out;
}

/** 第 10 步。 */
export async function runExport({ work, client }) {
  const issues = [];
  const notes = [];
  if (!client || !client.ok) return { stop: CLIENT_MISSING_TEXT, issues: [], notes: [client && client.reason ? `原因：${client.reason}` : '原因：找不到客户端'] };
  const reports = path.join(work, 'reports');
  const outputs = path.join(work, 'outputs');
  const project = path.join(work, 'project');
  const design = readJsonFile(path.join(work, 'design.json')).data;
  if (!design || !hasProject(project)) return { ok: false, issues: [issue('EXP-X01', 'error', 'project/', '没有工程或 design.json', '回到第 8 步 build')], notes };
  const base = String(design.name || 'board').replace(/[\\/:*?"<>|\s]+/g, '_');
  const env = client.run(project, 'export', { base, csv: true }, { tag: 'export' });
  if (!env.ok) return { ok: false, issues: [issue('EXP-X02', 'error', `导出（日志 #${env.log}）`, `客户端导出失败：${failText(env)}`, '重新运行 wish check；仍失败就把日志发给用户')], notes };
  fs.mkdirSync(outputs, { recursive: true });
  const files = {};
  const written = [];
  const ext = { gerber: '.zip', bom: '.xlsx', pnp: '.xlsx', bomCsv: '.csv', pnpCsv: '.csv' };
  const names = { gerber: `Gerber_${base}`, bom: `BOM_${base}`, pnp: `PickAndPlace_${base}`, bomCsv: `BOM_${base}`, pnpCsv: `PickAndPlace_${base}` };
  for (const [k, e] of Object.entries(ext)) {
    const f = env.value[k];
    if (!f || !f.b64) { issues.push(issue('EXP-X03', k.endsWith('Csv') ? 'warning' : 'error', k, `客户端没有导出 ${k}：${f && f.error ? f.error : '空'}`, '重新运行 wish check；仍失败就把日志发给用户')); continue; }
    const buf = Buffer.from(f.b64, 'base64');
    const file = path.join(outputs, `${names[k]}${e}`);
    fs.writeFileSync(file, buf);
    files[k] = buf;
    written.push({ file: path.relative(work, file).split(path.sep).join('/'), bytes: buf.length });
  }
  // 核对需要的通孔焊盘和贴片器件：第 8 步回读的结果
  const holes = readJsonFile(path.join(reports, 'holes.json'));
  const rb = readJsonFile(path.join(reports, 'readback.json'));
  const g = readJsonFile(path.join(work, 'geometry.json'));
  const throughHoles = holes.ok ? holes.data.holes : [];
  if (!holes.ok) issues.push(issue('EXP-X04', 'warning', 'reports/holes.json', '没有第 8 步回读的通孔焊盘数据，钻孔核对按 0 个通孔焊盘算', '重新运行第 8 步'));
  const result = files.gerber ? checkExports(files, { design, throughHoles, smdRefs: smdRefsOf({ readback: rb.ok ? rb.data : null, geometry: g.ok ? g.data : null }) }) : { ok: false, checks: [] };
  writeJson(path.join(reports, 'export.json'), { schema: 'wishboard-export/1', at: new Date().toISOString(), log: env.log, files: written, ...result });
  notes.push(`导出（日志 #${env.log}）：${written.map((w) => `${w.file}（${w.bytes} 字节）`).join('、')}`);
  for (const c of result.checks) {
    notes.push(`${c.ok ? '✓' : '✗'} ${c.title}：${c.detail}`);
    if (!c.ok) issues.push(issue(`EXP-C-${c.id.toUpperCase()}`, 'error', `outputs/（${c.title}）`, c.detail, c.fix || '见 reports/export.json'));
  }
  return { ok: !issues.some((i) => i.level === 'error'), issues, notes, result };
}
