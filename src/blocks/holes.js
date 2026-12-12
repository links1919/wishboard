// 把第 8 步回读到的通孔焊盘钻孔写回功能块（任务 04）：wish block holes --work <dir> [--write]。
//
// 官方 build.js --geometry 对库器件不输出钻孔，所以功能块的几何缓存（block.json 的 geometry）里，
// 连接器、开关的通孔焊盘被记成了贴片焊盘（layer 1，没有 hole）。lint、drc-lite、wish route 因此不知道
// 这些焊盘两面都有铜。构建出的工程里有真实钻孔，第 8 步回读后写在 <work>/reports/holes.json 的 missing 里。
//
// 写回两处（都在功能块里，design.json 由工具重新生成）：
//   - geometry.footprints[块内位号].pads[编号]：layer 改成 12（多层），加 hole: { type, width, length }（mil）；
//   - pcb.throughHole：补上声明（整颗器件的焊盘都是通孔时写位号，否则写“位号.编号”），expand 会把它并进 meta.layout.throughHole。
// 只改这几行文字，不重排整个文件（块文件要人读、要 diff）。
import fs from 'node:fs';

const r3 = (v) => Math.round(Number(v) * 1000) / 1000;
const holeText = (h) => `{ "type": ${JSON.stringify(h.type)}, "width": ${r3(h.width)}, "length": ${r3(h.length ?? h.width)} }`;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 从 holes.json 算出要改哪些块、哪些焊盘。
 * @param {{missing: Array<{ref, num, hole, block, local}>}} report <work>/reports/holes.json
 * @param {{blocks: Map<string, {block, file}>}} library loadLibrary() 的结果
 */
export function planBlockHoles(report, library) {
  const blocks = new Map();
  const skipped = [];
  for (const m of (report && report.missing) || []) {
    const label = `${m.ref}.${m.num}`;
    if (!m.block || !m.local) { skipped.push(`${label}：不属于任何功能块（安装孔等内联封装本来就有钻孔）`); continue; }
    const entry = library.blocks.get(m.block);
    if (!entry) { skipped.push(`${label}：功能块库里没有 ${m.block}`); continue; }
    const fp = ((entry.block.geometry && entry.block.geometry.footprints) || []).find((f) => String(f.ref) === m.local);
    const pad = fp && (fp.pads || []).find((p) => String(p.num) === String(m.num));
    if (!pad) { skipped.push(`${label}：${m.block} 的几何缓存里没有 ${m.local}.${m.num}`); continue; }
    if (!blocks.has(m.block)) blocks.set(m.block, { id: m.block, file: entry.file, block: entry.block, pads: [] });
    const b = blocks.get(m.block);
    if (!b.pads.some((p) => p.local === m.local && p.num === String(m.num))) {
      b.pads.push({ local: m.local, num: String(m.num), hole: m.hole, global: label });
    }
  }
  for (const b of blocks.values()) {
    const have = new Set(((b.block.pcb && b.block.pcb.throughHole) || []).map(String));
    const add = [];
    for (const local of [...new Set(b.pads.map((p) => p.local))]) {
      if (have.has(local)) continue;
      const fp = b.block.geometry.footprints.find((f) => String(f.ref) === local);
      const th = new Set(b.pads.filter((p) => p.local === local).map((p) => p.num));
      const all = (fp.pads || []).every((p) => th.has(String(p.num)) || p.hole !== undefined || Number(p.layer) === 12);
      if (all) add.push(local);
      else for (const n of [...th]) if (!have.has(`${local}.${n}`)) add.push(`${local}.${n}`);
    }
    b.throughHole = { before: [...have], add };
  }
  return { blocks: [...blocks.values()], skipped };
}

/**
 * 改块文件的文字：焊盘那一行加 layer 12 和 hole；pcb.throughHole 那一行补上声明（没有就在 pcb 的第一行之后插入）。
 * @returns {{text: string, problems: string[]}}
 */
export function editBlockText(text, plan) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const problems = [];
  const fpStart = lines.findIndex((l) => /^\s*"footprints": \[/.test(l));
  for (const p of plan.pads) {
    const refAt = lines.findIndex((l, i) => i > fpStart && new RegExp(`^\\s*"ref": ${esc(JSON.stringify(p.local))},`).test(l));
    let done = false;
    for (let i = refAt + 1; refAt > 0 && i < lines.length && !/^\s*"ref": /.test(lines[i]); i += 1) {
      const re = new RegExp(`^(\\s*\\{ "num": ${esc(JSON.stringify(p.num))},.*)"layer": \\d+( \\}.*)$`);
      const m = re.exec(lines[i]);
      if (!m) continue;
      lines[i] = `${m[1]}"layer": 12, "hole": ${holeText(p.hole)}${m[2]}`;
      done = true;
      break;
    }
    if (!done) problems.push(`没找到 ${plan.id} 几何缓存里 ${p.local}.${p.num} 那一行`);
  }
  if (plan.throughHole.add.length) {
    const list = [...plan.throughHole.before, ...plan.throughHole.add];
    const at = lines.findIndex((l) => /^\s*"throughHole": \[.*\],?$/.test(l));
    if (at >= 0) {
      const comma = lines[at].trimEnd().endsWith(',') ? ',' : '';
      lines[at] = `${lines[at].match(/^\s*/)[0]}"throughHole": ${JSON.stringify(list).replace(/","/g, '", "')}${comma}`;
    } else {
      const pcbAt = lines.findIndex((l) => /^ {2}"pcb": \{$/.test(l));
      if (pcbAt < 0) problems.push(`没找到 ${plan.id} 的 "pcb": { 那一行`);
      else lines.splice(pcbAt + 1, 0, `    "throughHole": ${JSON.stringify(list).replace(/","/g, '", "')},`);
    }
  }
  const out = lines.join(eol);
  try { JSON.parse(out); } catch (e) { problems.push(`改完不是合法 JSON：${e.message}`); }
  return { text: out, problems };
}

/** 应用：逐个块改文件（write=false 时只返回改动，不写盘）。 */
export function applyBlockHoles(plan, { write = false } = {}) {
  const results = [];
  for (const b of plan.blocks) {
    const before = fs.readFileSync(b.file, 'utf8');
    const { text, problems } = editBlockText(before, b);
    if (write && !problems.length && text !== before) fs.writeFileSync(b.file, text, 'utf8');
    results.push({ id: b.id, file: b.file, pads: b.pads, throughHole: b.throughHole, changed: text !== before, written: write && !problems.length && text !== before, problems });
  }
  return results;
}
