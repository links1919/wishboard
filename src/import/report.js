// 导入报告：import-report.json + import-report.md。
// 内容：器件/焊盘/网络数量、原理图 vs PCB 网表比对、位号对照表、背面器件/安装孔/禁布区/铺铜/泪滴、读了但没用到的记录类型。
import path from 'node:path';
import { layerName } from '../geom/layers.js';

// 读取时用到的记录类型（其余的只计数、不解释）。'partly' 表示只读了其中一部分字段。
const USED = {
  SCH_PAGE: { COMPONENT: 'yes', ATTR: 'partly', WIRE: 'yes', LINE: 'yes' },
  PCB: { COMPONENT: 'yes', ATTR: 'partly', PAD_NET: 'yes', NET: 'yes', LINE: 'yes', VIA: 'yes', POLY: 'partly', REGION: 'yes', POUR: 'yes', FILL: 'partly', ARC: 'partly', LAYER: 'partly', TEARDROP: 'yes', RULE: 'partly', RULE_TEMPLATE: 'yes', PREFERENCE: 'partly' },
  FOOTPRINT: { PAD: 'yes', POLY: 'partly', FILL: 'partly', META: 'partly' },
  SYMBOL: { PART: 'yes', PIN: 'yes', ATTR: 'partly', META: 'partly' },
  DEVICE: { META: 'partly' }
};
const NOTE = {
  'SCH_PAGE.ATTR': '只读 Designator、Value、Device、Symbol、Footprint、Unique ID、Supplier Part、Global Net Name、NET',
  'PCB.ATTR': '只读 Designator、Footprint、Device',
  'PCB.POLY': '只读 BOARD_OUTLINE（板框）和铜层上的折线；丝印等其它多边形不读',
  'PCB.FILL': '只读铜层上的填充块，参与间距和连通检查',
  'PCB.ARC': '只读铜层上的圆弧线，参与间距和连通检查',
  'PCB.LAYER': '只读启用了哪些铜层',
  'PCB.RULE': '只读默认安全间距、线宽、过孔尺寸',
  'PCB.PREFERENCE': '不读（只记录存在）',
  'FOOTPRINT.POLY': '只用层 48/3 求器件外框，不读丝印线条形状',
  'FOOTPRINT.FILL': '同上',
  'FOOTPRINT.META': '只读标题',
  'SYMBOL.ATTR': '只读 Pin Number、Pin Name',
  'SYMBOL.META': '只读标题',
  'DEVICE.META': '只读标题和默认属性'
};

/** 汇总所有文档里的记录类型，标出读了没用的。 */
export function recordTypeTable(docs) {
  const rows = new Map();
  for (const d of docs) {
    const used = USED[d.docType] || {};
    for (const [type, n] of Object.entries(d.stats.byType)) {
      const k = `${d.docType}.${type}`;
      const r = rows.get(k) || { doc: d.docType, type, live: 0, tombstones: 0, used: used[type] || 'no', docs: 0 };
      r.live += n; r.docs += 0;
      rows.set(k, r);
    }
    for (const [type, n] of Object.entries(d.stats.tombByType)) {
      const k = `${d.docType}.${type}`;
      const r = rows.get(k) || { doc: d.docType, type, live: 0, tombstones: 0, used: used[type] || 'no', docs: 0 };
      r.tombstones += n;
      rows.set(k, r);
    }
  }
  const docCount = {};
  for (const d of docs) docCount[d.docType] = (docCount[d.docType] || 0) + 1;
  return [...rows.values()].map((r) => ({ ...r, docs: docCount[r.doc], note: NOTE[`${r.doc}.${r.type}`] || null }))
    .sort((a, b) => a.doc.localeCompare(b.doc) || a.type.localeCompare(b.type));
}

