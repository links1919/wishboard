// 导出核对（任务 04 第 4 节）：导出后自动核对生产文件，不需要客户端。
//   - Gerber 的板框尺寸与 design.json 一致（±0.01 mm）；
//   - 钻孔数量 = 过孔数 + 通孔焊盘数（钻孔文件里同一位置同一孔径只算一次：Drill_PTH_Through.DRL 已含过孔，
//     Drill_PTH_Through_Via.DRL 只是过孔的重复，4.1.126 实测）；
//   - BOM 的行数和数量与 parts 一致（每个位号恰好出现一次，每行数量 = 该行位号个数）；
//   - 坐标文件覆盖所有贴片器件（有贴片焊盘的器件）。
import { readZip } from './zip.js';
import { copperLayers } from '../geom/layers.js';

const MIL_PER_MM = 1000 / 25.4;
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 文本解码：客户端导出的 CSV 是 UTF-16LE（带 BOM），也兼容 UTF-8。 */
export function decodeText(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/** 制表符或逗号分隔、可能带引号的 CSV → 行数组。 */
export function parseCsv(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (!lines.length) return [];
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const split = (line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === sep) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };
  const head = split(lines[0]);
  return lines.slice(1).map((l) => Object.fromEntries(split(l).map((v, i) => [head[i] || `col${i}`, v])));
}

/** Gerber 板框层 → 外接尺寸（mm）。 */
export function gerberOutline(text) {
  const fs = /%FSLA?X(\d)(\d)Y(\d)(\d)\*%/.exec(text);
  const unit = /%MOIN\*%/.test(text) ? 'in' : 'mm';
  if (!fs) return { error: 'Gerber 板框层没有 %FS 格式声明' };
  const dec = Number(fs[2]);
  const pts = [...text.matchAll(/X(-?\d+)Y(-?\d+)/g)].map((m) => [Number(m[1]) / 10 ** dec, Number(m[2]) / 10 ** dec]);
  if (!pts.length) return { error: 'Gerber 板框层没有坐标' };
  const k = unit === 'in' ? 25.4 : 1;
  const xs = pts.map((p) => p[0] * k); const ys = pts.map((p) => p[1] * k);
  return { width_mm: r3(Math.max(...xs) - Math.min(...xs)), height_mm: r3(Math.max(...ys) - Math.min(...ys)), unit };
}

/** Excellon 钻孔文件 → 孔列表 [{ x, y, d, slot }]（mm）。 */
export function parseDrill(text) {
  const tools = {};
  const holes = [];
  let tool = null;
  let inch = /^\s*INCH/m.test(text);
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^METRIC/.test(line)) inch = false;
    if (/^INCH/.test(line)) inch = true;
    let m = /^T(\d+)C([\d.]+)/.exec(line);
    if (m) { tools[`T${Number(m[1])}`] = Number(m[2]) * (inch ? 25.4 : 1); continue; }
    m = /^T(\d+)$/.exec(line);
    if (m) { tool = `T${Number(m[1])}`; continue; }
    m = /^X(-?[\d.]+)Y(-?[\d.]+)(G85X(-?[\d.]+)Y(-?[\d.]+))?/.exec(line);
    if (m && tool) {
      const k = inch ? 25.4 : 1;
      holes.push({ x: Number(m[1]) * k, y: Number(m[2]) * k, d: tools[tool] || null, slot: !!m[3], tool });
    }
  }
  return { tools, holes };
}

/** Gerber 压缩包 → 各层文件名、板框尺寸、去重后的钻孔。 */
export function inspectGerberZip(buf) {
  const files = readZip(buf);
  const names = [...files.keys()];
  const outlineName = names.find((n) => /BoardOutline|\.GKO$|\.GM1$/i.test(n));
  const outline = outlineName ? gerberOutline(files.get(outlineName).toString('utf8')) : { error: '压缩包里没有板框层（.GKO）' };
  const drillFiles = names.filter((n) => /\.(DRL|XLN|TXT)$/i.test(n) && /drill/i.test(n));
  const seen = new Map();
  const perFile = {};
  for (const n of drillFiles) {
    const d = parseDrill(files.get(n).toString('utf8'));
    perFile[n] = d.holes.length;
    for (const h of d.holes) {
      const k = `${h.x.toFixed(3)},${h.y.toFixed(3)},${(h.d || 0).toFixed(3)}`;
      if (!seen.has(k)) seen.set(k, { ...h, file: n });
    }
  }
  const holes = [...seen.values()];
  return { names, outlineName, outline, drillFiles, perFile, holes, slots: holes.filter((h) => h.slot).length };
}

const splitRefs = (s) => String(s || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);

/**
 * 核对导出的生产文件。
 * @param {{gerber: Buffer, bomCsv?: Buffer, pnpCsv?: Buffer}} files
 * @param {{design: object, throughHoles: Array<{ref, num}>, smdRefs?: string[]}} o
 *   throughHoles：通孔焊盘（构建后回读，见 readback.js 的 holesFromReadback）；smdRefs：有贴片焊盘的器件
 */
