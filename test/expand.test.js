// wish expand 与 floorplan 检查：变换（已知坐标）、安装孔位置、幂等、routes 合并、L2 待布线；floorplan 检查每类错误一个用例，修改建议要具体。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { loadLibrary } from '../src/blocks/load.js';
import { compose } from '../src/compose/index.js';
import { expand, holeCenters, boardMil } from '../src/floorplan/expand.js';
import { checkFloorplan } from '../src/floorplan/check.js';
import { makeTransform } from '../src/floorplan/transform.js';
import { loadBoard } from '../src/boards/index.js';
import { formatJson } from '../src/util/json.js';
import { check as archCheck } from '../src/pipeline/impl/architecture.js';

const library = loadLibrary();
const spec = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json'), 'utf8'));
const board = loadBoard('555-breathing-typec');
const composed = compose({ spec, blocksDoc: board.blocks, library });
const clone = (o) => JSON.parse(JSON.stringify(o));
const NOW = new Date('2026-12-08T00:00:00Z');
const fpCheck = (fp, s = spec) => checkFloorplan({ floorplan: fp, composed, library, spec: s });
const one = (fp, code, s) => {
  const r = fpCheck(fp, s);
  const hit = r.issues.filter((i) => i.code === code);
  assert.ok(hit.length, `没有 ${code}：${JSON.stringify(r.issues.map((i) => i.code))}`);
  return hit[0];
};

test('变换：先绕块原点逆时针旋转，再平移；器件角度加上 rot', () => {
  const T90 = makeTransform({ x: 1000, y: 500, rot: 90 });
  assert.deepEqual(T90.pt([100, 0]), [1000, 600]);
  assert.deepEqual(T90.pt([0, 100]), [900, 500]);
  assert.equal(T90.angle(270), 0);
  assert.deepEqual(T90.rect([0, 0, 200, 100]), [900, 500, 1000, 700]);
  const T270 = makeTransform({ x: 0, y: 0, rot: 270 });
  assert.deepEqual(T270.pt([100, 50]), [50, -100]);
  assert.equal(T270.dir('-Y'), '-X');
});

test('展开：器件坐标 = 块原点 + 模板坐标（rot 0 与 rot 90 两种），过孔和走线同样变换', () => {
  const ex = expand({ composed, floorplan: board.floorplan, library, spec, now: NOW });
  assert.equal(ex.ok, true, JSON.stringify(ex.issues));
  const osc = composed.ordered.find((x) => x.id === 'osc');
  const lp = osc.inst.pcb.place.U3;
  const at = board.floorplan.blocks.osc;
  assert.deepEqual(ex.design.pcb.place.U3, [at.x + lp[0], at.y + lp[1], lp[2]]);
  const fp = clone(board.floorplan);
  fp.blocks.osc = { x: 1000, y: 300, rot: 90 };
  const ex90 = expand({ composed, floorplan: fp, library, spec, now: NOW });
  assert.deepEqual(ex90.design.pcb.place.U3, [1000 - lp[1], 300 + lp[0], (lp[2] + 90) % 360]);
  const t0 = osc.inst.pcb.tracks[0].points[0];
  const mapped = ex90.design.pcb.tracks.find((t) => t.net === osc.mapNet(osc.inst.pcb.tracks[0].net));
  assert.ok(mapped, '走线网络改成全局名');
  assert.ok(ex90.design.pcb.tracks.some((t) => t.points.some((p) => p[0] === 1000 - t0[1] && p[1] === 300 + t0[0])));
});

test('安装孔：四角各一个 M2.5 接地孔，孔心离两条板边 165 mil（5 mil 网格），禁布圆写进 meta.layout', () => {
  const ex = expand({ composed, floorplan: board.floorplan, library, spec, now: NOW });
  const { W, H } = boardMil(board.floorplan);
  assert.deepEqual(ex.holes.map((h) => h.at), holeCenters(W, H, 165));
  assert.deepEqual(ex.holes.map((h) => h.at), [[165, 165], [1960, 165], [165, 1290], [1960, 1290]]);
  assert.deepEqual(ex.holes.map((h) => h.ref), ['H1', 'H2', 'H3', 'H4']);
  for (const h of ex.holes) assert.ok(h.pad >= 236.2, '焊盘外径 ≥ 垫圈外径');
  assert.deepEqual(ex.design.meta.layout.mounting, { type: 'grounded', screw: 'M2.5', count: 4, washer: true });
  assert.ok(ex.design.meta.layout.keepouts.filter((k) => k.ref && /^H\d$/.test(k.ref)).length >= 4);
  const gndVias = ex.design.pcb.vias.filter((v) => v.net === 'GND' && Math.hypot(v.at[0] - 165, v.at[1] - 165) < 160);
  assert.ok(gndVias.length >= 6 && gndVias.length <= 8, `H1 周围 ${gndVias.length} 个 GND 过孔（WL-MECH-007：6～8 个）`);
});

