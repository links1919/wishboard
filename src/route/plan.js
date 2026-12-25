// 布线规划文件（route-plan.json）解析、校验、冲突检查、连接顺序拓扑验证与执行结果评估（任务 04d2 第 2 节）。
import * as G from '../geom/index.js';
import { copperLayers, layerName, routingLayers } from '../geom/layers.js';
import { InputError } from '../lint/load.js';
import { buildContext } from '../lint/context.js';
import { buildObstacles, shapeBBox, querySegment } from '../drc-lite/geometry.js';
import { connectivity } from '../drc-lite/check.js';
import { validateWith } from '../schema/index.js';
import { parseRegion, parsePadRef } from './ref.js';
import { declaredWidth } from '../metrics/widths.js';
import { pointShapeDist } from './grid.js';

const TOL = 0.5;
const r1 = (v) => G.round(v, 1);
const oneLayer = (L) => typeof L === 'number'; // 规划里的层是层号或 'any'

/**
 * 解析单个区域或区域数组（区分 4 数字矩形 [x1,y1,x2,y2] 与区域列表）。
 * @returns {{ rects: Array<{x1:number,y1:number,x2:number,y2:number}>, labels: string[], items: object[] }}
 */
export function parseRegionList(spec, board) {
  const isRect4 = Array.isArray(spec) && spec.length === 4 && spec.every((v) => typeof v === 'number');
  const rawList = Array.isArray(spec) && !isRect4 ? spec : [spec];
  if (!rawList.length) throw new InputError('区域列表不能为空');
  const items = rawList.map((r) => parseRegion(r, board));
  return {
    items,
    rects: items.map((x) => x.rect),
    labels: items.map((x) => x.label)
  };
}

/**
 * Liang-Barsky：求线段 a→b 落在矩形 rect 内部的参数区间 [t0, t1]，无交集返回 null。
 */
export function segmentRectClipParam(a, b, rect) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const checks = [
    [-dx, a[0] - rect.x1],
    [dx, rect.x2 - a[0]],
    [-dy, a[1] - rect.y1],
    [dy, rect.y2 - a[1]]
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < -1e-9) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1 + 1e-12) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0 - 1e-12) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  if (t0 > t1 + 1e-12) return null;
  return [Math.max(0, t0), Math.min(1, t1)];
}

/** 线段 a→b 剪掉落在矩形 rect 内部的部分，返回留在矩形外的 0/1/2 段子线段。 */
export function clipSegmentOutsideRect(a, b, rect) {
  const hit = segmentRectClipParam(a, b, rect);
  if (!hit) return [[a, b]];
  const [t0, t1] = hit;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const out = [];
  if (t0 > 1e-7) {
    const p1 = [a[0] + dx * t0, a[1] + dy * t0];
    if (G.dist(a, p1) > 1e-5) out.push([a, p1]);
  }
  if (t1 < 1 - 1e-7) {
    const p0 = [a[0] + dx * t1, a[1] + dy * t1];
    if (G.dist(p0, b) > 1e-5) out.push([p0, b]);
  }
  return out;
}

/** 计算线段落在给定矩形集合（并集）内的长度（mil）。 */
export function segmentLengthInRects(a, b, rects) {
  if (!rects || !rects.length) return 0;
  const len = G.dist(a, b);
  if (len < 1e-9) return 0;
  const intervals = [];
  for (const rect of rects) {
    const hit = segmentRectClipParam(a, b, rect);
    if (hit && hit[1] > hit[0] + 1e-9) intervals.push(hit);
  }
  if (!intervals.length) return 0;
  intervals.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let covered = 0;
  let curA = intervals[0][0];
  let curB = intervals[0][1];
  for (let i = 1; i < intervals.length; i += 1) {
    if (intervals[i][0] <= curB) curB = Math.max(curB, intervals[i][1]);
    else { covered += curB - curA; curA = intervals[i][0]; curB = intervals[i][1]; }
  }
  covered += curB - curA;
  return len * covered;
}

/** 判断一点是否在矩形集合内。 */
export function pointInRects(pt, rects, tol = 1e-6) {
  if (!rects || !rects.length) return false;
  return rects.some((r) => G.pointInRect(pt, r, tol));
}

/** 检查点 pt 在层 layer 上是否被板子禁布区（禁走线）或敏感器件下方异网区挡住。 */
function pointBlockedBySafety(pt, net, layer, obsData, ctx) {
  for (const o of obsData.obstacles) {
    if (!o.layers.includes(layer)) continue;
    if (o.kind === 'keepout') {
      const bansTrack = !o.prohibit || !o.prohibit.length || o.prohibit.includes('TRACK') || o.prohibit.includes('ALL');
      if (bansTrack && pointShapeDist(pt, o.shape) <= 1e-6) {
        return o.label || '禁布区';
      }
    }
  }
  // 晶振/电感下方异网区（WL-SIG-006）
  const sensParts = ctx.partList.filter((p) => p.kind === 'crystal' || p.kind === 'inductor');
  for (const part of sensParts) {
    if (!part.bbox) continue;
    const ownNets = new Set(part.pads.map((p) => p.net).filter(Boolean));
    if (ownNets.has(net)) continue;
    if (G.pointInRect(pt, part.bbox, 1e-6)) {
      return `${part.kind === 'crystal' ? '晶振' : '电感'} ${part.id} 下方敏感区（WL-SIG-006）`;
    }
  }
  return null;
}

/** 检测同一网络上的多条链是否拓扑矛盾（在所有链边的并集图中，拿掉任意链的中间焊盘若仍使前后焊盘连通，则矛盾）。 */
function findChainContradictions(chains) {
  const errs = [];
  const byNet = new Map();
  for (const ch of chains) {
    if (!byNet.has(ch.net)) byNet.set(ch.net, []);
    byNet.get(ch.net).push(ch);
  }
  for (const [net, list] of byNet.entries()) {
    // 建并集无向图：padId -> Set<padId>
    const adj = new Map();
    const edgeMeta = new Map(); // "u|v" -> [{ chainId, seg }]
    const addEdge = (u, v, chainId, seg) => {
      if (!adj.has(u)) adj.set(u, new Set());
      if (!adj.has(v)) adj.set(v, new Set());
      adj.get(u).add(v);
      adj.get(v).add(u);
      const k = u < v ? `${u}|${v}` : `${v}|${u}`;
      if (!edgeMeta.has(k)) edgeMeta.set(k, []);
      edgeMeta.get(k).push({ chainId, seg });
    };
    for (const ch of list) {
      for (const seg of ch.segments) {
        addEdge(seg.fromId, seg.toId, ch.id, seg);
      }
    }
    // 1. 检查拓扑矛盾：每条链的每个中间焊盘删掉后，其前后两焊盘在并集图中必须断开
    const seenContra = new Set();
    for (const ch of list) {
      for (let i = 1; i < ch.padIds.length - 1; i += 1) {
        const prev = ch.padIds[i - 1];
        const mid = ch.padIds[i];
        const next = ch.padIds[i + 1];
        // BFS from prev to next avoiding mid
        const visited = new Set([prev, mid]);
        const q = [prev];
        let reaches = false;
        while (q.length) {
          const cur = q.shift();
          for (const nb of (adj.get(cur) || [])) {
            if (nb === next) { reaches = true; break; }
            if (!visited.has(nb)) { visited.add(nb); q.push(nb); }
          }
          if (reaches) break;
        }
        if (reaches) {
          const ck = `${net}:${prev}:${mid}:${next}`;
          if (!seenContra.has(ck)) {
            seenContra.add(ck);
            errs.push({
              path: ch.id,
              code: 'CHAIN_CONTRADICTION',
              message: `网络 ${net} 的连接顺序互相矛盾：${ch.id} 要求拿掉中间焊盘 ${mid} 后 ${prev} 与 ${next} 断开，但多条链合并后存在旁路使它们仍连通`
            });
          }
        }
      }
    }
    // 2. 检查同边重复段是否存在互相冲突的硬约束（不同 strict 层或不同显式线宽）
    for (const [k, items] of edgeMeta.entries()) {
      if (items.length < 2) continue;
      const strictLayers = new Set(items.filter((x) => x.seg.strict && oneLayer(x.seg.layer)).map((x) => x.seg.layer));
      if (strictLayers.size > 1) {
        errs.push({
          path: items[1].chainId,
          code: 'CHAIN_SEGMENT_CONFLICT',
          message: `网络 ${net} 的链段 ${k.replace('|', '↔')} 在多条链里指定了互相冲突的硬层限制（层 ${[...strictLayers].join(' vs ')}）`
        });
      }
    }
  }
  return errs;
}

