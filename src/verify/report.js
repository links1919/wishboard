// wish verify 的报告：reports/verify.json（完整数据）和 reports/verify.md（中文，给人看）。
import path from 'node:path';
import { writeOut } from '../cli/common.js';
import { GATE_CN, VERDICT_CN } from './index.js';
import { metricText } from './derive.js';

const MAX_LIST = 20;
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
/** 本地时间，带时区：2026-12-08 12:03:24（UTC+08:00）。 */
export function localTime(iso) {
  const d = new Date(iso);
  const pad = (n) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `（UTC${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}）`;
}
const mark = (v) => ({ pass: '✓ 通过', fail: '✗ 不通过', skip: '— 跳过' }[v] || v);

function itemLines(items, n = MAX_LIST) {
  const out = items.slice(0, n).map((it) => `- ${it.level === 'error' ? '✗' : it.level === 'info' ? '·' : '!'} ${it.text}${it.fix ? `\n  - 修改：${it.fix}` : ''}`);
  if (items.length > n) out.push(`- ……另有 ${items.length - n} 条，见 verify.json`);
  return out;
}

export function toMarkdown(r) {
  const L = [];
  const skill = r.official_skill ? `easyeda-eprj3 ${r.official_skill.version || '（版本未知）'}（${r.official_skill.from}）` : '未使用（见“官方检查”）';
  L.push('# WishBoard 校验报告', '');
  L.push(`- 总结论：**${VERDICT_CN[r.verdict]}**`);
  L.push(`- 时间：${localTime(r.time)}`);
  L.push(`- 工具：WishBoard ${r.tool.version}（wish verify）`);
  L.push(`- 官方 Skill：${skill}`);
  L.push('- 输入：');
  const IN = { work: '工作目录', spec: '规格 spec.json', design: '设计 design.json', geometry: '几何 geometry', project: '工程（在临时副本上检查）' };
  for (const [k, cn] of Object.entries(IN)) L.push(`  - ${cn}：${r.inputs[k] ? `\`${r.inputs[k]}\`` : '无'}`);
  L.push('', '## 关卡', '', '| 关卡 | 结论 | 摘要 |', '|---|---|---|');
  for (const g of r.gates) L.push(`| ${GATE_CN[g.id]} | ${mark(g.verdict)} | ${esc(g.summary)} |`);
  if (r.top.length) {
    L.push('', `## 最需要先修的 ${r.top.length} 项`, '');
    r.top.forEach((t, i) => L.push(`${i + 1}. 【${GATE_CN[t.gate]}】${t.text}${t.fix ? `\n   修改：${t.fix}` : ''}`));
  }
  const byId = Object.fromEntries(r.gates.map((g) => [g.id, g]));

  L.push('', '## 1. 流水线', '', `结论：${mark(byId.pipeline.verdict)}。${byId.pipeline.summary}`);
  L.push(...itemLines(byId.pipeline.items));

  const s = byId.spec;
  L.push('', '## 2. 规格达标（从 design.json 的实际器件值反算）', '', `结论：${mark(s.verdict)}。${s.summary}`);
  for (const m of s.metrics || []) L.push(`- ${{ pass: '✓', fail: '✗', unchecked: '?' }[m.status]} ${metricText(m)}`);
  for (const n of s.notes || []) L.push(`- 说明：${n}`);

  const l = byId.layout;
  L.push('', '## 3. 布局质量（wish lint-pcb）', '', `结论：${mark(l.verdict)}。${l.summary}`);
  if (l.counts) L.push(`- 规则结论：通过 ${l.counts.pass}，不通过 ${l.counts.fail}，无法判断 ${l.counts.unknown}，不适用 ${l.counts.na}，人工检查 ${l.counts.manual}`);
  L.push(...itemLines(l.items));
  for (const n of l.notes || []) L.push(`- 说明：${n}`);

  const o = byId.official;
  L.push('', '## 4. 官方检查', '', `结论：${mark(o.verdict)}。${o.summary}`);
  if (o.tried) L.push(...o.tried.map((t) => `- 找过：${t}`));
  if (o.checks && o.checks.length) {
    L.push('', '工程和 design.json 先复制到临时目录，下面的命令都在副本上运行，原工程没有被改动。', '');
    L.push('| 检查 | 命令 | 退出码 | 结论 | 摘要 |', '|---|---|---|---|---|');
    for (const c of o.checks) L.push(`| ${c.title} | \`${esc(c.command)}\` | ${c.exit ?? '—'} | ${c.status === 'pass' ? '通过' : c.status === 'fail' ? '不通过' : '运行失败'} | ${esc(c.summary)} |`);
    L.push('');
    L.push(...itemLines(o.items));
  }
  const c = byId.client;
  if (c) {
    L.push('', '## 客户端检查（第 8 步的结果）', '', `结论：${mark(c.verdict)}。${c.summary}`);
    const CN = { pcbDrc: 'PCB DRC（reports/pcb-drc.json）', schDrc: '原理图 DRC（reports/sch-drc.json）', pour: '铺铜（reports/pour.json）' };
    for (const [k, p] of Object.entries(c.parts || {})) L.push(`- ${CN[k]}：${mark(p.verdict)}${p.log != null ? `，日志 #${p.log}` : ''}`);
    L.push(...itemLines(c.items));
  }
  if (o.knownFalse && o.knownFalse.length) {
    L.push('', '## 5. 已识别的误报', '');
    L.push('下面这些是官方脚本的已知误报，已降为警告，不算不通过。WishBoard 只识别这一种：记录体为空的删除记录；其他任何报错照常算错误。', '');
    for (const k of o.knownFalse) {
      L.push(`- ${k.check}：${k.msg}`);
      L.push(`  - 官方原文：${k.original}`);
    }
  }
  L.push('');
  return L.join('\n');
}

/** 写出两个报告文件，返回它们的路径。 */
export function writeReports(r, dir) {
  const json = path.join(dir, 'verify.json');
  const md = path.join(dir, 'verify.md');
  writeOut(json, `${JSON.stringify(r, null, 2)}\n`);
  writeOut(md, toMarkdown(r));
  return { json, md };
}

/** 命令行里打印的简短结果。 */
export function toText(r, files) {
  const L = [`WishBoard 校验：${VERDICT_CN[r.verdict]}`];
  for (const g of r.gates) L.push(`  ${mark(g.verdict).padEnd(6, '　')}  ${GATE_CN[g.id]}：${g.summary}`);
  const kf = (r.gates.find((g) => g.id === 'official') || {}).knownFalse || [];
  if (kf.length) {
    L.push(`已识别的误报 ${kf.length} 条（降为警告，不算不通过）：`);
    for (const k of kf) L.push(`  - ${k.check}：${k.msg}`);
  }
  if (r.top.length) {
    L.push(`最需要先修的 ${r.top.length} 项：`);
    r.top.forEach((t, i) => L.push(`  ${i + 1}. 【${GATE_CN[t.gate]}】${t.text}${t.fix ? `\n     修改：${t.fix}` : ''}`));
  }
  if (files) L.push(`报告：${files.md}、${files.json}`);
  return L.join('\n');
}
