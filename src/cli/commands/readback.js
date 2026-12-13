// wish readback：把客户端工程里的铜（走线、圆弧、过孔）读回成 design.json 的 pcb.tracks、pcb.vias（任务 04 第 6 节；任务 05 的增量修订也要用）。
//   --project <工程目录>  用客户端读（src/client/scripts/readback.js，经 eda.js run；命令日志写到 --logs）；
//   --from <readback.json> 用已经读回的原始结果（第 8 步的 reports/readback.json，或测试夹具），不需要客户端。
// 读回的铜整体替换 pcb.tracks 和 pcb.vias（块模板走线、块间走线、客户端自动布线都在里面）；
// 有了走线的网络从 meta.wishboard.unrouted 里去掉。给了 --geometry 时接着跑 lint-pcb 和 drc-lite。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry, loadRules, DEFAULT_RULES, displayPath } from '../../lint/load.js';
import { runLint } from '../../lint/index.js';
import { runDrcLite, connectivity } from '../../drc-lite/check.js';
import { readJsonFile } from '../../pipeline/files.js';
import { toDesignCopper } from '../../client/readback.js';
import { connect, CLIENT_MISSING_TEXT } from '../../client/index.js';
import { formatJson } from '../../util/json.js';
import { matchReadbackProvenance, writeProvenance } from '../../route/provenance.js';

/** 读回结果 → 新的 design（不改输入对象）。按线段/过孔更新逐条来源记录（第 4.2.2 节）。 */
export function applyReadback(design, rb, { source = null } = {}) {
  const copper = toDesignCopper(rb);
  const prov = matchReadbackProvenance(design, copper.tracks, copper.vias);
  const out = JSON.parse(JSON.stringify(design));
  out.pcb = out.pcb || {};
  const before = { tracks: (out.pcb.tracks || []).length, vias: (out.pcb.vias || []).length };
  out.pcb.tracks = copper.tracks;
  out.pcb.vias = copper.vias;
  const wb = (out.meta = out.meta || {}).wishboard = out.meta.wishboard || {};
  if (wb.routing && wb.routing.auto) delete wb.routing.auto;
  writeProvenance(out, prov.trackSources, prov.viaSources);
  const routed = new Set(copper.nets);
  const unrouted = Array.isArray(wb.unrouted) ? wb.unrouted : [];
  wb.unrouted = unrouted.filter((n) => !routed.has(n.net));
  const countBy = (arr) => ({
    tool: arr.filter((s) => s === 'tool').length,
    model: arr.filter((s) => s === 'model').length,
    author: arr.filter((s) => s === 'author').length
  });
  const provenanceSummary = { tracks: countBy(prov.trackSources), vias: countBy(prov.viaSources) };
  wb.readback = { source, segments: copper.segments, arcs: copper.arcs, tracks: copper.tracks.length, vias: copper.vias.length, fills: (rb.fills || []).length, pours: (rb.pours || []).length };
  return { design: out, copper, before, provenance: provenanceSummary, nowRouted: unrouted.filter((n) => routed.has(n.net)).map((n) => n.net) };
}