/**
 * 校验并编译 route-plan.json。
 * @param {object} planDoc 解析后的 JSON 对象
 * @param {object} design design.json
 * @param {object} geometry geometry.json
 * @param {{ ctx?: object, obsData?: object }} [opts]
 */
export function checkRoutePlan(planDoc, design, geometry, opts = {}) {
  const errors = [];
  const conflicts = [];
  const warnings = [];

  if (!planDoc || typeof planDoc !== 'object' || Array.isArray(planDoc)) {
    return {
      ok: false,
      validInput: false,
      errors: [{ path: '', code: 'INVALID_TYPE', message: 'route-plan.json 必须是 JSON 对象' }],
      conflicts,
      warnings,
      compiled: null
    };
  }

  // 明确拒绝在规划文件里写放开手动走线的字段（任务 04d2 第 2.1 节）
  const forbiddenReleaseKeys = ['release', 'unlock', 'unlockManual', 'releaseManual', 'allowOverwriteManual'];
  for (const k of forbiddenReleaseKeys) {
    if (Object.prototype.hasOwnProperty.call(planDoc, k)) {
      errors.push({
        path: k,
        code: 'FORBIDDEN_RELEASE',
        message: `规划文件不允许包含 "${k}"（不能在规划里放开手动走线）；如确需重布作者/模型画的线，请在命令中显式传 --release`
      });
    }
  }

  // Schema 校验
  const schemaErrs = validateWith('route-plan', planDoc);
  for (const e of schemaErrs) {
    // 已经单独给出更清楚说明的 forbidden release 字段不重复刷屏
    if (e.keyword === 'additionalProperties' && forbiddenReleaseKeys.some((k) => e.path === k || (e.msg && e.msg.includes(`"${k}"`)))) continue;
    errors.push({
      path: e.path || '',
      code: 'SCHEMA',
      message: `${e.path ? `${e.path}：` : ''}${e.msg}${e.fix ? `（${e.fix}）` : ''}`
    });
  }
  if (errors.length > 0) {
    return { ok: false, validInput: false, errors, conflicts, warnings, compiled: null };
  }

  const ctx = opts.ctx || buildContext({ design, geometry });
  const obsData = opts.obsData || buildObstacles(design, geometry);
  const board = ctx.board;
  const W = board.width;
  const H = board.height;
  const knownNets = new Set(Object.keys(ctx.nets || {}));
  for (const p of ctx.pads || []) if (p.net) knownNets.add(p.net);
  for (const t of (design.pcb && design.pcb.tracks) || []) if (t.net) knownNets.add(t.net);

  const checkPtInBoard = (pt, pathStr) => {
    if (!Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
      errors.push({ path: pathStr, code: 'BAD_POINT', message: `坐标点格式无效：${JSON.stringify(pt)}` });
      return false;
    }
    if (!G.pointInBoard(pt, W, H, board.layers === 4 ? board.cornerRadius : 0)) {
      errors.push({ path: pathStr, code: 'POINT_OUT_OF_BOARD', message: `经过点 (${pt[0]}, ${pt[1]}) 超出板框范围 [0..${W}] × [0..${H}]` });
      return false;
    }
    return true;
  };

  const entries = [];

  // 1. layers
  const copper = copperLayers(design), usable = routingLayers(design);
  const layers = Object.fromEntries(copper.map((L) => [L, { role: 'signal', direction: 'any', maxRunMil: null, reason: null, id: null, declared: false }]));
  if (planDoc.layers) {
    for (const [key, lr] of Object.entries(planDoc.layers)) {
      const num = Number(key);
      if (!copper.includes(num)) continue; // 层号不对的统一在下面报
      const id = `layers.${key}`;
      layers[num] = {
        role: lr.role || 'signal',
        direction: lr.direction || 'any',
        maxRunMil: lr.maxRunMil !== undefined ? Number(lr.maxRunMil) : null,
        reason: lr.reason,
        id,
        declared: true
      };
      entries.push({ id, section: 'layers', target: `层 ${num}`, layer: num, rule: layers[num], reason: lr.reason });
    }
  }

  // 2. locks
  const locks = new Set();
  const lockEntries = [];
  (planDoc.locks || []).forEach((item, idx) => {
    const id = `locks[${idx}]`;
    const list = item.nets ? item.nets : [item.net];
    const validNets = [];
    for (const n of list) {
      if (!knownNets.has(n)) {
        errors.push({ path: id, code: 'UNKNOWN_NET', message: `${id} 引用了不存在的网络 "${n}"` });
      } else {
        locks.add(n);
        validNets.push(n);
      }
    }
    const entry = { id, index: idx, section: 'locks', nets: validNets, target: validNets.join(', '), reason: item.reason };
    lockEntries.push(entry);
    entries.push(entry);
  });

  // 3. avoid
  const avoid = [];
  (planDoc.avoid || []).forEach((item, idx) => {
    const id = `avoid[${idx}]`;
    let parsedReg = null;
    try {
      parsedReg = parseRegionList(item.region, board);
    } catch (e) {
      errors.push({ path: `${id}.region`, code: 'BAD_REGION', message: `${id}.region：${e.message}` });
    }
    const targetNets = item.nets ? item.nets : (item.net ? [item.net] : null);
    if (targetNets) {
      for (const n of targetNets) {
        if (!knownNets.has(n)) errors.push({ path: id, code: 'UNKNOWN_NET', message: `${id} 引用了不存在的网络 "${n}"` });
      }
    }
    const compiledAvoid = {
      id,
      index: idx,
      section: 'avoid',
      mode: item.mode || 'soft',
      layer: item.layer === undefined ? 'any' : item.layer,
      nets: targetNets ? new Set(targetNets) : null,
      netList: targetNets || null,
      rects: parsedReg ? parsedReg.rects : [],
      labels: parsedReg ? parsedReg.labels : [],
      target: `${parsedReg ? parsedReg.labels.join('+') : '?'}${item.layer && item.layer !== 'any' ? ` 层${item.layer}` : ''} (${item.mode || 'soft'})`,
      reason: item.reason
    };
    avoid.push(compiledAvoid);
    entries.push(compiledAvoid);
  });

  // 4. nets
  const netRules = new Map();
  const netEntries = [];
  (planDoc.nets || []).forEach((item, idx) => {
    const id = `nets[${idx}]`;
    const list = item.nets ? item.nets : [item.net];
    for (const n of list) {
      if (!knownNets.has(n)) {
        errors.push({ path: id, code: 'UNKNOWN_NET', message: `${id} 引用了不存在的网络 "${n}"` });
      } else if (ctx.isGround(n)) {
        warnings.push({ path: id, code: 'GROUND_NET_IN_NETS', message: `${id} 指定了地网络 "${n}"（地网络由铺铜与地过孔连通，不走信号线）` });
      }
    }
    let corridor = null;
    if (item.corridor !== undefined) {
      try {
        corridor = parseRegionList(item.corridor, board);
      } catch (e) {
        errors.push({ path: `${id}.corridor`, code: 'BAD_REGION', message: `${id}.corridor：${e.message}` });
      }
    }
    const waypoints = [];
    if (Array.isArray(item.waypoints)) {
      item.waypoints.forEach((pt, wi) => {
        if (checkPtInBoard(pt, `${id}.waypoints[${wi}]`)) waypoints.push([Number(pt[0]), Number(pt[1])]);
      });
    }
    const entry = {
      id,
      index: idx,
      section: 'nets',
      nets: list,
      target: list.join(', '),
      layer: item.layer === undefined ? 'any' : item.layer,
      strict: Boolean(item.strict),
      maxVias: item.maxVias !== undefined ? Number(item.maxVias) : null,
      waypoints,
      corridorRects: corridor ? corridor.rects : [],
      corridorLabels: corridor ? corridor.labels : [],
      order: item.order !== undefined ? Number(item.order) : null,
      reason: item.reason
    };
    netEntries.push(entry);
    entries.push(entry);

    for (const n of list) {
      if (!knownNets.has(n)) continue;
      if (!netRules.has(n)) {
        netRules.set(n, {
          net: n,
          layer: 'any',
          strict: false,
          strictFrom: null,
          maxVias: null,
          waypoints: [],
          corridorRects: [],
          corridorLabels: [],
          order: null,
          entries: []
        });
      }
      const r = netRules.get(n);
      r.entries.push(entry);
      if (oneLayer(entry.layer)) {
        if (entry.strict && r.strict && r.layer !== 'any' && r.layer !== entry.layer) {
          conflicts.push({
            path: id,
            itemId: id,
            code: 'CONFLICT_STRICT_LAYER',
            message: `网络 ${n} 在 ${r.strictFrom} 中硬限制只走层 ${r.layer}，又在 ${id} 中硬限制只走层 ${entry.layer}`
          });
        }
        if (entry.strict || !r.strict) {
          r.layer = entry.layer;
          if (entry.strict) { r.strict = true; r.strictFrom = id; }
        }
      }
      if (entry.maxVias !== null) {
        r.maxVias = r.maxVias === null ? entry.maxVias : Math.min(r.maxVias, entry.maxVias);
      }
      if (entry.waypoints.length) r.waypoints.push(...entry.waypoints);
      if (entry.corridorRects.length) {
        r.corridorRects.push(...entry.corridorRects);
        r.corridorLabels.push(...entry.corridorLabels);
      }
      if (entry.order !== null) {
        r.order = r.order === null ? entry.order : Math.min(r.order, entry.order);
      }
    }
  });

  // 5. chains
  const chains = [];
  const chainsByNet = new Map();
  (planDoc.chains || []).forEach((item, idx) => {
    const id = `chains[${idx}]`;
    const net = item.net;
    if (!knownNets.has(net)) {
      errors.push({ path: `${id}.net`, code: 'UNKNOWN_NET', message: `${id} 引用了不存在的网络 "${net}"` });
      return;
    }
    if (ctx.isGround(net)) {
      errors.push({
        path: `${id}.net`,
        code: 'CHAIN_GROUND_NET',
        message: `${id} 指定了地网络 "${net}"：地网络靠铺铜连通，布线器不给它走线，第一版不支持写连接顺序 chains`
      });
      return;
    }
    const dw = declaredWidth(design, net);
    const declW = dw ? dw.width : Number(obsData.rules.trackWidth);
    const padObjs = [];
    const padIds = [];
    const seenPads = new Set();
    let padsOk = true;
    item.pads.forEach((pRef, pi) => {
      try {
        const pad = parsePadRef(pRef, ctx);
        const key = `${pad.ref}.${pad.num}`;
        if (pad.net !== net) {
          errors.push({
            path: `${id}.pads[${pi}]`,
            code: 'CHAIN_PAD_WRONG_NET',
            message: `${id} 焊盘 ${pRef} 属于网络 "${pad.net || '无网络'}"，不属于 "${net}"`
          });
          padsOk = false;
          return;
        }
        if (seenPads.has(key)) {
          errors.push({
            path: `${id}.pads[${pi}]`,
            code: 'CHAIN_DUPLICATE_PAD',
            message: `${id} 焊盘 ${pRef} 在同一条链中重复出现（会产生环路矛盾）`
          });
          padsOk = false;
          return;
        }
        seenPads.add(key);
        padObjs.push(pad);
        padIds.push(key);
      } catch (e) {
        errors.push({ path: `${id}.pads[${pi}]`, code: 'CHAIN_UNKNOWN_PAD', message: `${id}：${e.message}` });
        padsOk = false;
      }
    });
    if (!padsOk || padObjs.length < 2) return;

    const netRule = netRules.get(net) || null;
    const chainStrict = Boolean(item.strict);
    const segSpecs = [];
    for (let i = 0; i < padObjs.length - 1; i += 1) {
      segSpecs.push({
        index: i,
        fromPad: padObjs[i],
        toPad: padObjs[i + 1],
        fromId: padIds[i],
        toId: padIds[i + 1],
        layer: netRule ? netRule.layer : 'any',
        strict: netRule ? netRule.strict : false,
        width: declW,
        declaredWidth: declW,
        waypoints: [],
        corridorRects: netRule ? netRule.corridorRects.slice() : [],
        corridorLabels: netRule ? netRule.corridorLabels.slice() : [],
        maxVias: netRule ? netRule.maxVias : null,
        explicit: false
      });
    }

    const seenSegKeys = new Set();
    (item.segments || []).forEach((seg, si) => {
      const spath = `${id}.segments[${si}]`;
      let fKey; let tKey;
      try {
        const fp = parsePadRef(seg.from, ctx);
        const tp = parsePadRef(seg.to, ctx);
        fKey = `${fp.ref}.${fp.num}`;
        tKey = `${tp.ref}.${tp.num}`;
      } catch (e) {
        errors.push({ path: spath, code: 'CHAIN_SEG_BAD_PAD', message: `${spath}：${e.message}` });
        return;
      }
      const matchIdx = segSpecs.findIndex((s) => s.fromId === fKey && s.toId === tKey);
      if (matchIdx < 0) {
        errors.push({
          path: spath,
          code: 'CHAIN_SEG_NOT_ADJACENT',
          message: `${spath}（${seg.from} → ${seg.to}）不是 ${id}.pads 中的相邻焊盘对`
        });
        return;
      }
      const sk = `${fKey}->${tKey}`;
      if (seenSegKeys.has(sk)) {
        errors.push({ path: spath, code: 'CHAIN_SEG_DUP', message: `${spath} 重复定义了相邻段 ${seg.from} → ${seg.to}` });
        return;
      }
      seenSegKeys.add(sk);

      const target = segSpecs[matchIdx];
      target.explicit = true;
      if (seg.width !== undefined) {
        if (Number(seg.width) < declW - 1e-6) {
          errors.push({
            path: `${spath}.width`,
            code: 'CHAIN_WIDTH_NARROWER',
            message: `${spath}.width = ${seg.width} mil 比网络 ${net} 声明线宽（${declW} mil）更窄；只能更宽或相等`
          });
        } else {
          target.width = Number(seg.width);
        }
      }
      if (seg.layer !== undefined) {
        target.layer = seg.layer;
        target.strict = seg.strict !== undefined ? Boolean(seg.strict) : chainStrict;
      } else if (seg.strict !== undefined) {
        target.strict = Boolean(seg.strict);
      }
      if (seg.corridor !== undefined) {
        try {
          const parsed = parseRegionList(seg.corridor, board);
          target.corridorRects = parsed.rects;
          target.corridorLabels = parsed.labels;
        } catch (e) {
          errors.push({ path: `${spath}.corridor`, code: 'BAD_REGION', message: `${spath}.corridor：${e.message}` });
        }
      }
      if (Array.isArray(seg.waypoints)) {
        const wps = [];
        seg.waypoints.forEach((pt, wi) => {
          if (checkPtInBoard(pt, `${spath}.waypoints[${wi}]`)) wps.push([Number(pt[0]), Number(pt[1])]);
        });
        target.waypoints = wps;
      }
      if (seg.maxVias !== undefined) target.maxVias = Number(seg.maxVias);
    });

    const compiledChain = {
      id,
      index: idx,
      section: 'chains',
      net,
      pads: padObjs,
      padIds,
      segments: segSpecs,
      strict: chainStrict,
      target: `${net}: ${padIds.join(' → ')}`,
      reason: item.reason
    };
    chains.push(compiledChain);
    if (!chainsByNet.has(net)) chainsByNet.set(net, []);
    chainsByNet.get(net).push(compiledChain);
    entries.push(compiledChain);
  });

  // 链间矛盾检测
  for (const ce of findChainContradictions(chains)) errors.push(ce);

  if (errors.length > 0) {
    return { ok: false, validInput: false, errors, conflicts, warnings, compiled: null };
  }

  // ---------------- 2.2 明显冲突检测（plan-check 报出，但路由执行时按不可达成条目逐条报告） ----------------

  const hardAvoidForNet = (net, layer) => avoid
    .filter((a) => a.mode === 'hard'
      && (!a.nets || a.nets.has(net))
      && (a.layer === 'any' || a.layer === layer))
    .flatMap((a) => a.rects.map((rect) => ({ rect, id: a.id, reason: a.reason, label: a.labels.join('+') })));

  const softAvoidForNet = (net, layer) => avoid
    .filter((a) => a.mode === 'soft'
      && (!a.nets || a.nets.has(net))
      && (a.layer === 'any' || a.layer === layer))
    .flatMap((a) => a.rects.map((rect) => ({ rect, id: a.id, reason: a.reason, label: a.labels.join('+') })));

  // 辅助：检查某点 pt 对网络 net 在允许层集 allowedLayers 上是否全部被 hard avoid / 安全禁布区封死
  const checkWaypointConflicts = (pt, net, allowedLayers, itemId, labelPrefix) => {
    const blockedReasons = [];
    for (const lay of allowedLayers) {
      const safety = pointBlockedBySafety(pt, net, lay, obsData, ctx);
      if (safety) { blockedReasons.push(`层 ${lay} 落在 ${safety}`); continue; }
      const ha = hardAvoidForNet(net, lay).find((h) => G.pointInRect(pt, h.rect, 1e-6));
      if (ha) { blockedReasons.push(`层 ${lay} 落在硬避让区 ${ha.id}（${ha.label}）`); }
    }
    if (blockedReasons.length === allowedLayers.length) {
      conflicts.push({
        path: itemId,
        itemId,
        code: 'WAYPOINT_BLOCKED',
        message: `${labelPrefix} 经过点 (${r1(pt[0])}, ${r1(pt[1])}) 在所有允许层（${allowedLayers.join('/')}）均不可达：${blockedReasons.join('；')}`
      });
    }
  };

  for (const [net, r] of netRules.entries()) {
    const netPads = ctx.pads.filter((p) => p.net === net);
    const allowedLayers = (r.strict && oneLayer(r.layer)) ? [r.layer] : usable;

    if (locks.has(net)) {
      warnings.push({
        path: r.entries[0].id,
        code: 'LOCKED_NET_HAS_RULE',
        message: `网络 ${net} 同时出现在 locks 与 ${r.entries[0].id} 中；锁定网络保持不动，nets 规则不会生效`
      });
    }

    // (a) strict 只走单层，但网络有贴片焊盘只在另一层
    if (r.strict && oneLayer(r.layer)) {
      const oppPads = netPads.filter((p) => !p.layers.includes(r.layer));
      if (oppPads.length > 0) {
        conflicts.push({
          path: r.strictFrom || r.entries[0].id,
          itemId: r.strictFrom || r.entries[0].id,
          code: 'STRICT_LAYER_OPPOSITE_PAD',
          message: `网络 ${net} 硬限制只走层 ${r.layer}（strict: true），但焊盘 ${oppPads.map((p) => `${p.ref}.${p.num}`).join('、')} 只在另一层（贴片焊盘无法不换层到达）`
        });
      }
    }

    // (b) maxVias: 0，但网络在层 1 和层 2 均有仅单层的贴片焊盘且无通孔焊盘桥接
    if (r.maxVias === 0) {
      const onlyL1 = netPads.some((p) => p.layers.length === 1 && p.layers[0] === 1);
      const onlyL2 = netPads.some((p) => p.layers.length === 1 && p.layers[0] === 2);
      const hasThru = netPads.some((p) => p.layers.includes(1) && p.layers.includes(2));
      if (onlyL1 && onlyL2 && !hasThru) {
        conflicts.push({
          path: r.entries[0].id,
          itemId: r.entries[0].id,
          code: 'MAX_VIAS_ZERO_BOTH_SMD',
          message: `网络 ${net} 要求 maxVias: 0，但同时包含顶层和底层贴片焊盘且无通孔焊盘，不打过孔无法连通`
        });
      }
    }

    // (c) 经过点冲突检查（落入禁布区、敏感区、硬避让区，或 strict 顶层但经过点在底层专用区）
    for (const pt of r.waypoints) {
      checkWaypointConflicts(pt, net, allowedLayers, r.entries[0].id, `网络 ${net}（${r.entries[0].id}）`);
    }

    // (d) corridor 完全被 hard avoid 在允许层上覆盖
    if (r.corridorRects.length > 0) {
      const allBlocked = r.corridorRects.every((cr) => allowedLayers.every((lay) =>
        hardAvoidForNet(net, lay).some((ha) =>
          ha.rect.x1 <= cr.x1 + 1e-6 && ha.rect.y1 <= cr.y1 + 1e-6 && ha.rect.x2 >= cr.x2 - 1e-6 && ha.rect.y2 >= cr.y2 - 1e-6)));
      if (allBlocked) {
        conflicts.push({
          path: r.entries[0].id,
          itemId: r.entries[0].id,
          code: 'CORRIDOR_BLOCKED_BY_AVOID',
          message: `网络 ${net} 的通道（${r.corridorLabels.join('+') }）在允许层（${allowedLayers.join('/')}）上完全被硬避让区覆盖`
        });
      }
    }
  }

  // (e) 检查链段与网络规则 / 焊盘层 / 经过点的冲突
  for (const ch of chains) {
    const netRule = netRules.get(ch.net);
    if (locks.has(ch.net)) {
      warnings.push({ path: ch.id, code: 'LOCKED_NET_HAS_CHAIN', message: `网络 ${ch.net} 已锁定（locks），连接顺序 ${ch.id} 不会重布` });
    }
    for (const seg of ch.segments) {
      const segAllowed = (seg.strict && oneLayer(seg.layer)) ? [seg.layer] : usable;
      if (netRule && netRule.strict && oneLayer(netRule.layer)
        && seg.strict && oneLayer(seg.layer) && seg.layer !== netRule.layer) {
        conflicts.push({
          path: ch.id,
          itemId: ch.id,
          code: 'CHAIN_CONFLICT_NET_STRICT_LAYER',
          message: `${ch.id} 链段 ${seg.fromId}→${seg.toId} 硬限制层 ${seg.layer}，与网络 ${ch.net} 的硬限制层 ${netRule.layer} 冲突`
        });
      }
      if (seg.strict && oneLayer(seg.layer)) {
        for (const pd of [seg.fromPad, seg.toPad]) {
          if (!pd.layers.includes(seg.layer)) {
            conflicts.push({
              path: ch.id,
              itemId: ch.id,
              code: 'CHAIN_STRICT_LAYER_OPPOSITE_PAD',
              message: `${ch.id} 链段 ${seg.fromId}→${seg.toId} 硬限制只走层 ${seg.layer}，但焊盘 ${pd.ref}.${pd.num} 不在该层`
            });
          }
        }
      }
      for (const pt of seg.waypoints) {
        checkWaypointConflicts(pt, ch.net, segAllowed, ch.id, `${ch.id}（${seg.fromId}→${seg.toId}）`);
      }
    }
  }

  // (f) hard avoid 直接覆盖了某非地网络焊盘的所有层
  for (const a of avoid) {
    if (a.mode !== 'hard') continue;
    const targetNets = a.nets ? [...a.nets] : [...knownNets].filter((n) => !ctx.isGround(n));
    for (const net of targetNets) {
      if (locks.has(net)) continue;
      const pads = ctx.pads.filter((p) => p.net === net);
      if (pads.length < 2) continue;
      for (const pd of pads) {
        const coveredAll = pd.layers.every((lay) =>
          (a.layer === 'any' || a.layer === lay) && pointInRects(pd.at, a.rects, 1e-6));
        if (coveredAll) {
          conflicts.push({
            path: a.id,
            itemId: a.id,
            code: 'HARD_AVOID_COVERS_PAD',
            message: `硬避让区 ${a.id}（${a.labels.join('+')}）覆盖了网络 ${net} 的焊盘 ${pd.ref}.${pd.num} 所在全部层，导致该焊盘无法引出`
          });
          break;
        }
      }
    }
  }

  // (g) 锁定网络当前未连通时提前给出提示（布线器不会重布锁定网络，执行时将记为未布通）
  if (lockEntries.length > 0 && geometry) {
    const conn = opts.conn || connectivity(design, geometry);
    const unconnSet = new Set(conn.unconnected || []);
    for (const lk of lockEntries) {
      for (const n of lk.nets) {
        if (ctx.isGround(n)) continue;
        const pads = ctx.pads.filter((p) => p.net === n);
        if (pads.length >= 2 && unconnSet.has(n)) {
          warnings.push({
            path: lk.id,
            code: 'LOCKED_NET_UNCONNECTED',
            message: `锁定的网络 ${n} 本身没有连通（布线器不会重布锁定网络，执行时将记为未布通）`
          });
        }
      }
    }
  }

  // 没开放的内层不能设为走线硬限制，偏好只提醒。
  const asked = [...Object.keys(planDoc.layers || {}).map((k) => [`layers.${k}`, Number(k)]),
    ...['avoid', 'nets', 'chains'].flatMap((k) => (planDoc[k] || []).flatMap((x, i) => [x, ...(x.segments || [])].map((y) => [`${k}[${i}]`, y.layer, y.strict])))]
    .filter(([, L]) => oneLayer(L));
  for (const [at, L, strict] of asked) {
    if (!copper.includes(L)) errors.push({ path: at, code: 'BAD_LAYER', message: `${at} 写了${layerName(L)}（${L}），这块板只有 ${copper.map((x) => `${x}（${layerName(x)}）`).join('、')}` });
    else if (!usable.includes(L) && !at.startsWith('avoid')) (strict ? errors : warnings).push({ path: at, code: 'LAYER_NOT_ROUTABLE', message: `${at} 指定了${layerName(L)}，但这层没开放给自动布线（board.inner.${L}.tracks），不会用它走线` });
  }

  if (errors.length) return { ok: false, validInput: false, errors, conflicts, warnings, compiled: null };
  const compiled = {
    raw: planDoc,
    description: planDoc.description || '',
    entries,
    layers,
    netRules,
    netEntries,
    chains,
    chainsByNet,
    avoid,
    locks,
    lockEntries,
    hardAvoidForNet,
    softAvoidForNet,
    allowedLayersForNet(net, segRule = null) {
      const r = segRule || netRules.get(net);
      if (r && r.strict && oneLayer(r.layer)) return [r.layer];
      return usable;
    }
  };

  return {
    ok: errors.length === 0 && conflicts.length === 0,
    validInput: true,
    errors,
    conflicts,
    warnings,
    compiled
  };
}

