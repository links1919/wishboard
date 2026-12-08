#!/usr/bin/env node
// 从基线 runs/2026-12-06_opus-5.5_555/ 提取功能块的原理图模板和几何缓存，写进 blocks/<块 id>/block.json 的 sch、geometry 两个字段
// （其他字段——参数、端口、PCB 模板、BOM——在 block.json 里手写，这个脚本不动它们）。
//
//   - 原理图：按基线 design.json 的 sch.frames 取出每个框里的器件、导线和电源符号，平移到块原点（框的左下角 = (0, 0)），
//     网络名换成块内网络名。只做 C1 归属调整造成的改动（见 EDITS），其他不重画。
//   - 几何缓存：从基线 geometry-v2.json 原样复制本块器件的 parts（原理图引脚）和 footprints（焊盘、外框）。
//     基线 geometry 有 12 个焊盘的 net 字段是改名之前的旧名（见 review/lint-vs-manual.md），这里照原样保存；
//     compose 合成时按 design.json 的 pins 重写 net，焊盘位置只取决于封装，不受影响。
//
// 用法：node tools/blocks-from-baseline.js [--check]   （--check 只比较，不写文件；有差异时退出码 1）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatJson } from '../src/util/json.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = path.join(ROOT, 'runs', '2026-12-06_opus-5.5_555', 'design');
const SOURCE = 'runs/2026-12-06_opus-5.5_555/design/design.json（sch.frames）';
const GEO_SOURCE = 'runs/2026-12-06_opus-5.5_555/design/geometry-v2.json（官方 build.js --geometry 输出，原样复制；net 字段以 design.json 为准）';

/** 每个块：取哪个框、哪些器件，基线网络名 → 块内网络名。 */
export const BLOCKS = {
  'usbc-sink-5v': { frame: '1', parts: ['J1', 'R1', 'R2'], nets: { VBUS: 'VBUS', GND: 'GND', CC1: 'CC1', CC2: 'CC2' } },
  'tp4056-charger': { frame: '2', parts: ['U1', 'R3', 'C1', 'C2', 'R4', 'D1', 'R5', 'D2'], nets: { VBUS: 'VIN', VBAT: 'BAT', GND: 'GND', PROG: 'PROG', CHRG: 'CHRG', STDBY: 'STDBY', D1_A: 'D1_A', D2_A: 'D2_A' } },
  'li-ion-protect-dw01a': { frame: '3', parts: ['J2', 'U2', 'Q1', 'R6', 'C3', 'R7'], nets: { VBAT: 'BAT', GND: 'GND', BAT_N: 'BAT_N', FET_D: 'FET_D', DW_OD: 'OD', DW_OC: 'OC', DW_VM: 'VM', DW_VCC: 'VCC', NC: 'NC' } },
  'slide-switch-power': { frame: '4', parts: ['SW1', 'C4'], nets: { VBAT: 'IN', VSYS: 'OUT', GND: 'GND', NC: 'NC' } },
  'astable-555-cmos': { frame: '5', parts: ['U3', 'C5', 'R8', 'R9', 'C6', 'C7'], nets: { VSYS: 'VCC', TMR_OUT: 'OUT', TMR_CAP: 'THR', TMR_DIS: 'DIS', TMR_CV: 'CV', GND: 'GND' } },
  'led-breathing-driver': { frame: '6', parts: ['R10', 'C8', 'R11', 'Q2', 'R12', 'D3'], nets: { TMR_OUT: 'IN', BREATH: 'BREATH', Q2_B: 'B', LED_K: 'K', LED_A: 'A', VSYS: 'VCC', GND: 'GND' } }
};

/**
 * C1 从 USB 框移到充电框造成的改动（基线坐标，平移之前）。这是唯一的改动：
 *   USB 框：去掉 C1；原来接 C1 正极的 VBUS 导线端点 (170, 500) 改接一个 VBUS 电源符号；GND 导线去掉通往 C1 负极的一段。
 *   充电框：C1 放在 (420, 630)、旋转 270°（与基线 C2 同向），正极落在 VBUS 导线 (420, 650) 上（把这段导线在此处断开，
 *   保证引脚落在导线端点），负极接一段到 GND 电源符号。
 */
