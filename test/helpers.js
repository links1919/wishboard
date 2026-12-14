// 测试用的小型设计构造器：用几种手工定义的封装拼出 design.json 和对应的 --geometry 输出。
// 封装坐标约定与官方 --geometry 相同：pads[].at 和 bbox 都是旋转前的封装坐标，单位 mil。
// 这个文件也会被 node --test 当作测试文件执行，末尾的自检只在直接执行时运行。
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadRules, DEFAULT_RULES } from '../src/lint/load.js';
import { runLint } from '../src/lint/index.js';
import { buildContext } from '../src/lint/context.js';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TEST_DIR, '..');
export const RULES = loadRules(DEFAULT_RULES);

const pad = (num, x, y, w, h, extra = {}) => ({ num: String(num), at: [x, y], width: w, height: h, layer: 1, ...extra });

/** 手工封装：bbox [x1, y1, x2, y2]，pads。 */
export const FOOTPRINTS = {
  // 0603 电阻、电容：两个 30 × 34 焊盘，中心距 60
  R0603: { bbox: [-60, -25, 60, 25], pads: [pad(1, -30, 0, 30, 34), pad(2, 30, 0, 30, 34)] },
  // SOIC-8：左列 1～4（自上而下），右列 5～8（自下而上）
  SOIC8: {
    bbox: [-140, -100, 140, 100],
    pads: [pad(1, -100, 75, 60, 24), pad(2, -100, 25, 60, 24), pad(3, -100, -25, 60, 24), pad(4, -100, -75, 60, 24),
      pad(5, 100, -75, 60, 24), pad(6, 100, -25, 60, 24), pad(7, 100, 25, 60, 24), pad(8, 100, 75, 60, 24)]
  },
  // 带外露焊盘的 SOIC-8（9 号焊盘 90 × 120）
  SOIC8_EP: null,
  // 侧插两针连接器：1、2 为信号脚，3、4 为固定脚；本体向 −Y 伸出焊盘包络 110 mil（插口朝 −Y）
  CONN2: {
    bbox: [-150, -150, 150, 180],
    pads: [pad(1, -40, 0, 40, 80), pad(2, 40, 0, 40, 80), pad(3, -120, 120, 60, 100), pad(4, 120, 120, 60, 100)]
  },
  // 侧拨开关：1～3 为触点，4、5 为固定脚；拨杆向 −Y 伸出焊盘包络 90 mil
  SW3: {
    bbox: [-180, -120, 180, 80],
    pads: [pad(1, -80, 0, 30, 60), pad(2, 0, 0, 30, 60), pad(3, 80, 0, 30, 60), pad(4, -150, 30, 40, 80), pad(5, 150, 30, 40, 80)]
  },
  // 3225 四脚晶振
  XTAL: { bbox: [-75, -60, 75, 60], pads: [pad(1, -45, -35, 50, 45), pad(2, 45, -35, 50, 45), pad(3, 45, 35, 50, 45), pad(4, -45, 35, 50, 45)] },
  // 功率电感
  IND: { bbox: [-120, -90, 120, 90], pads: [pad(1, -80, 0, 60, 120), pad(2, 80, 0, 60, 120)] },
  // 带天线的模组（简化成四个焊盘）
  MODULE: { bbox: [-260, -300, 260, 300], pads: [pad(1, -230, -200, 40, 30), pad(2, 230, -200, 40, 30), pad(3, -230, 0, 40, 30), pad(4, 230, 0, 40, 30)] },
  // 测试点
  TP: { bbox: [-30, -30, 30, 30], pads: [pad(1, 0, 0, 50, 50)] }
};
FOOTPRINTS.SOIC8_EP = { bbox: FOOTPRINTS.SOIC8.bbox, pads: [...FOOTPRINTS.SOIC8.pads, pad(9, 0, 0, 90, 120)] };

/** 安装孔封装：焊盘外径 od、钻孔 drill（mil）。 */
export function holeFootprint(od, drill) {
  return { bbox: [-od / 2, -od / 2, od / 2, od / 2], pads: [pad(1, 0, 0, od, od, { hole: drill })] };
}

/**
 * 构造一块测试板。
 * parts：[{ id, fp（FOOTPRINTS 的键或封装对象）, at: [x, y, 角度], pins, ic, polarity }]
 * 返回 { design, geometry }。
 */
export function makeBoard({
  width = 2000, height = 1500, layers = 2, parts = [], tracks = [], vias = [], blocks, powers = { VCC: 'up', GND: 'down' },
  meta = {}, nets, netClasses, expect, rules, geometry = true
} = {}) {
  const place = {};
  const footprints = [];
  const designParts = parts.map((p) => {
    if (p.at) place[p.id] = p.at;
    const fp = typeof p.fp === 'string' ? FOOTPRINTS[p.fp] : p.fp;
    if (fp) {
      footprints.push({
        ref: p.id,
        bbox: { x1: fp.bbox[0], y1: fp.bbox[1], x2: fp.bbox[2], y2: fp.bbox[3] },
        pads: fp.pads.map((d) => ({ ...d, net: p.pins && p.pins[d.num] !== undefined ? p.pins[d.num] : null }))
      });
    }
    return { id: p.id, ic: p.ic || `TEST_${p.id}`, lcsc: 'C0', pins: p.pins || {}, ...(p.polarity ? { polarity: p.polarity } : {}) };
  });
  const design = {
    name: 'lint-test',
    board: { width, height, layers },
    parts: designParts,
    ...(blocks ? { blocks } : {}),
    powers,
    ...(netClasses ? { netClasses } : {}),
    ...(nets ? { nets } : {}),
    ...(expect ? { expect } : {}),
    pcb: { mode: 'routed', place, tracks, vias, ...(rules ? { rules } : {}) },
    meta
  };
  return { design, geometry: geometry ? { units: 'mil', parts: [], footprints } : null };
}

/** 过孔。 */
export const via = (net, x, y, diameter = 24, drill = 12) => ({ net, at: [x, y], diameter, drill });
/** 走线。 */
export const track = (net, points, width = 10, layer = 1) => ({ net, layer, width, points });

/** 只运行一条规则，返回它的结果。 */
export function lintRule(board, id, rulesDoc = RULES) {
  const report = runLint({ design: board.design, geometry: board.geometry, rulesDoc, only: [id] });
  assert.equal(report.results.length, 1);
  return report.results[0];
}

/** 断言规则结论，失败时把证据打印出来，方便定位。 */
export function expectStatus(board, id, status) {
  const r = lintRule(board, id);
  assert.equal(r.status, status, `${id} 期望 ${status}，实际 ${r.status}\n${r.evidence.join('\n')}`);
  return r;
}

// ---------------------------------------------------------------- 自检（只在直接执行本文件时运行）
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  test('helpers：构造的设计能被 lint 读入，焊盘按旋转换算到板坐标', () => {
    const b = makeBoard({ parts: [{ id: 'R1', fp: 'R0603', at: [500, 400, 90], pins: { 1: 'VCC', 2: 'GND' } }] });
    const ctx = buildContext(b);
    const r1 = ctx.parts.get('R1');
    // 90°：(x, y) → (−y, x)，1 号焊盘 (−30, 0) → (0, −30)
    assert.deepEqual(r1.pads.find((p) => p.num === '1').at, [500, 370]);
    assert.deepEqual(r1.bbox, { x1: 475, y1: 340, x2: 525, y2: 460 });
  });
  test('helpers：geometry: false 时不生成几何数据', () => {
    const b = makeBoard({ geometry: false });
    assert.equal(b.geometry, null);
  });
}