test('meta.layout：connectors 取自块的 edge 声明（含朝向和待确认标记），丝印含 J2 的 +/−、SW1 的 ON/OFF、板名版本日期', () => {
  const ex = expand({ composed, floorplan: board.floorplan, routes: board.routes, intent: board.intent, library, spec, now: NOW });
  const c = Object.fromEntries(ex.design.meta.layout.connectors.map((x) => [x.ref, x]));
  assert.equal(c.J1.edge, 'left'); assert.equal(c.J1.facing, '-X');
  assert.equal(c.J1.confirmed, undefined, '任务 04 在客户端确认了朝向（块里 confirmed: true），不再带待确认标记');
  // 块里写 confirmed: false 时，connectors 带上待确认标记
  const e = library.blocks.get('usbc-sink-5v');
  const lib2 = { ...library, blocks: new Map(library.blocks) };
  lib2.blocks.set('usbc-sink-5v', { ...e, block: { ...e.block, pcb: { ...e.block.pcb, edge: { ...e.block.pcb.edge, confirmed: false } } } });
  const composed2 = compose({ spec, blocksDoc: board.blocks, library: lib2 });
  const ex2 = expand({ composed: composed2, floorplan: board.floorplan, routes: board.routes, intent: board.intent, library: lib2, spec, now: NOW });
  assert.equal(ex2.design.meta.layout.connectors.find((x) => x.ref === 'J1').confirmed, false);
  assert.equal(c.J2.edge, 'top'); assert.equal(c.J2.role, 'internal');
  assert.equal(c.SW1.edge, 'bottom');
  const silk = ex.design.meta.layout.silk.map((s) => s.text);
  for (const t of ['+', '-', 'ON/OFF', 'USB-C 5V', 'WishBoard-555 V1.0 2026-12-08']) assert.ok(silk.includes(t), t);
  assert.deepEqual(ex.design.meta.layout.sensitiveNets, ['OSC_THR', 'OSC_DIS', 'OSC_CV', 'LED_BREATH'], 'layout-intent.json 合并进来');
});

test('L2（没有 routes）与 L1 空 routes.json：块间网络记为待布线，块内全部连通；提供完整 routes 后全部连通', () => {
  const l2 = expand({ composed, floorplan: board.floorplan, library, spec, now: NOW });
  assert.deepEqual(l2.pending.map((n) => n.net).sort(), ['TMR_OUT', 'VBAT', 'VBUS', 'VSYS']);
  assert.deepEqual(l2.broken, []);
  assert.deepEqual(l2.design.meta.wishboard.unrouted.map((n) => n.net).sort(), ['TMR_OUT', 'VBAT', 'VBUS', 'VSYS']);
  assert.equal(l2.design.pcb.mode, 'placed-only');
  // L1 板模板 routes.json 自 03g 起默认为空，块间网络留给第 7 步 wish route 自动布线
  const l1Empty = expand({ composed, floorplan: board.floorplan, routes: board.routes, intent: board.intent, library, spec, now: NOW });
  assert.deepEqual(l1Empty.pending.map((n) => n.net).sort(), ['TMR_OUT', 'VBAT', 'VBUS', 'VSYS']);
  // 显式提供覆盖 4 个块间网络的 routes 后，展开即可完全连通
  const fullRoutes = {
    version: 1,
    tracks: [
      { net: 'VBUS', layer: 1, width: 20, from: 'usb.VBUS', to: 'chg.VIN' },
      { net: 'VBAT', layer: 1, width: 20, from: 'prot.BAT', to: 'sw.IN' },
      { net: 'VBAT', layer: 1, width: 20, from: 'chg.BAT', to: 'prot.BAT' },
      { net: 'VSYS', layer: 1, width: 20, from: 'sw.OUT', to: 'led.VCC' },
      { net: 'VSYS', layer: 1, width: 20, from: 'led.VCC', to: 'osc.VCC' },
      { net: 'TMR_OUT', layer: 1, width: 10, from: 'osc.OUT', to: 'led.IN' }
    ]
  };
  const l1Full = expand({ composed, floorplan: board.floorplan, routes: fullRoutes, intent: board.intent, library, spec, now: NOW });
  assert.deepEqual(l1Full.pending, []);
  assert.deepEqual(l1Full.connectivity.unconnected, []);
  assert.equal(l1Full.design.pcb.mode, 'routed');
});