/**
 * 2.3 第 2 条：验证一条连接顺序链（chain）在当前设计铜皮上是否成立。
 * 判定办法：只看走线和过孔，(1) 链上焊盘整体连通；(2) 把任意中间焊盘拿掉（剔除该焊盘及落在该焊盘所在层矩形内的走线/过孔）后，
 * 它前后的两个焊盘就不再连通。
 */
export function verifyChainTopology(design, ctx, chain) {
  const net = chain.net;
  const tracks = (design.pcb && design.pcb.tracks || []).filter((t) => t.net === net && t.points && t.points.length >= 2);
  const vias = (design.pcb && design.pcb.vias || []).filter((v) => v.net === net);
  const pads = (ctx.pads || []).filter((p) => p.net === net);

  // 构建去掉 removePadId（可选）后的连通性并查集，返回两个 padId 是否连通的函数
  const buildConnectivity = (removePad) => {
    const keptPads = removePad
      ? pads.filter((p) => !(p.ref === removePad.ref && String(p.num) === String(removePad.num)))
      : pads;
    const remRect = removePad ? G.expandRect(removePad.rect, 0.05) : null;
    const remLayers = removePad ? new Set(removePad.layers) : null;

    const keptVias = removePad
      ? vias.filter((v) => !G.pointInRect(v.at, remRect, 0))
      : vias;

    // 拆出所有保留的走线段
    const segs = [];
    for (const t of tracks) {
      const cutThis = removePad && remLayers.has(t.layer);
      for (let i = 1; i < t.points.length; i += 1) {
        const a = t.points[i - 1];
        const b = t.points[i];
        if (G.dist(a, b) < 1e-6) continue;
        if (cutThis) {
          for (const [ca, cb] of clipSegmentOutsideRect(a, b, remRect)) {
            segs.push({ layer: t.layer, a: ca, b: cb });
          }
        } else {
          segs.push({ layer: t.layer, a, b });
        }
      }
    }

    // 节点：0..P-1 焊盘，P..P+V-1 过孔，P+V..P+V+S-1 线段
    const P = keptPads.length;
    const V = keptVias.length;
    const S = segs.length;
    const total = P + V + S;
    const parent = Array.from({ length: total }, (_, i) => i);
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const union = (x, y) => { const rx = find(x); const ry = find(y); if (rx !== ry) parent[ry] = rx; };

    const padIdxById = new Map();
    for (let i = 0; i < P; i += 1) padIdxById.set(`${keptPads[i].ref}.${keptPads[i].num}`, i);

    // 焊盘 ↔ 过孔
    for (let pi = 0; pi < P; pi += 1) {
      const pd = keptPads[pi];
      for (let vi = 0; vi < V; vi += 1) {
        const vr = (Number(keptVias[vi].diameter) || 24) / 2;
        if (G.pointInRect(keptVias[vi].at, G.expandRect(pd.rect, vr + TOL), 0)) union(pi, P + vi);
      }
    }
    // 过孔 ↔ 过孔
    for (let i = 0; i < V; i += 1) {
      const ri = (Number(keptVias[i].diameter) || 24) / 2;
      for (let j = i + 1; j < V; j += 1) {
        const rj = (Number(keptVias[j].diameter) || 24) / 2;
        if (G.dist(keptVias[i].at, keptVias[j].at) <= ri + rj + TOL) union(P + i, P + j);
      }
    }
    // 线段 ↔ 焊盘、过孔、同层线段
    for (let si = 0; si < S; si += 1) {
      const s = segs[si];
      const sNode = P + V + si;
      for (let pi = 0; pi < P; pi += 1) {
        const pd = keptPads[pi];
        if (!pd.layers.includes(s.layer)) continue;
        if (G.segRectDist(s.a, s.b, pd.rect) <= TOL) union(sNode, pi);
      }
      for (let vi = 0; vi < V; vi += 1) {
        const vr = (Number(keptVias[vi].diameter) || 24) / 2;
        if (G.pointSegDist(keptVias[vi].at, s.a, s.b) <= vr + TOL) union(sNode, P + vi);
      }
      for (let sj = si + 1; sj < S; sj += 1) {
        const o = segs[sj];
        if (o.layer !== s.layer) continue;
        if (G.segSegDist(s.a, s.b, o.a, o.b) <= TOL) union(sNode, P + V + sj);
      }
    }

    return (idA, idB) => {
      const ia = padIdxById.get(idA);
      const ib = padIdxById.get(idB);
      if (ia === undefined || ib === undefined) return false;
      return find(ia) === find(ib);
    };
  };

  // (1) 完整网络里，链上所有焊盘必须彼此连通
  const fullConn = buildConnectivity(null);
  let allConnected = true;
  const disconnectedPairs = [];
  for (let i = 0; i < chain.padIds.length - 1; i += 1) {
    if (!fullConn(chain.padIds[i], chain.padIds[i + 1])) {
      allConnected = false;
      disconnectedPairs.push(`${chain.padIds[i]}↔${chain.padIds[i + 1]}`);
    }
  }
  if (!allConnected) {
    return {
      ok: false,
      connected: false,
      brokenAt: [{
        padId: null,
        prevId: null,
        nextId: null,
        reason: `链上存在未连通的焊盘对：${disconnectedPairs.join('、')}`
      }]
    };
  }

  // (2) 逐个拿掉中间焊盘，验证前后两个焊盘不再连通
  const brokenAt = [];
  for (let i = 1; i < chain.pads.length - 1; i += 1) {
    const prevId = chain.padIds[i - 1];
    const midPad = chain.pads[i];
    const midId = chain.padIds[i];
    const nextId = chain.padIds[i + 1];
    const connWithout = buildConnectivity(midPad);
    if (connWithout(prevId, nextId)) {
      brokenAt.push({
        padId: midId,
        prevId,
        nextId,
        reason: `拿掉中间焊盘 ${midId} 后，${prevId} 与 ${nextId} 仍然通过旁路连通`
      });
    }
  }

  return {
    ok: brokenAt.length === 0,
    connected: true,
    brokenAt
  };
}