async function readbackCmd(argv, io) {
  const a = parseArgs(argv, { values: ['design', 'project', 'from', 'out', 'geometry', 'logs', 'save-raw'], flags: ['json'] });
  if (!a.design) throw new InputError('需要 --design <design.json>（读回的铜替换它的 pcb.tracks、pcb.vias）');
  if (!!a.project === !!a.from) throw new InputError('--project <工程目录>（用客户端读）和 --from <readback.json>（已读回的结果）二选一');
  const design = loadDesign(a.design);
  let rb;
  let source;
  if (a.from) {
    const r = readJsonFile(path.resolve(a.from));
    if (!r.ok) throw new InputError(`读不到 --from 文件：${a.from}`);
    rb = r.data;
    source = displayPath(path.resolve(a.from));
  } else {
    const logDir = path.resolve(a.logs || path.join(path.dirname(path.resolve(a.out || a.design)), 'logs'));
    const client = connect({ logDir });
    if (!client.ok) throw new InputError(`${CLIENT_MISSING_TEXT}（${client.reason}）`);
    const env = client.run(path.resolve(a.project), 'readback', { ratlines: true }, { tag: 'readback' });
    if (!env.ok) { io.stdout(`客户端回读失败（日志 #${env.log}）：${JSON.stringify(env.error)}`); return 1; }
    rb = env.value;
    source = `客户端回读 ${displayPath(path.resolve(a.project))}（日志 #${env.log}）`;
    if (a['save-raw']) fs.writeFileSync(path.resolve(a['save-raw']), `${JSON.stringify(rb, null, 2)}\n`, 'utf8');
  }
  const r = applyReadback(design, rb, { source });
  const out = a.out ? path.resolve(a.out) : null;
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, formatJson(r.design), 'utf8'); }
  const report = {
    source, segments: r.copper.segments, arcs: r.copper.arcs, tracks: r.copper.tracks.length, vias: r.copper.vias.length,
    before: r.before, provenance: r.provenance, nowRouted: r.nowRouted, stillUnrouted: r.design.meta.wishboard.unrouted.map((n) => n.net),
    ratlines: rb.ratlines ? { total: rb.ratlines.total ?? null, byNet: rb.ratlines.byNet || {} } : null,
    out: out ? displayPath(out) : null
  };
  let bad = false;
  if (a.geometry) {
    const geometry = loadGeometry(a.geometry);
    const lint = runLint({ design: r.design, geometry, rulesDoc: loadRules(DEFAULT_RULES) });
    const drc = runDrcLite(r.design, geometry);
    const conn = connectivity(r.design, geometry);
    const pr = lint.summary.passRate;
    report.lint = { pass: pr.pass, of: pr.of, ratio: pr.ratio, mustFail: lint.results.filter((x) => x.status === 'fail' && x.severity === 'must').map((x) => x.id), fail: lint.results.filter((x) => x.status === 'fail').map((x) => x.id) };
    report.drcLite = { errors: drc.errors.length, warnings: drc.warnings.length, byCode: drc.byCode };
    report.unconnected = conn.unconnected;
    bad = drc.errors.length > 0 || report.lint.mustFail.length > 0;
  }
  if (a.json) { io.stdout(JSON.stringify(report, null, 2)); return bad ? 1 : 0; }
  const L = [`读回：${source}`,
    `  ${report.segments} 段直线、${report.arcs} 段圆弧 → ${report.tracks} 条折线（原 design.json ${r.before.tracks} 条）；过孔 ${report.vias} 个（原 ${r.before.vias} 个）`];
  if (report.nowRouted.length) L.push(`  原来待布线、现在有走线的网络：${report.nowRouted.join('、')}`);
  if (report.stillUnrouted.length) L.push(`  仍待布线：${report.stillUnrouted.join('、')}`);
  if (report.ratlines) L.push(`  客户端飞线：${report.ratlines.total ?? '?'} 条${Object.keys(report.ratlines.byNet).length ? `（${Object.entries(report.ratlines.byNet).map(([n, c]) => `${n} ${c}`).join('、')}）` : ''}`);
  if (report.lint) {
    L.push(`  lint-pcb：通过率 ${report.lint.pass}/${report.lint.of}（${(report.lint.ratio * 100).toFixed(1)} %），不通过 ${report.lint.fail.join('、') || '无'}${report.lint.mustFail.length ? `（must 级 ${report.lint.mustFail.join('、')}）` : ''}`);
    L.push(`  drc-lite：${report.drcLite.errors} 个错误、${report.drcLite.warnings} 个提醒${report.drcLite.errors ? `（${Object.entries(report.drcLite.byCode).map(([k, n]) => `${k} ${n}`).join('、')}）` : ''}`);
    if (report.unconnected.length) L.push(`  未连通网络（按声明的铺铜近似）：${report.unconnected.join('、')}`);
  }
  if (out) L.push(`新的 design.json：${report.out}`);
  io.stdout(L.join('\n'));
  return bad ? 1 : 0;
}

export const command = {
  name: 'readback', order: 82,
  summary: '把客户端工程里的铜读回成 design.json 的 pcb.tracks、pcb.vias（可接着跑 lint-pcb、drc-lite）',
  usage: ['node bin/wish.js readback --design <design.json> (--project <工程目录> | --from <readback.json>) [--out <新 design.json>] [--geometry g] [--json]'],
  options: [
    '--project <dir>      用客户端读这个工程（需要嘉立创EDA专业版；命令日志写到 --logs，默认 --out 旁边的 logs/）',
    '--from <file>        用已读回的原始结果（第 8 步的 reports/readback.json），不需要客户端',
    '--out <file>         写出替换了走线和过孔的 design.json（不给就只报告）',
    '--geometry <file>    接着跑 lint-pcb 和 drc-lite',
    '--save-raw <file>    --project 时另存原始回读结果'
  ],
  examples: ['node bin/wish.js readback --design test/fixtures/client/l1/design.json --from test/fixtures/client/l1/readback.json --geometry test/fixtures/client/l1/geometry.json'],
  notes: ['圆弧按弦近似成直线段，只用于离线检查；泪滴铜皮和铺铜不读成走线（只报告数量）。'],
  exit: '0；1 drc-lite 有错误或 lint must 级不通过，或客户端回读失败；2 输入错误（含找不到客户端）',
  run: readbackCmd
};
