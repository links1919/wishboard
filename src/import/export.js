import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { importProject, pcbNetlist } from './index.js';
import { readZipEntries } from './zip.js';
import { writeZip } from '../client/zip.js';
import { rewritePcb, streamParts } from './rewrite-pcb.js';
import { populateBlank } from './blank-pcb.js';
import { measureRouting } from '../metrics/routing.js';
import { compareRouting } from '../metrics/compare.js';

function check(ok, message) { if (!ok) throw new Error(message); }
const near = (a, b) => Math.abs(a - b) <= 0.010000001;
const samePoint = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 0.010000001;
const connected = net => net && net !== 'NC';

// 多板工程只改 board 那一块，其余文档原样保留。
function read(bytes,board,blankDesign,dir) {
  let r;
  try { r = importProject(bytes, { board, netlist: 'pcb', allowNetlistDiff: true }); }
  catch (e) {
    if (e.code === 'IMP-E05' && board === undefined) throw new Error('不知道要写回哪块板，暂不支持多板工程；请用 --board 指定板名');
    throw e;
  }
  check(!r.project.parseErrors.length, r.project.parseErrors[0]);
  if (blankDesign && !r.pcb?.comps.length && r.project.docs.filter(d=>d.docType==='PCB').length<=1)
    return read(populateBlank(bytes,r,blankDesign,dir),board);
  check(r.pcb && r.project.docs.filter(d => d.docType === 'PCB').length === 1, '需要恰好一个 PCB 文档');
  const stream = readZipEntries(bytes).find(e => e.name === r.project.epruName);
  return { bytes, r, stream: streamParts(stream.data(), r) };
}

// 不按网络名猜测；两侧完整的引脚集合必须一一对应。
function matchNets(r, design) {
  const members = new Map();
  for (const part of design.parts) for (const [pin, net] of Object.entries(part.pins)) {
    if (!connected(net)) continue;
    if (!members.has(net)) members.set(net, []);
    members.get(net).push(`${part.id}.${pin}`);
  }
  const key = pins => JSON.stringify(pins.sort());
  const { nets } = pcbNetlist(r.pcb, r.refmap);
  const names = new Map(nets.map(n => [key(n.pins), n.name]));
  check(names.size === nets.length, 'PCB 网络引脚集合重复');
  const result = new Map();
  for (const [net, pins] of members) {
    const k = key(pins);
    check(names.has(k), `网络 ${net} 的引脚集合与 PCB 不一致：${pins.join(' ')}`);
    result.set(net, names.get(k));
    names.delete(k);
  }
  check(!names.size, `PCB 有未匹配的网络：${[...names.values()].join(' ')}`);
  return result;
}

function checkParts(r, d, verify) {
  const { rows, schOnly, pcbOnly, schToPcb } = r.refmap;
  check(!schOnly.length && !pcbOnly.length && rows.every(row => row.how === 'Unique ID') &&
    new Set(rows.map(row => row.uid)).size === rows.length, '器件无法按 Unique ID 一一对应');
  const holes = new Set(r.info.mountingHoles);
  const refs = new Set(d.parts.map(p => p.id));
  check(refs.size === d.parts.length && rows.every(row => refs.has(row.sch)), '设计器件重复或缺少底稿器件');
  for (const { id, pins } of d.parts) {
    const p = d.pcb.place[id];
    check(p && [p[0], p[1], p[2] ?? 0].every(Number.isFinite), `器件 ${id} 缺少有效摆放`);
    const bottom = !!d.meta?.wishboard?.bottomParts?.[id];
    if (!schToPcb.has(id)) {
      // 安装孔在答卷中可能重新编号，只允许无网络、原位、逐一匹配。
      const h = [...holes].find(h => samePoint(h.at, p));
      check(h && !bottom && !(p[2] % 360) && !Object.values(pins).some(connected), `未匹配的器件或安装孔：${id}`);
      holes.delete(h);
    } else if (verify) {
      const q = r.design.pcb.place[id];
      const delta = Math.abs(((p[2] ?? 0) - q[2]) % 360);
      check(samePoint(p, q) && Math.min(delta, 360 - delta) <= 0.01 && bottom === (schToPcb.get(id).side === 'bottom'), `器件 ${id} 读回位置、角度或面不符`);
    }
  }
  check(!holes.size, '设计缺少底稿安装孔');
}