/**
 * 评估最终布线结果对规划每一条的达成情况（用于报告第 2.2 节“哪条规划没做到、原因、代价是多少”）。
 */
export function evaluatePlanCompliance(design, geometry, compiledPlan, routeMeta = {}, opts = {}) {
  if (!compiledPlan) return null;
  const ctx = opts.ctx || buildContext({ design, geometry });
  const tracks = (design.pcb && design.pcb.tracks) || [];
  const vias = (design.pcb && design.pcb.vias) || [];
  const items = [];
  const byNet = {};

  const addNetStatus = (net, ok, note) => {
    if (!byNet[net]) byNet[net] = { total: 0, satisfied: 0, notes: [] };
    byNet[net].total += 1;
    if (ok) byNet[net].satisfied += 1;
    else if (note) byNet[net].notes.push(note);
  };

  // 统计每个网络各层线长、过孔数
  const netTrackStats = (net) => {
    const list = tracks.filter((t) => t.net === net && t.points && t.points.length >= 2);
    const lens = {};
    let totalLen = 0;
    for (const t of list) {
      const l = G.polylineLength(t.points);
      lens[t.layer] = (lens[t.layer] || 0) + l;
      totalLen += l;
    }
    const netVias = vias.filter((v) => v.net === net && v.role !== 'thermal');
    return { tracks: list, lens, totalLen, vias: netVias.length };
  };

  // 1. layers
  for (const lay of Object.keys(compiledPlan.layers).map(Number)) {
    const lr = compiledPlan.layers[lay];
    if (!lr || !lr.declared) continue;
    const layTracks = tracks.filter((t) => t.layer === lay && !ctx.isGround(t.net) && t.points && t.points.length >= 2);
    let totalLen = 0; let dirOkLen = 0; let maxTrackLen = 0; let overRunLen = 0;
    for (const t of layTracks) {
      const tl = G.polylineLength(t.points);
      totalLen += tl;
      if (tl > maxTrackLen) maxTrackLen = tl;
      if (lr.maxRunMil && tl > lr.maxRunMil + 1e-6) overRunLen += tl - lr.maxRunMil;
      for (let i = 1; i < t.points.length; i += 1) {
        const a = t.points[i - 1]; const b = t.points[i];
        const l = G.dist(a, b);
        const dx = Math.abs(b[0] - a[0]); const dy = Math.abs(b[1] - a[1]);
        if (lr.direction === 'h' && dx >= dy) dirOkLen += l;
        else if (lr.direction === 'v' && dy >= dx) dirOkLen += l;
        else if (lr.direction === 'any') dirOkLen += l;
      }
    }
    const issues = [];
    let costMil = 0;
    if (lr.maxRunMil && maxTrackLen > lr.maxRunMil + 1e-6) {
      issues.push(`最长连续非地段 ${r1(maxTrackLen)} mil 超过上限 ${lr.maxRunMil} mil`);
      costMil += overRunLen;
    }
    const dirRatio = totalLen > 1e-6 ? dirOkLen / totalLen : 1;
    if ((lr.direction === 'h' || lr.direction === 'v') && totalLen > 50 && dirRatio < 0.5) {
      issues.push(`顺向比例 ${r1(dirRatio * 100)}% 偏低（偏好 ${lr.direction === 'h' ? '横向' : '竖向'}）`);
      costMil += totalLen - dirOkLen;
    }
    const detail = issues.length
      ? issues.join('；')
      : `层 ${lay}（${lr.role}，走向 ${lr.direction}${lr.maxRunMil ? `，单段上限 ${lr.maxRunMil} mil` : ''}）：非地线总长 ${r1(totalLen)} mil${lr.direction !== 'any' && totalLen > 0 ? `，顺向 ${r1(dirRatio * 100)}%` : ''}`;
    items.push({
      id: lr.id,
      section: 'layers',
      target: `层 ${lay}`,
      reason: lr.reason,
      satisfied: issues.length === 0,
      detail,
      cost_mil: r1(costMil)
    });
  }

  // 2. nets
  const failedSet = new Set(routeMeta.failedNets || []);
  const wpIssuesByNet = routeMeta.waypointIssues || {};
  const planBlocking = routeMeta.planBlocking || {};
  const blockedByItem = (id) => {
    const arr = planBlocking instanceof Map ? [...(planBlocking.get(id) || [])] : (Array.isArray(planBlocking[id]) ? planBlocking[id] : []);
    return arr;
  };
  for (const entry of compiledPlan.netEntries) {
    const issues = [];
    let costMil = 0;
    const blockedNets = blockedByItem(entry.id);
    if (blockedNets.length) {
      issues.push(`已遵守，但导致 ${blockedNets.join('、')} 布不通`);
    }
    for (const net of entry.nets) {
      if (ctx.isGround(net)) continue;
      if (compiledPlan.locks.has(net)) {
        issues.push(`${net} 已在 locks 中锁定，未按 nets 重布`);
        addNetStatus(net, false, `${entry.id} 被 locks 覆盖`);
        continue;
      }
      const st = netTrackStats(net);
      const netIssues = [];
      if (failedSet.has(net) && !blockedNets.includes(net)) {
        netIssues.push('未布通');
      }
      if (oneLayer(entry.layer)) {
        const wrongLen = Object.entries(st.lens).reduce((a, [L, x]) => a + (Number(L) === entry.layer ? 0 : x), 0);
        if (entry.strict && wrongLen > 1e-6) {
          netIssues.push(`硬要求层 ${entry.layer}，但在另一层走了 ${r1(wrongLen)} mil`);
          costMil += wrongLen;
        } else if (!entry.strict && st.totalLen > 1e-6 && wrongLen / st.totalLen > 0.5) {
          netIssues.push(`偏好层 ${entry.layer}，但另一层占比 ${r1((wrongLen / st.totalLen) * 100)}%（${r1(wrongLen)} mil）`);
          costMil += wrongLen;
        }
      }
      if (entry.maxVias !== null && st.vias > entry.maxVias) {
        netIssues.push(`过孔 ${st.vias} 个超过上限 ${entry.maxVias}`);
      }
      if (entry.corridorRects.length > 0 && st.totalLen > 1e-6) {
        let inCorr = 0;
        for (const t of st.tracks) {
          for (let i = 1; i < t.points.length; i += 1) {
            inCorr += segmentLengthInRects(t.points[i - 1], t.points[i], entry.corridorRects);
          }
        }
        const outCorr = Math.max(0, st.totalLen - inCorr);
        // 焊盘常位于通道外，只要主干段（≥ 40% 或全部都在内）经过通道即视为达成，否则报出通道外长度
        if (inCorr / st.totalLen < 0.35 && outCorr > 50) {
          netIssues.push(`通道 ${entry.corridorLabels.join('+')} 内占比仅 ${r1((inCorr / st.totalLen) * 100)}%（通道外 ${r1(outCorr)} mil）`);
          costMil += outCorr;
        }
      }
      if (entry.waypoints.length > 0) {
        const rtWp = wpIssuesByNet[net] || [];
        if (rtWp.length) {
          netIssues.push(...rtWp);
        } else {
          for (const wp of entry.waypoints) {
            let minD = Infinity;
            for (const t of st.tracks) {
              for (let i = 1; i < t.points.length; i += 1) {
                const d = G.pointSegDist(wp, t.points[i - 1], t.points[i]);
                if (d < minD) minD = d;
              }
            }
            if (minD > 40) {
              netIssues.push(`未经过 (${r1(wp[0])}, ${r1(wp[1])})（最近距离 ${minD < 1e8 ? `${r1(minD)} mil` : '无走线'}）`);
              if (minD < 1e8) costMil += minD;
            }
          }
        }
      }
      if (netIssues.length) {
        issues.push(`${net}：${netIssues.join('，')}`);
        addNetStatus(net, false, `${entry.id}(${netIssues.join('、')})`);
      } else {
        addNetStatus(net, true, null);
      }
    }
    items.push({
      id: entry.id,
      section: 'nets',
      target: entry.target,
      reason: entry.reason,
      satisfied: issues.length === 0,
      detail: issues.length ? issues.join('；') : '已满足',
      cost_mil: r1(costMil)
    });
  }

  // 3. chains
  const chainRt = routeMeta.chainResults || {};
  for (const ch of compiledPlan.chains) {
    const topo = verifyChainTopology(design, ctx, ch);
    const rt = chainRt[ch.id] || null;
    const issues = [];
    let costMil = 0;
    if (!topo.ok) {
      for (const b of topo.brokenAt) issues.push(b.reason);
    }
    if (rt && rt.segmentIssues && rt.segmentIssues.length) {
      for (const si of rt.segmentIssues) {
        if (!issues.includes(si)) issues.push(si);
      }
      costMil += rt.cost_mil || 0;
    }
    // 校验显式声明了 width 的链段是否至少有达到该线宽的走线
    const netTracks = tracks.filter((t) => t.net === ch.net);
    for (const seg of ch.segments) {
      if (seg.explicit && seg.width > seg.declaredWidth + 1e-6) {
        const hasWide = netTracks.some((t) => (Number(t.width) || 0) >= seg.width - 1e-6);
        if (!hasWide) issues.push(`段 ${seg.fromId}→${seg.toId} 要求线宽 ${seg.width} mil，实际走线未达到`);
      }
    }
    const blockedNets = blockedByItem(ch.id);
    if (blockedNets.length) {
      issues.unshift(`已遵守，但导致 ${blockedNets.join('、')} 布不通`);
    }
    const ok = issues.length === 0;
    addNetStatus(ch.net, ok, ok ? null : `${ch.id}(${issues.join('、')})`);
    items.push({
      id: ch.id,
      section: 'chains',
      target: ch.target,
      reason: ch.reason,
      satisfied: ok,
      detail: ok ? `链拓扑验证通过（${ch.padIds.join(' → ')}）` : issues.join('；'),
      cost_mil: r1(costMil)
    });
  }

  // 4. avoid
  for (const a of compiledPlan.avoid) {
    let intrudeLen = 0;
    const intrudeNets = new Set();
    let intrudeVias = 0;
    for (const t of tracks) {
      if (ctx.isGround(t.net)) continue;
      if (a.nets && !a.nets.has(t.net)) continue;
      if (a.layer !== 'any' && t.layer !== a.layer) continue;
      for (let i = 1; i < t.points.length; i += 1) {
        const l = segmentLengthInRects(t.points[i - 1], t.points[i], a.rects);
        if (l > 1e-4) { intrudeLen += l; intrudeNets.add(t.net); }
      }
    }
    for (const v of vias) {
      if (ctx.isGround(v.net) || v.role === 'thermal') continue;
      if (a.nets && !a.nets.has(v.net)) continue;
      if (pointInRects(v.at, a.rects, 0)) { intrudeVias += 1; intrudeNets.add(v.net); }
    }
    const blockedNets = blockedByItem(a.id);
    const noIntrude = intrudeLen <= 1e-3 && intrudeVias === 0;
    const ok = noIntrude && blockedNets.length === 0;
    const detail = blockedNets.length
      ? `${noIntrude ? '已遵守，但导致' : '部分进入，且导致'} ${blockedNets.join('、')} 布不通`
      : ok
        ? '无走线/过孔进入避让区'
        : `有 ${intrudeNets.size} 个网络（${[...intrudeNets].slice(0, 6).join('、')}${intrudeNets.size > 6 ? ' 等' : ''}）进入${a.mode === 'hard' ? '硬' : '软'}避让区：走线 ${r1(intrudeLen)} mil${intrudeVias ? `，过孔 ${intrudeVias} 个` : ''}`;
    if (blockedNets.length) {
      for (const bn of blockedNets) addNetStatus(bn, false, `${a.id} 导致布不通`);
    }
    items.push({
      id: a.id,
      section: 'avoid',
      target: a.target,
      reason: a.reason,
      satisfied: ok,
      detail,
      cost_mil: r1(intrudeLen)
    });
  }

  // 5. locks
  const lockBroken = new Set(routeMeta.lockBroken || []);
  const lockedUnconn = new Set(routeMeta.lockedUnconnected || []);
  for (const lk of compiledPlan.lockEntries) {
    const broken = lk.nets.filter((n) => lockBroken.has(n));
    const unconn = lk.nets.filter((n) => lockedUnconn.has(n));
    const blockedNets = blockedByItem(lk.id);
    const issues = [];
    if (broken.length) issues.push(`以下锁定网络发生变化：${broken.join('、')}`);
    if (unconn.length) issues.push(`锁定的网络本身没有连通（${unconn.join('、')}）`);
    if (blockedNets.length) issues.push(`已遵守，但导致 ${blockedNets.join('、')} 布不通`);
    const ok = issues.length === 0;
    for (const n of lk.nets) {
      const bad = lockBroken.has(n) || lockedUnconn.has(n);
      const note = lockBroken.has(n) ? `${lk.id} 被修改` : lockedUnconn.has(n) ? '锁定的网络本身没有连通' : null;
      addNetStatus(n, !bad, note);
    }
    items.push({
      id: lk.id,
      section: 'locks',
      target: lk.target,
      reason: lk.reason,
      satisfied: ok,
      detail: ok ? '锁定网络逐字节未动' : issues.join('；'),
      cost_mil: 0
    });
  }

  const unmet = items.filter((x) => !x.satisfied);
  return {
    total: items.length,
    satisfied: items.length - unmet.length,
    unmetCount: unmet.length,
    items,
    unmet,
    byNet
  };
}