export function buildReport({ project, sch, pcb, refmap, pcbNets, cmp, built, options, sourceName }) {
  const { design, geometry, info } = built;
  const padTotal = geometry.footprints.reduce((n, f) => n + f.pads.length, 0);
  const padsBottom = geometry.footprints.reduce((n, f) => n + f.pads.filter((p) => p.layer === 2).length, 0);
  const tht = geometry.footprints.reduce((n, f) => n + f.pads.filter((p) => p.hole || p.layer === 12).length, 0);
  const types = recordTypeTable(project.docs);
  const docTypes = {};
  for (const d of project.docs) docTypes[d.docType] = (docTypes[d.docType] || 0) + 1;
  const tomb = {};
  for (const d of project.docs) for (const [t, n] of Object.entries(d.stats.tombByType)) tomb[`${d.docType}.${t}`] = (tomb[`${d.docType}.${t}`] || 0) + n;
  const td = info.teardrops;
  const teardropByLayer = {};
  for (const t of td.all) teardropByLayer[t.layer] = (teardropByLayer[t.layer] || 0) + 1;
  const report = {
    tool: 'wish import',
    source: { file: sourceName || null, title: project.title || null, editorVersion: project.editorVersion || null, docTypes, tombstones: tomb },
    options: { netlist: info.source, labelAlias: options.labelAlias === 'none' ? 'none' : 'slash', powerAlias: options.powerAlias === 'none' ? 'none' : 'flag', allowNetlistDiff: !!options.allowNetlistDiff },
    counts: {
      schParts: sch.parts.length, schPowerSymbols: sch.stats.powerSymbols, schNets: sch.nets.length, pcbNets: pcbNets ? pcbNets.nets.length : null,
      designParts: design.parts.length, placedParts: info.placed, bottomParts: info.bottom.length, pads: padTotal, padsOnBottomLayer: padsBottom, throughHolePads: tht,
      designNets: new Set(design.parts.flatMap((p) => Object.values(p.pins)).filter((n) => n !== 'NC')).size,
      mountingHoles: info.mountingHoles.length, trackSegments: info.segments, trackPolylines: info.tracks, vias: design.pcb ? design.pcb.vias.length : 0,
      pours: info.pours.length, keepouts: info.keepouts.length, teardrops: td.all.length, teardropsAtTJunctions: td.declared.length
    },
    board: info.board, origin: info.origin,
    netlist: {
      source: info.source,
      schParseStats: sch.stats,
      inference: sch.inference || { labelAlias: [], powerAlias: [] },
      comparison: cmp ? { ok: cmp.ok, stats: cmp.stats, renamed: cmp.renamed, differences: cmp.differences } : null,
      comparisonSkipped: cmp ? null : (pcb ? 'PCB 里没有有效的 PAD_NET（没有网络，或记录已全部删除），无法与原理图比对' : '工程里没有 PCB 文档'),
      unmappedPcbRefs: pcbNets ? pcbNets.unmapped : []
    },
    refMap: refmap ? { rows: refmap.rows, schOnly: refmap.schOnly, pcbOnly: refmap.pcbOnly } : null,
    bottomParts: info.bottom.map((id) => ({ id, ...design.meta.wishboard.bottomParts[id] })),
    mountingHoles: info.mountingHoles, headers: info.headers || [], keepouts: info.keepouts, pours: info.pours,
    teardrops: { total: td.all.length, byLayer: teardropByLayer, kinds: { tee: td.teeRecords || 0, padOrVia: td.all.length - (td.teeRecords || 0) }, teeVerticesInDesign: td.teeVertices || 0, declaredAtTJunctions: td.declared.length, positions: td.all.map((t) => ({ net: t.net, layer: t.layer, at: t.at, kind: t.kind })) },
    netWidths: info.netWidths,
    authorRules: info.authorRules,
    recordTypes: types,
    unusedRecordTypes: types.filter((t) => t.used === 'no'),
    warnings: [...info.warnings, ...sch.warnings, ...project.parseErrors],
    errors: []
  };
  return report;
}

const cell = (v) => String(v === undefined || v === null ? '' : v).replace(/\|/g, '\\|');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');