export function checkExports(files, { design, throughHoles = [], smdRefs = null }) {
  const checks = [];
  const add = (id, title, ok, detail, fix = null) => checks.push({ id, title, ok, detail, fix });
  // ---- 板框
  let gz = null;
  try { gz = inspectGerberZip(files.gerber); } catch (e) { add('outline', 'Gerber 板框尺寸', false, `打不开 Gerber 压缩包：${e.message}`, '重新运行第 10 步导出'); }
  const W = Number(design.board && design.board.width) || 0;
  const H = Number(design.board && design.board.height) || 0;
  const wmm = r3(W / MIL_PER_MM); const hmm = r3(H / MIL_PER_MM);
  if (gz) {
    const o = gz.outline;
    if (o.error) add('outline', 'Gerber 板框尺寸', false, o.error, '检查 PCB 板框（layer 11）');
    else {
      const ok = Math.abs(o.width_mm - wmm) <= 0.01 && Math.abs(o.height_mm - hmm) <= 0.01;
      add('outline', 'Gerber 板框尺寸', ok, `Gerber ${o.width_mm} × ${o.height_mm} mm；design.json ${W} × ${H} mil = ${wmm} × ${hmm} mm`, ok ? null : '板框与 design.json 的 board 不一致：重新构建（第 8 步加 --force）');
    }
    // ---- 内层
    if (copperLayers(design).length > 2) {
      const inner = gz.names.filter((n) => /inner|\.G[1-9]\d*$/i.test(n)).length;
      add('layers', '内层铜 Gerber', inner === 2, `压缩包里有 ${inner} 个内层铜文件，应为 2 个`, inner === 2 ? null : '在客户端核对 PCB 的层数和导出设置后重新导出');
    }
    // ---- 钻孔
    const vias = ((design.pcb && design.pcb.vias) || []).length;
    const tht = throughHoles.length;
    const want = vias + tht;
    const got = gz.holes.length;
    add('drill', '钻孔数量', got === want,
      `钻孔文件 ${got} 个（去重后；其中槽孔 ${gz.slots} 个；${Object.entries(gz.perFile).map(([n, k]) => `${n} ${k}`).join('，')}）；应为过孔 ${vias} + 通孔焊盘 ${tht} = ${want}`,
      got === want ? null : '钻孔数与设计不符：对照 design.json 的 pcb.vias 和工程里的通孔焊盘，查是否有过孔被合并或丢失');
  }
  // ---- BOM
  const parts = (design.parts || []).map((p) => String(p.id));
  if (files.bomCsv) {
    const rows = parseCsv(decodeText(files.bomCsv));
    const seen = new Map();
    const badQty = [];
    for (const r of rows) {
      const refs = splitRefs(r.Designator);
      const q = Number(r.Quantity);
      if (q !== refs.length) badQty.push(`第 ${r['No.'] || '?'} 行数量 ${r.Quantity}、位号 ${refs.length} 个`);
      for (const ref of refs) seen.set(ref, (seen.get(ref) || 0) + 1);
    }
    const missing = parts.filter((p) => !seen.has(p));
    const extra = [...seen.keys()].filter((r) => !parts.includes(r));
    const twice = [...seen.entries()].filter(([, n]) => n > 1).map(([r]) => r);
    const total = rows.reduce((s, r) => s + (Number(r.Quantity) || 0), 0);
    const ok = !missing.length && !extra.length && !twice.length && !badQty.length && total === parts.length;
    add('bom', 'BOM 行数与数量', ok,
      `BOM ${rows.length} 行、合计 ${total} 件；design.json parts ${parts.length} 个${missing.length ? `；BOM 缺：${missing.join('、')}` : ''}${extra.length ? `；BOM 多出：${extra.join('、')}` : ''}${twice.length ? `；重复：${twice.join('、')}` : ''}${badQty.length ? `；${badQty.join('；')}` : ''}`,
      ok ? null : 'BOM 与 parts 不一致：检查是否有器件没有封装或被排除在 BOM 外');
  } else add('bom', 'BOM 行数与数量', false, '没有 BOM（CSV）', '重新运行第 10 步导出');
  // ---- 坐标文件
  if (files.pnpCsv) {
    const rows = parseCsv(decodeText(files.pnpCsv));
    const refs = new Set(rows.map((r) => r.Designator).filter(Boolean));
    const need = smdRefs || parts;
    const missing = need.filter((r) => !refs.has(r));
    add('pnp', '坐标文件覆盖贴片器件', !missing.length,
      `坐标文件 ${rows.length} 行；贴片器件 ${need.length} 个${missing.length ? `，缺：${missing.join('、')}` : '，全部覆盖'}`,
      missing.length ? '坐标文件缺器件：检查这些器件的封装是否被识别为贴片' : null);
  } else add('pnp', '坐标文件覆盖贴片器件', false, '没有坐标文件（CSV）', '重新运行第 10 步导出');
  const ok = checks.every((c) => c.ok);
  return { ok, checks, gerber: gz ? { files: gz.names, outline: gz.outline, drills: gz.holes.length, slots: gz.slots } : null };
}

/** 有贴片焊盘的器件：回读的焊盘里有没有钻孔的（layer 1 或 2）。没有回读时用 geometry。 */
export function smdRefsOf({ readback = null, geometry = null } = {}) {
  if (readback) {
    return (readback.components || []).filter((c) => (c.pads || []).some((p) => !(Array.isArray(p.hole) && Number(p.hole[1]) > 0) && (p.layer === 1 || p.layer === 2))).map((c) => c.ref).sort();
  }
  return ((geometry && geometry.footprints) || []).filter((f) => (f.pads || []).some((p) => Number(p.layer || 1) !== 12 && !p.hole)).map((f) => f.ref).sort();
}
