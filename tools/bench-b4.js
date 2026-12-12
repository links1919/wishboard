#!/usr/bin/env node
// 布线基准 B4（任务 04）：客户端自动布线（官方 eda.js route，即 pcb_Document.autoRouting）作为 wish route 的备用方案。
//   输入：用例 01 L2 走到第 7 步之前的 design.json、geometry.json（块内模板走线已有，4 个块间网络未布）。
//   流程：复制到 <目录>（只在副本上操作）→ pcb.mode 改成 routed（expand 在有待布线网络时写 placed-only，官方 build.js
//         不允许 placed-only 带走线）→ build.js --allow-drc → 回读 → eda.js route → 回读 → 客户端 PCB DRC →
//         按 meta.layout.pours 铺铜 → 客户端 PCB DRC → 截图 → wish readback 写回 pcb.tracks / pcb.vias 并跑 lint、drc-lite →
//         统计模板走线是否保留、自动布线新增了哪些铜。
//   需要嘉立创EDA专业版 ≥ 4.1.126；没有客户端时打印统一提示并退出 2。结果写在 <目录>/reports/b4.json，数字填进 docs/route-bench.md 第 9 节。
// 用法：node tools/bench-b4.js --work <L2 工作目录（第 7 步之前）> --out <B4 目录>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, clientUnavailable } from '../src/client/index.js';
import { createRunLog } from '../src/client/runlog.js';
import { parsePcbDrc, parsePour } from '../src/client/parse.js';
import { poursOf } from '../src/client/stage.js';
import { buildContext } from '../src/lint/context.js';
import { sharpCount } from './bench-route.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const r2 = (v) => Math.round(v * 2) / 2;
const segKey = (net, layer, w, a, b) => { const p = [`${r2(a[0])},${r2(a[1])}`, `${r2(b[0])},${r2(b[1])}`].sort(); return `${net}|${layer}|${r2(w)}|${p[0]}|${p[1]}`; };
const len = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** 模板走线（design.json）与回读线段对照：保留了几段；新增线段按网络汇总。纯函数，方便单独检查。 */
export function compareCopper(template, readback) {
  const tpl = [];
  for (const t of template.pcb.tracks || []) for (let i = 1; i < t.points.length; i += 1) tpl.push(segKey(t.net, t.layer, t.width, t.points[i - 1], t.points[i]));
  const got = (readback.lines || []).map((s) => ({ ...s, key: segKey(s.net, s.layer, s.width, s.from, s.to) }));
  const have = new Set(got.map((s) => s.key));
  const tplSet = new Set(tpl);
  const added = {};
  for (const s of got.filter((x) => !tplSet.has(x.key))) {
    const k = s.net || '（无网络）';
    const a = (added[k] = added[k] || { segments: 0, length: 0, layers: [], widths: [] });
    a.segments += 1; a.length += len(s.from, s.to);
    if (!a.layers.includes(s.layer)) a.layers.push(s.layer);
    if (!a.widths.includes(s.width)) a.widths.push(s.width);
  }
  for (const a of Object.values(added)) a.length = Math.round(a.length * 10) / 10;
  const kept = tpl.filter((k) => have.has(k)).length;
  return { templateSegments: tpl.length, kept, lost: tpl.length - kept, segments: got.length, added };
}