// 与 import 的 0.001 mil 精度一致；折线分组、方向、记录顺序不影响比较，重复段保留。
function copper(pcb) {
  const groups = new Map();
  const mill = v => Math.round(v * 1000);
  for (const { net, layer, width, points } of pcb.tracks ?? []) {
    const key = JSON.stringify([net, layer, mill(width)]);
    if (!groups.has(key)) groups.set(key, { length: 0, ends: [] });
    const group = groups.get(key);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      group.length += Math.hypot(a[0] - b[0], a[1] - b[1]);
      group.ends.push(JSON.stringify([a.map(mill), b.map(mill)].sort()));
    }
  }
  for (const g of groups.values()) g.ends.sort();
  const vias = (pcb.vias ?? []).map(v => JSON.stringify([v.net, ...v.at.map(mill), mill(v.diameter), mill(v.drill)])).sort();
  return { groups, vias };
}

function verifyCopper(d, actual) {
  const a = copper(d.pcb), b = copper(actual.pcb);
  if (actual.board.inner) check(isDeepStrictEqual(d.pcb.fills ?? [], actual.pcb.fills ?? []), '底稿固定铜（填充块或圆弧线）读回不符');
  check(isDeepStrictEqual(a.vias, b.vias), '读回过孔不符');
  check(a.groups.size === b.groups.size, '走线分组数量不符');
  for (const [key, group] of a.groups) {
    const found = b.groups.get(key);
    check(found && near(group.length, found.length) && isDeepStrictEqual(group.ends, found.ends), `走线长度或端点不符：${key}`);
  }
  return a.groups.size;
}

function restoreNames({ design: d, geometry }, nets) {
  const reverse = new Map([...nets].map(([a, b]) => [b, a]));
  const rename = n => reverse.get(n) ?? n;
  for (const p of d.parts) for (const pin of Object.keys(p.pins)) p.pins[pin] = rename(p.pins[pin]);
  for (const item of [...d.pcb.tracks, ...d.pcb.vias, ...Object.values(d.board.inner ?? {}), ...(d.pcb.fills ?? []), ...(d.meta.layout.pours ?? []), ...geometry.footprints.flatMap(f => f.pads)]) {
    if (item.net) item.net = rename(item.net);
  }
  d.powers = Object.fromEntries(Object.entries(d.powers ?? {}).map(([n, v]) => [rename(n), v]));
}