test('routes.json：端点“实例.端口”换算成锚点；网络与端口不符、端点不存在都报错', () => {
  const routes = { version: 1, tracks: [{ net: 'VBUS', layer: 1, width: 20, from: 'usb.VBUS', to: 'chg.VIN' }] };
  const ex = expand({ composed, floorplan: board.floorplan, routes, library, spec, now: NOW });
  const a = ex.design.meta.wishboard.anchors;
  assert.ok(ex.design.pcb.tracks.some((t) => t.net === 'VBUS' && JSON.stringify(t.points) === JSON.stringify([a['usb.VBUS'], a['chg.VIN']])));
  const bad = { version: 1, tracks: [
    { net: 'VBAT', layer: 1, width: 20, from: 'usb.VBUS', to: 'chg.VIN' },
    { net: 'VBUS', layer: 1, width: 20, from: 'usb.VBUS', to: 'chg.NOPE' }] };
  const exb = expand({ composed, floorplan: board.floorplan, routes: bad, library, spec, now: NOW });
  assert.deepEqual([...new Set(exb.issues.map((i) => i.code))].sort(), ['EXP-R01', 'EXP-R02']);
  assert.match(exb.issues.find((i) => i.code === 'EXP-R02').fix, /把 net 改成 VBUS/);
});

test('幂等：同样的输入展开两次，design.json 逐字节相同', () => {
  const a = expand({ composed, floorplan: board.floorplan, routes: board.routes, intent: board.intent, library, spec, now: NOW });
  const b = expand({ composed, floorplan: board.floorplan, routes: board.routes, intent: board.intent, library, spec, now: NOW });
  assert.equal(formatJson(a.design), formatJson(b.design));
  assert.equal(formatJson(a.geometry), formatJson(b.geometry));
});

// ---------------------------------------------------------------- floorplan 检查：每类错误一个用例

test('floorplan 检查：L1 板模板本身没有错误', () => {
  assert.deepEqual(fpCheck(board.floorplan).issues, []);
});

test('FP-S01 格式错误', () => {
  const fp = clone(board.floorplan); delete fp.board;
  assert.match(one(fp, 'FP-S01').msg, /board/);
});

test('FP-D01 尺寸没取整到 0.5 mm；FP-D02 超出 spec 的尺寸上限', () => {
  const fp = clone(board.floorplan); fp.board.width_mm = 54.3;
  assert.match(one(fp, 'FP-D01').fix, /改成 54\.5 mm/);
  const s = clone(spec); s.mechanical.max_width_mm = 50;
  assert.match(one(board.floorplan, 'FP-D02', s).fix, /≤ 50 mm/);
});