export function formatReportMd(rp) {
  const L = [];
  const c = rp.counts;
  L.push('# 导入报告（wish import）', '');
  L.push(`- 工程：${rp.source.title || '（无标题）'}，编辑器 ${rp.source.editorVersion || '未知'}，文件 ${rp.source.file || '—'}`);
  L.push(`- 选项：设计网表取自 **${rp.options.netlist === 'pcb' ? 'PCB（PAD_NET）' : '原理图'}**；标签别名 ${rp.options.labelAlias}；电源符号别名 ${rp.options.powerAlias}；允许网表不一致 ${rp.options.allowNetlistDiff ? '是' : '否'}`);
  if (rp.board.inner) L.push(`- 铜层：${rp.board.layers} 层。${Object.entries(rp.board.inner).map(([id, x]) => `${layerName(id)}${x.net ? `整层铺 ${x.net}` : '没有整层铺铜'}${x.tracks ? '，另有走线' : ''}`).join('；')}`);
  L.push(`- 板子：${rp.board.width} × ${rp.board.height} mil（${(rp.board.width * 0.0254).toFixed(2)} × ${(rp.board.height * 0.0254).toFixed(2)} mm），圆角半径 ${rp.board.cornerRadius} mil（${(rp.board.cornerRadius * 0.0254).toFixed(2)} mm）`, '');
  L.push('## 数量', '');
  L.push(table(['项目', '数量'], [
    ['原理图器件（有位号）', c.schParts], ['电源/地符号', c.schPowerSymbols], ['原理图网络', c.schNets], ['PCB 命名网络（PAD_NET）', c.pcbNets === null ? '—' : c.pcbNets],
    ['design.json 器件（含安装孔）', c.designParts], ['已放置', c.placedParts], ['背面器件', c.bottomParts], ['焊盘（geometry）', c.pads], ['其中通孔焊盘', c.throughHolePads], ['design.json 网络', c.designNets],
    ['安装孔', c.mountingHoles], ['走线线段 → 折线', `${c.trackSegments} → ${c.trackPolylines}`], ['过孔（不含安装孔）', c.vias], ['铺铜', c.pours], ['禁布区', c.keepouts], ['泪滴（全部）', c.teardrops], ['泪滴落在 T 形接头（写入 meta.layout.teardrops）', c.teardropsAtTJunctions]
  ]), '');
  const nl = rp.netlist;
  const inf = nl.inference || { labelAlias: [], powerAlias: [] };
  L.push('## 网表推断（原理图读网表时做了哪些推断）', '');
  if (!inf.labelAlias.length && !inf.powerAlias.length) L.push('没有用到推断（标签别名 / 电源符号别名没有命中，或已用 --label-alias none / --power-alias none 关掉）。', '');
  else {
    L.push('这些是对照作者的一块实物板得出的推断，不是嘉立创EDA 文档里写明的规则；以后要在客户端里核实。用 `--label-alias none`、`--power-alias none` 可以关掉。', '');
    if (inf.labelAlias.length) L.push('标签别名（名字含 "/" 的标签和只写其中一段的标签当同一个网络）：', '', table(['共同的一段', '合并了这些名字'], inf.labelAlias.map((a) => [a.token, a.names.join('、')])), '');
    if (inf.powerAlias.length) L.push('电源符号别名（具体电压的电源符号上，名字被改成了通用的 VCC/VDD）：', '', table(['符号（COMPONENT id）', '实例上的名字', '符号本身的名字', '合并结果'], inf.powerAlias.map((a) => [a.flags.join('、'), a.instance, a.device, `${a.instance} 并入 ${a.device}`])), '');
  }
  L.push('## 网表比对（原理图 vs PCB PAD_NET，按成员集合）', '');
  if (!nl.comparison) L.push(`未比对：${nl.comparisonSkipped}`, '');
  else {
    const s = nl.comparison.stats;
    L.push(`原理图 ${s.schNets} 个网络，PCB ${s.pcbNets} 个；成员完全一致 **${s.matched}** 个（其中名字不同 ${s.renamedCount} 个）；不一致 **${s.differing}** 组。结论：${nl.comparison.ok ? '一致' : '**不一致**'}。`, '');
    if (nl.comparison.renamed.length) { L.push('名字不同、成员相同：', '', table(['原理图', 'PCB', '引脚数'], nl.comparison.renamed.map((r) => [r.sch, r.pcb, r.pins])), ''); }
    if (nl.comparison.differences.length) {
      L.push(table(['#', '类型', '原理图网络（成员）', 'PCB 网络（成员）', '原理图有、PCB 没有的引脚', 'PCB 有、原理图没有的引脚'], nl.comparison.differences.map((d, i) => [
        i + 1, d.kind, d.sch.map((n) => `${n.name}：${n.pins.join(' ')}`).join('；'), d.pcb.map((n) => `${n.name}：${n.pins.join(' ')}`).join('；'), d.onlySch.join(' '), d.onlyPcb.join(' ')
      ])), '');
    }
  }
  if (nl.unmappedPcbRefs.length) L.push(`PCB 网表里找不到原理图位号的器件：${nl.unmappedPcbRefs.join('、')}`, '');
  L.push('## 位号对照（原理图 ↔ PCB，按 Unique ID）', '');
  if (!rp.refMap) L.push('没有 PCB。', '');
  else {
    const diff = rp.refMap.rows.filter((r) => !r.same);
    L.push(`对上 ${rp.refMap.rows.length} 个器件，其中位号相同 ${rp.refMap.rows.length - diff.length} 个、不同 ${diff.length} 个。`, '');
    if (diff.length) L.push(table(['原理图', 'PCB', '依据'], diff.map((r) => [r.sch, r.pcb, r.how])), '');
    if (rp.refMap.schOnly.length) L.push(`只在原理图（PCB 里没有）：${rp.refMap.schOnly.join('、')}`, '');
    if (rp.refMap.pcbOnly.length) L.push(`只在 PCB（原理图里没有）：${rp.refMap.pcbOnly.join('、')}`, '');
  }
  L.push('## 背面器件', '');
  if (!rp.bottomParts.length) L.push('无。', '');
  else L.push(`${rp.bottomParts.length} 个：${rp.bottomParts.map((b) => `${b.id}（PCB 位号 ${b.pcbRef}，原角度 ${b.angle}°）`).join('、')}。焊盘沿 x 镜像、层 = 2，pcb.place 角度取 原角度 + 180°。`, '');
  L.push('## 安装孔', '');
  L.push(rp.mountingHoles.length ? table(['位号', '位置 (mil)', '钻孔 (mil)', '焊盘 (mil)', '锁定'], rp.mountingHoles.map((h) => [h.id, h.at.join(', '), h.drill, h.diameter, h.locked ? '是' : '否'])) : '无。', '');
  L.push('## 排针（header 类）', '');
  L.push(rp.headers.length
    ? `推断为 header 的器件（型号像排针，并且是 2.54 mm 间距的通孔器件）；lint 只对它们豁免 WL-OUT-003 的板边距离，不当作对外连接器：\n\n${table(['位号', '型号', '焊盘数'], rp.headers.map((h) => [h.id, h.name, h.pads]))}`
    : '无。', '');
  L.push('## 禁布区', '');
  L.push(rp.keepouts.length ? table(['id', '层', '原始类型', '导入为', '顶点数', '外接矩形 (mil)', '豁免器件(ref)'], rp.keepouts.map((k) => [k.id, k.layer, k.original.join(','), k.mapped.join(','), k.vertices, k.bbox.join(', '), k.ref || ''])) : '无。', '');
  L.push('## 铺铜', '');
  L.push(rp.pours.length ? table(['id', '网络', '层', '范围 (mil)', '超出板框被裁到板内'], rp.pours.map((p) => [p.id, p.net, p.layer, p.outline.join(', '), p.clampedToBoard ? '是' : '否'])) : '无。', '');
  L.push('## 泪滴', '');
  L.push(`共 ${rp.teardrops.total} 个（顶层/底层：${Object.entries(rp.teardrops.byLayer).map(([k, v]) => `层 ${k}：${v}`).join('，')}）；走线之间（T 形）${rp.teardrops.kinds.tee} 个、焊盘/过孔 ${rp.teardrops.kinds.padOrVia} 个；设计里检出 ${rp.teardrops.teeVerticesInDesign} 个 T 形接头，其中 ${rp.teardrops.declaredAtTJunctions} 个对上了泪滴记录（已写入 meta.layout.teardrops）。全部位置见 import-report.json 的 teardrops.positions 和 design.json 的 meta.wishboard.import.teardrops。`, '');
  L.push('## 读了但没用的记录类型', '');
  const unused = rp.unusedRecordTypes;
  L.push(unused.length ? table(['文档类型', '记录类型', '有效记录数', '墓碑数'], unused.map((t) => [t.doc, t.type, t.live, t.tombstones])) : '无。', '');
  const partly = rp.recordTypes.filter((t) => t.used === 'partly');
  if (partly.length) L.push('只读了部分字段的记录类型：', '', table(['文档类型', '记录类型', '有效记录数', '说明'], partly.map((t) => [t.doc, t.type, t.live, t.note || ''])), '');
  const tombs = Object.entries(rp.source.tombstones);
  if (tombs.length) L.push(`墓碑记录（已删除，最后一条为准）：${tombs.map(([k, v]) => `${k} ${v}`).join('，')}`, '');
  if (rp.warnings.length) L.push('## 警告', '', ...rp.warnings.map((w) => `- ${w}`), '');
  if (rp.errors.length) L.push('## 错误', '', ...rp.errors.map((w) => `- ${w}`), '');
  return `${L.join('\n')}\n`;
}

export const baseName = (p) => path.basename(String(p || ''));