export function buildEpro2(input, design, geometry, title, {preserveSilk,blankDir,board = design?.meta?.wishboard?.import?.source?.board} = {}) {
  const { bytes:base, r, stream } = read(input,board,blankDir && design,blankDir);
  const origin = design.meta?.wishboard?.import?.origin ?? r.info.origin;
  check(samePoint(origin, r.info.origin) && ['width', 'height', 'layers'].every(k => near(design.board[k], r.design.board[k])), '板框尺寸、层数或原点与底稿不符');
  checkParts(r, design, false);
  check(r.pcb.regions.every(k => k.regionType === 'PROHIBIT') && r.pcb.regions.length === r.info.keepouts.length,
    '底稿包含无法无损识别的区域，拒绝替换');
  const nets = matchNets(r, design);
  if (r.design.board.inner && !blankDir) {
    const pours = (d, map) => (d.meta?.layout?.pours ?? []).flatMap(p => (p.layers ?? [p.layer]).map(layer =>
      JSON.stringify([map?.get(p.net) ?? p.net, layer, p.outline, p.polygon]))).sort();
    check(isDeepStrictEqual(pours(design, nets), pours(r.design)), '铺铜与底稿不符，不能改写铺铜边界或网络');
  }
  const { text, report } = rewritePcb(stream, r, design, nets, origin, preserveSilk);
  let titled = false;
  const entries = readZipEntries(base, { directories: true }).map(e => {
    let data = e.name === r.project.epruName ? Buffer.from(text) : e.data();
    if (title !== undefined && /(^|\/)project2\.json$/i.test(e.name)) {
      data = Buffer.from(JSON.stringify({ ...JSON.parse(data), title }));
      titled = true;
    }
    return [e.rawName, data, e.utf8];
  });
  check(title === undefined || titled, '底稿没有 project2.json，无法改名');
  function verify(bytes) {
    const { r: actual, stream: back } = read(bytes,board);
    check(stream.before === back.before && stream.after === back.after, '非 PCB 文档字节不符');
    checkParts(actual, design, true);
    check(isDeepStrictEqual(actual.info.mountingHoles, r.info.mountingHoles), '安装孔读回不符');
    check(isDeepStrictEqual(actual.pcb.outlineRec, r.pcb.outlineRec) && isDeepStrictEqual(actual.pcb.pours, r.pcb.pours), '板框或铺铜边界读回不符');
    check(actual.info.keepouts.length === (report.added.REGION ?? 0), '禁布区读回数量不符');
    check(isDeepStrictEqual(matchNets(actual, design), nets), '读回网络映射不符');
    restoreNames(actual, nets);
    const groups = verifyCopper(design, actual.design);
    const a = measureRouting(design, geometry, { includeCongestion: false });
    const b = measureRouting(actual.design, actual.geometry, { includeCongestion: false });
    const cmp = compareRouting(a, b);
    if (a.drc.errors !== b.drc.errors || cmp.verdict !== 'same') {
      const diff = cmp.tiers.flatMap(t => t.items.filter(i => i.status !== 'same'));
      throw new Error(`drc-lite ${a.drc.errors} → ${b.drc.errors}，route compare ${cmp.verdict_cn}：${JSON.stringify(diff)}`);
    }
    return { ...report, components: actual.refmap.rows.length, holes: actual.info.mountingHoles.length,
      nets: nets.size, renamed: [...nets].filter(([a, b]) => a !== b).length, groups,
      otherDocs: (actual.project.allDocs ?? actual.project.docs).length - 1, drcLite: b.drc.errors, compare: cmp.verdict_cn, connectivity: b.connectivity.ratio };
  }
  return { bytes: writeZip(entries), verify };
}

export function exportEpro2({ base, design, geometry, out, title, preserveSilk, initializeBlank, board }) {
  const invalid = `${out}.invalid`;
  const target = path.resolve(out);
  check(!target.slice(path.parse(target).root.length).includes(':'), '不允许输出到备用数据流');
  for (const file of [out, invalid]) check(!fs.lstatSync(file, { throwIfNoEntry: false }), `拒绝覆盖：${file}`);
  const built = buildEpro2(Buffer.isBuffer(base) ? base : fs.readFileSync(base), design, geometry, title,
    {preserveSilk,board,blankDir:initializeBlank && path.dirname(out)});
  // 排他创建是最终保障，不能只比较路径字符串；包括相对路径、链接和并发创建。
  const fd = fs.openSync(out, 'wx');
  try {
    try { fs.writeFileSync(fd, built.bytes); } finally { fs.closeSync(fd); }
    return { ok: true, out, ...built.verify(fs.readFileSync(out)) };
  } catch (error) {
    // rename 在部分平台会覆盖目标。先排他建立硬链接，成功后才去掉原名。
    fs.linkSync(out, invalid);
    fs.unlinkSync(out);
    return { ok: false, out: invalid, error: error.message };
  }
}