/** 格式化 wish route plan-check 输出。 */
export function formatPlanCheck(res, planPath = '') {
  const head = `布线规划校验${planPath ? `（${planPath}）` : ''}：${res.ok ? '通过' : res.validInput ? `发现 ${res.conflicts.length} 处冲突` : `发现 ${res.errors.length} 处输入错误`}`;
  const lines = [head];
  if (res.compiled) {
    const c = res.compiled;
    lines.push(`条目统计：层 ${Object.values(c.layers).filter((x) => x.declared).length}、网络 ${c.netEntries.length}、连接顺序 ${c.chains.length}、避让区 ${c.avoid.length}、锁定 ${c.lockEntries.length}`);
  }
  if (res.errors.length) {
    lines.push('输入错误：');
    for (const e of res.errors) lines.push(`  ✗ [${e.code}] ${e.message}`);
  }
  if (res.conflicts.length) {
    lines.push('规划冲突：');
    for (const c of res.conflicts) lines.push(`  ! [${c.code}] ${c.message}`);
  }
  if (res.warnings.length) {
    lines.push('提示：');
    for (const w of res.warnings) lines.push(`  - [${w.code}] ${w.message}`);
  }
  return lines.join('\n');
}

/** 格式化规划执行结果（嵌入 wish route 文字报告）。 */
export function formatPlanCompliance(planReport) {
  if (!planReport) return '';
  const lines = [`规划执行：${planReport.satisfied}/${planReport.total} 条满足${planReport.unmetCount ? `，${planReport.unmetCount} 条未做到` : ''}`];
  for (const it of planReport.items) {
    const mark = it.satisfied ? '✓' : '✗';
    const costStr = !it.satisfied && it.cost_mil > 0 ? `（代价 ${it.cost_mil} mil）` : '';
    lines.push(`  ${mark} ${it.id} [${it.target}]：${it.detail}${costStr} | 理由：${it.reason}`);
  }
  return lines.join('\n');
}