async function main(argv) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const src = get('--work'); const dir = get('--out');
  if (!src || !dir) { console.error('用法：node tools/bench-b4.js --work <L2 工作目录（第 7 步之前）> --out <B4 目录>'); return 2; }
  const stop = clientUnavailable();
  if (stop) { console.log(stop); return 2; }
  fs.mkdirSync(path.join(dir, 'reports', 'img'), { recursive: true });
  const log = createRunLog(path.join(dir, 'logs'));
  const design = JSON.parse(fs.readFileSync(path.join(src, 'design.json'), 'utf8'));
  const unrouted = ((design.meta && design.meta.wishboard && design.meta.wishboard.unrouted) || []).map((u) => u.net);
  const mode = design.pcb.mode;
  design.pcb.mode = 'routed';
  fs.writeFileSync(path.join(dir, 'design.json'), `${JSON.stringify(design, null, 2)}\n`);
  fs.copyFileSync(path.join(src, 'geometry.json'), path.join(dir, 'geometry.json'));
  log.note('setup', `输入 ${src} 的 design.json、geometry.json；待布线网络 ${unrouted.join('、')}；pcb.mode ${mode} → routed（只改副本）`);
  const save = (n, d) => fs.writeFileSync(path.join(dir, 'reports', n), `${JSON.stringify(d, null, 2)}\n`);
  const project = path.join(dir, 'project');
  const client = connect({ logDir: path.join(dir, 'logs'), runlog: log });
  if (!client.ok) { console.log(`${client.message}（${client.reason}）`); return 2; }
  const t0 = Date.now();
  const step = (name, f) => { const r = f(); console.log(`${name}：${r.ok ? '成功' : '失败'}（日志 #${r.log}）`); return r; };
  const b = step('构建', () => client.build(path.join(dir, 'design.json'), project, { report: path.join(dir, 'reports', 'build.json'), allowDrc: true, force: fs.existsSync(project) }));
  if (!b.ok) return 1;
  const before = step('布线前回读', () => client.run(project, 'readback', { ratlines: true }, { tag: 'readback-before' }));
  save('readback-before.json', before.value);
  const ar = step('客户端自动布线', () => client.autoroute(project));
  save('autoroute.json', { ok: ar.ok, value: ar.value, error: ar.error, log: ar.log });
  const after = step('布线后回读', () => client.run(project, 'readback', { ratlines: true }, { tag: 'readback-after' }));
  save('readback.json', after.value);
  const drc0 = step('客户端 PCB DRC（铺铜前）', () => client.run(project, 'pcb-drc', {}, { tag: 'pcb-drc-before-pour' }));
  const pours = poursOf(design);
  const pr = step('铺铜', () => client.run(project, 'pour', { pours, inset: 20, removeIslands: true, save: true }, { tag: 'pour' }));
  const drc = step('客户端 PCB DRC（铺铜后）', () => client.run(project, 'pcb-drc', {}, { tag: 'pcb-drc' }));
  step('截图', () => client.screenshot(project, path.join(dir, 'reports', 'img'), 'pcb'));
  const rb = log.run('wish-readback', process.execPath, ['bin/wish.js', 'readback', '--design', path.join(dir, 'design.json'), '--from', path.join(dir, 'reports', 'readback.json'),
    '--geometry', path.join(dir, 'geometry.json'), '--out', path.join(dir, 'design-autorouted.json'), '--json'], { cwd: ROOT });
  const auto = JSON.parse(fs.readFileSync(path.join(dir, 'design-autorouted.json'), 'utf8'));
  const geometry = JSON.parse(fs.readFileSync(path.join(dir, 'geometry.json'), 'utf8'));
  const result = {
    autoroute: ar.value && ar.value.result,
    copper: compareCopper(design, after.value),
    vias: { before: (before.value.vias || []).length, after: (after.value.vias || []).length },
    ratlines: { before: before.value.ratlines, after: after.value.ratlines },
    clientDrc: { beforePour: drc0.ok ? parsePcbDrc(drc0.value) : null, afterPour: drc.ok ? parsePcbDrc(drc.value) : null },
    pour: pr.ok ? parsePour(pr.value, { nets: [...new Set(pours.map((p) => p.net))] }) : null,
    readback: JSON.parse(rb.stdout || '{}'),
    corners90: sharpCount(auto.pcb.tracks, buildContext({ design: auto, geometry }).pads),
    elapsed_s: Math.round((Date.now() - t0) / 1000)
  };
  save('b4.json', result);
  console.log(`模板线段保留 ${result.copper.kept}/${result.copper.templateSegments}；过孔 ${result.vias.before} → ${result.vias.after}；` +
    `lint ${result.readback.lint ? `${result.readback.lint.pass}/${result.readback.lint.of}` : '—'}；drc-lite ${result.readback.drcLite ? result.readback.drcLite.errors : '—'} 错误；90° ${result.corners90}`);
  console.log(`结果：${path.join(dir, 'reports', 'b4.json')}`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { process.stderr.write(`错误：${e.stack || e.message}\n`); process.exit(2); });