test('FP-B01 实例缺位置；FP-B02 多写了实例', () => {
  const fp = clone(board.floorplan); delete fp.blocks.led; fp.blocks.ghost = { x: 0, y: 0, rot: 0 };
  assert.match(one(fp, 'FP-B01').fix, /"led": \{ "x"/);
  assert.match(one(fp, 'FP-B02').fix, /删掉它/);
});

test('FP-O01 出板框：建议往哪个方向移多少', () => {
  const fp = clone(board.floorplan); fp.blocks.sw.y = -100;
  assert.match(one(fp, 'FP-O01').fix, /把 sw 块向上移 100 mil/);
});

test('FP-G01 外框重叠或间隙不足：建议移开的方向和距离', () => {
  const fp = clone(board.floorplan); fp.blocks.chg.x = 560;
  const i = one(fp, 'FP-G01');
  assert.match(i.msg, /usb 与 chg 的外框重叠/);
  assert.match(i.fix, /把 chg 块向右移 70 mil/);
  fp.blocks.chg.x = 600;
  assert.match(one(fp, 'FP-G01').msg, /间隙只有 20 mil（至少 50 mil/);
});

test('FP-E01 必须贴边的块没贴边：建议移到板边', () => {
  const fp = clone(board.floorplan); fp.blocks.usb.x = 120;
  assert.match(one(fp, 'FP-E01').fix, /把 usb 块向左移 120 mil，使 J1 贴左板边/);
});

test('FP-E01 朝外的一侧没对着板边：旋转后提示改 rot', () => {
  const fp = clone(board.floorplan); fp.blocks.usb = { x: 580, y: 650, rot: 180 };
  const i = one(fp, 'FP-E01');
  assert.match(i.msg, /朝外的一侧对着右板边/);
  assert.match(i.fix, /改 rot/);
});

test('FP-M01 占用安装孔：建议移离板角', () => {
  const fp = clone(board.floorplan); fp.blocks.osc.x = 250;
  assert.match(one(fp, 'FP-M01').fix, /把 osc 块向右移 \d+ mil/);
});

test('FP-K01 进入禁布区（例如天线净空）', () => {
  const fp = clone(board.floorplan); fp.keepouts = [{ rect: [800, 0, 1000, 200], kind: 'antenna', reason: '天线净空' }];
  const i = one(fp, 'FP-K01');
  assert.match(i.msg, /led 块进入了禁布区/);
  assert.match(i.fix, /把 led 块向/);
});

test('FP-W01 坐标不在 5 mil 网格（提醒，不阻止）', () => {
  const fp = clone(board.floorplan); fp.blocks.led.x = 767;
  const i = one(fp, 'FP-W01');
  assert.equal(i.level, 'warning');
  assert.match(i.fix, /改成 \(765, 40\)/);
});

test('FP-D02 在 L1（布局来自板模板）：不能让模型“改成 ≤ 上限”，改为回第 2 步问用户能否放宽；L2 的建议不变', () => {
  const s = clone(spec); s.mechanical = { ...(s.mechanical || {}), max_width_mm: 50, max_height_mm: 30 };
  const l1 = checkFloorplan({ floorplan: board.floorplan, composed, library, spec: s, boardId: '555-breathing-typec' }).issues.filter((i) => i.code === 'FP-D02');
  assert.equal(l1.length, 1);
  assert.equal(`${l1[0].msg}。${l1[0].fix}。`, '板模板 555-breathing-typec 需要 54 × 37 mm，超过 spec 的上限 50 × 30 mm。回到第 2 步问用户能否放宽尺寸；不能放宽时，把错误原文告诉用户：这些功能块在这个尺寸内放不下。');
  const l2 = fpCheck(board.floorplan, s).issues.filter((i) => i.code === 'FP-D02');
  assert.equal(l2.length, 2);
  assert.match(l2[0].fix, /改成 ≤ 50 mm/);
});

test('L1-B04：第 3 步就查出板模板超过 spec 的尺寸上限，提示与第 6 步 FP-D02 相同；不超限时没有这条', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-l1b04-'));
  try {
    const s = clone(spec); s.mechanical = { ...(s.mechanical || {}), max_width_mm: 50, max_height_mm: 30 };
    fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(s));
    fs.writeFileSync(path.join(work, 'blocks.json'), JSON.stringify(board.blocks));
    const hit = archCheck({ work, level: 'L1' }).issues.filter((i) => i.code === 'L1-B04');
    assert.equal(hit.length, 1);
    assert.equal(hit[0].msg, '板模板 555-breathing-typec 需要 54 × 37 mm，超过 spec 的上限 50 × 30 mm');
    assert.match(hit[0].fix, /^回到第 2 步问用户能否放宽尺寸/);
    s.mechanical = { ...s.mechanical, max_width_mm: 55, max_height_mm: 40 };
    fs.writeFileSync(path.join(work, 'spec.json'), JSON.stringify(s));
    assert.deepEqual(archCheck({ work, level: 'L1' }).issues.filter((i) => i.code === 'L1-B04'), []);
    assert.deepEqual(archCheck({ work, level: 'L2' }).issues.filter((i) => i.code.startsWith('L1-')), [], 'L2 不检查板模板');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