const EDITS = {
  'usbc-sink-5v': {
    replaceWires: { 10: [[70, 460], [70, 440], [120, 440], [145, 440]] },
    addFlags: [{ net: 'VBUS', at: [170, 500], kind: 'up' }]
  },
  'tp4056-charger': {
    addPlace: { C1: [420, 630, 270] },
    splitWires: { 19: [[[360, 650], [420, 650]], [[420, 650], [485, 650], [485, 630], [485, 600], [500, 600]]] },
    addWires: [{ net: 'GND', points: [[420, 610], [420, 600]], label: false }],
    addFlags: [{ net: 'GND', at: [420, 600], kind: 'down' }]
  }
};

const inRect = (p, r) => p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3];

export function extract(id, design, geo) {
  const cfg = BLOCKS[id];
  const ed = EDITS[id] || {};
  const fr = design.sch.frames[cfg.frame];
  const [dx, dy] = [-fr[0], -fr[1]];
  const mv = ([x, y]) => [x + dx, y + dy];
  const net = (n) => {
    if (!Object.prototype.hasOwnProperty.call(cfg.nets, n)) throw new Error(`${id}：基线网络 ${n} 没有块内名字`);
    return cfg.nets[n];
  };
  const place = {};
  for (const ref of cfg.parts) {
    const pl = (ed.addPlace && ed.addPlace[ref]) || design.sch.place[ref];
    if (!inRect(pl, fr)) throw new Error(`${id}：${ref} 不在框 ${cfg.frame} 里`);
    place[ref] = [...mv(pl), pl[2]];
  }
  const wires = [];
  design.sch.wires.forEach((w, i) => {
    if (!w.points.every((p) => inRect(p, fr))) return;
    const lists = ed.splitWires && ed.splitWires[i] ? ed.splitWires[i] : [ed.replaceWires && ed.replaceWires[i] ? ed.replaceWires[i] : w.points];
    for (const pts of lists) {
      const o = { net: net(w.net), points: pts.map(mv) };
      if (w.label !== undefined) o.label = w.label;
      wires.push(o);
    }
  });
  for (const w of ed.addWires || []) wires.push({ net: net(w.net), points: w.points.map(mv), label: w.label });
  const flags = design.sch.flags.filter((f) => inRect(f.at, fr)).map((f) => ({ net: net(f.net), at: mv(f.at), kind: f.kind }));
  for (const f of ed.addFlags || []) flags.push({ net: net(f.net), at: mv(f.at), kind: f.kind });
  const sch = { frame: [0, 0, fr[2] - fr[0], fr[3] - fr[1]], place, wires, flags, source: `${SOURCE} 框 ${cfg.frame}，平移 (${dx}, ${dy})${EDITS[id] ? '；C1 归属调整见 tools/blocks-from-baseline.js 的 EDITS' : ''}` };
  const geometry = {
    source: GEO_SOURCE,
    units: geo.units,
    parts: cfg.parts.map((r) => geo.parts.find((p) => p.ref === r)),
    footprints: cfg.parts.map((r) => geo.footprints.find((p) => p.ref === r))
  };
  return { sch, geometry };
}

function main() {
  const check = process.argv.includes('--check');
  const design = JSON.parse(fs.readFileSync(path.join(BASE, 'design.json'), 'utf8'));
  const geo = JSON.parse(fs.readFileSync(path.join(BASE, 'geometry-v2.json'), 'utf8'));
  let diff = 0;
  for (const id of Object.keys(BLOCKS)) {
    const file = path.join(ROOT, 'blocks', id, 'block.json');
    const block = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { sch, geometry } = extract(id, design, geo);
    const next = { ...block, sch, geometry };
    // 字段顺序：sch、geometry 放在 pcb 之前、bom 之前
    const order = ['id', 'title', 'version', 'category', 'description', 'params', 'derive', 'ports', 'powers', 'nets', 'parts', 'metrics', 'expect', 'sch', 'pcb', 'geometry', 'bom', 'sources', 'notes'];
    const out = {};
    for (const k of order) if (next[k] !== undefined) out[k] = next[k];
    for (const k of Object.keys(next)) if (out[k] === undefined) out[k] = next[k];
    const text = formatJson(out);
    if (fs.readFileSync(file, 'utf8') !== text) {
      diff += 1;
      if (!check) fs.writeFileSync(file, text);
      console.log(`${check ? '不同' : '已写入'}：blocks/${id}/block.json`);
    }
  }
  if (check && diff) process.exit(1);
  if (!diff) console.log('全部一致');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
