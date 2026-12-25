import { routeHint } from '../assist.js';
// 看图改线的复查回路（任务 04e 第 4 节）：wish route review start / show / try / pick / done。
// 所有版本与过程均留在复查目录里（review.json + v0/、alt1/、alt2/、v1/…），随时可退回，不覆盖原输入。
import { locked, read, save, plain } from '../util/atomic.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as G from '../geom/index.js';
import { InputError, loadDesign, loadGeometry, displayPath } from '../lint/load.js';
import { formatJson, parseJson } from '../util/json.js';
import { ROUTER_VERSION, resolveDefaultMultiVariants } from './params.js';
import { routeVariants, normalizeVariantCount } from './variants.js';
import { boardPlan, boardTrunks, lockedNets } from '../stages/trunks.js';
import { routeDesign } from './router.js';
import { editRoutes } from './edit.js';
import { findHotspots, HOTSPOT_KINDS } from './hotspots.js';
import { renderRouteSvg, regionInventory, formatRegionInventory, writePreviewFiles } from './preview.js';
import { checkRoutePlan } from './plan.js';
import { parseRegion } from './ref.js';
import { writeProvenance, routesHash } from './provenance.js';
import { measureRouting, compactRoutingMetrics } from '../metrics/routing.js';
import { compareRouting } from '../metrics/compare.js';
import { innerPlaneText } from '../metrics/planes.js';
import { copperLayers, layerName } from '../geom/layers.js';

export const REVIEW_DEFAULTS = Object.freeze({
  standaloneMaxRounds: null,
  l3MaxRounds: 8,         // 流水线 L3 默认上限（WishBoard 默认值，待校准）
  l2MaxRounds: 3,         // 流水线 L2 默认上限（WishBoard 默认值，待校准）
  maxRoundsNote: 'WishBoard 默认值，待校准'
});

const readJson = (f) => parseJson(fs.readFileSync(f, 'utf8'));
const writeJson = (f, obj) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, formatJson(obj), 'utf8');
};
const sha256Obj = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

/** 去掉 board 丝印里的日期与纯统计字段，计算稳定的布线前输入哈希（仅含设计、几何、规划；布线器版本与方案数只记录不参与比较，审核意见第 3.1 节）。 */
export function computeRouteInputHash({ preRouteDesign, geometry, planDoc = null }) {
  const cleanDesign = JSON.parse(JSON.stringify(preRouteDesign));
  if (cleanDesign.meta && cleanDesign.meta.layout && Array.isArray(cleanDesign.meta.layout.silk)) {
    cleanDesign.meta.layout.silk = cleanDesign.meta.layout.silk.map((s) => (
      s && s.kind === 'board' ? { ...s, text: String(s.text || '').replace(/\b\d{4}-\d{2}-\d{2}\b/, '<DATE>') } : s
    ));
  }
  if (cleanDesign.meta && cleanDesign.meta.wishboard) {
    delete cleanDesign.meta.wishboard.routing;
  }
  return sha256Obj({
    schema: 'wishboard-route-input-hash/2',
    plan: planDoc || null,
    design: cleanDesign,
    geometry
  }).slice(0, 24);
}

/** 按复查运行模式格式化可执行命令提示（考场内绝不提示 --dir 或 wish 前缀）。 */
function reviewHintCmd(review, reviewDir, sub) {
  if (review && review.mode === 'exam') {
    return `.\\wish.cmd route review ${sub}（其他系统 ./wish route review ${sub}）`;
  }
  if (review && review.mode === 'pipeline') {
    return `wish route review ${sub} --work <工作目录>`;
  }
  return `wish route review ${sub} --dir ${displayPath(reviewDir)}`;
}

/** 根据 --dir 或 --work 解析复查目录。 */
export function resolveReviewDir({ dir, work } = {}) {
  if (dir && work) throw new InputError('--dir 和 --work 不能同时使用');
  if (work) return { reviewDir: path.join(path.resolve(work), 'review'), workDir: path.resolve(work), isWork: true };
  if (dir) return { reviewDir: path.resolve(dir), workDir: null, isWork: false };
  throw new InputError('需要指定 --dir <复查目录> 或 --work <流水线工作目录>');
}

export function loadReviewState(reviewDir, { mode = null } = {}) {
  const file = path.join(reviewDir, 'review.json');
  if (!fs.existsSync(file)) {
    const startHint = mode === 'exam'
      ? '.\\wish.cmd route review start（其他系统 ./wish route review start）'
      : 'wish route review start';
    throw new InputError(`找不到 ${displayPath(file)}：请先运行 ${startHint}`);
  }
  const data = readJson(file);
  if (!data || data.schema !== 'wishboard-route-review/1') {
    throw new InputError(`${displayPath(file)} 不是有效的复查记录（schema 应为 wishboard-route-review/1）`);
  }
  if (data.mode!=='pipeline') data.maxRounds=null;
  return data;
}

export function saveReviewState(reviewDir, review) {
  review.updated_at = new Date().toISOString();
  save(path.join(reviewDir, 'review.json'), review);
}

function versionDir(reviewDir, verId) {
  return path.join(reviewDir, verId);
}

// routesHash 仍只标识铜，旧编辑文件和布线基准不变。
export function boardHash(design) {
  return sha256Obj([routesHash(design), design.pcb.place, design.meta?.wishboard?.bottomParts]).slice(0, 16);
}

export function loadVersionGeometry(dir, id) {
  const local = path.join(dir, id, 'geometry.json');
  return read(plain(local) ? local : path.join(dir, 'geometry.json'));
}

export function manualHead(dir, review = loadReviewState(dir)) {
  const head = read(path.join(dir, 'manual.json'));
  // 若写完 review.json 后中断，版本已经发布，不可再应用同一草稿。
  return head && head.revision !== review.savedDraft ? head : null;
}

function guardDraft(dir) {
  if (fs.existsSync(path.join(dir, 'manual.json')) && manualHead(dir)?.cursor) {
    throw new InputError('看板还有未保存的手动草稿，请先保存或撤销到原版');
  }
}

export function loadVersionDesign(reviewDir, verId) {
  const f = path.join(versionDir(reviewDir, verId), 'design.json');
  if (!fs.existsSync(f)) throw new InputError(`找不到版本 ${verId} 的设计文件（${displayPath(f)}）`);
  return readJson(f);
}

export function loadVersionMetrics(reviewDir, verId) {
  const f = path.join(versionDir(reviewDir, verId), 'metrics.json');
  if (!fs.existsSync(f)) throw new InputError(`找不到版本 ${verId} 的指标文件（${displayPath(f)}）`);
  const m = readJson(f);
  // 旧复查包没有穿脚与斜线超长；只读重测，避免新旧口径混用。
  if (!m.powerPins || m.diagonals?.excess_mil == null) {
    return measureRouting(loadVersionDesign(reviewDir, verId), loadVersionGeometry(reviewDir, verId), { includeCongestion: false });
  }
  return m;
}

function fmtMetricVal(key, v) {
  if (v == null) return '—';
  if (key.endsWith('Share')) return `${(v * 100).toFixed(1)}%`;
  if (key === 'nonGndLength_mil') return `${Math.round(v)}`;
  return String(v);
}

/** 把 compareRouting 中判为 worse 的条目汇总成一句话（用于“比默认版更差：差在……”）。 */
export function describeWorseItems(cmp) {
  const items = [];
  for (const t of cmp.tiers || []) {
    for (const it of t.items || []) {
      if (it.referenceOnly || it.status !== 'worse') continue;
      items.push(`${it.label}（${fmtMetricVal(it.key, it.a)} → ${fmtMetricVal(it.key, it.b)}）`);
    }
  }
  return items.length ? items.join('、') : (cmp.decidedByName || '关键指标');
}

// --place 的起点保留所有候选，只有 pick 会切换用户正在看的版本。
export async function placeRoutes({dir,design,geometry,plan,variants,concurrency,routes,tool,png,nets}) {
  fs.mkdirSync(dir,{recursive:true});
  return locked(path.join(dir,'review.json'),async()=>{
    guardDraft(dir);
    let review=fs.existsSync(path.join(dir,'review.json')) ? loadReviewState(dir) : null;
    if (review?.done) throw new InputError('复查已经结束');
    const base=review && loadVersionDesign(dir,review.current);
    const locks=lockedNets(plan);
    if (base && locks.size && JSON.stringify(base.pcb.place)!==JSON.stringify(design.pcb.place))
      throw new InputError('摆放已变，不能搬动锁定网络');
    const errors=[];
    const xy=p=>Array.isArray(p) && p.length===2 && p.every(Number.isFinite);
    const positive=n=>Number.isFinite(n) && n>0;
    for (const k of ['tracks','vias']) {
      const items=routes && Object.hasOwn(routes,k) ? routes[k] : [];
      if (!Array.isArray(items)) throw new InputError(k+' 需要数组');
      const fixed=(base?.pcb[k] || []).filter(t=>locks.has(t.net));
      const added=[];
      for (const [i,t] of items.entries()) {
        const bad=msg=>errors.push(k+'['+i+'] '+msg);
        if (!nets.has(t?.net)) { bad('未知网络 '+t?.net); if (!t) continue; }
        if (locks.has(t.net) && base) {
          if (!fixed.some(f=>JSON.stringify(f)===JSON.stringify(t))) bad(t.net+' 已锁定');
          continue;
        }
        if (k==='tracks') {
          const copper=copperLayers(design);
          if (!copper.includes(t.layer)) bad('layer 只能为 '+copper.map(L=>L+'（'+layerName(L)+'）').join('、'));
          if (!positive(t.width)) bad('width 需要正数');
          if (!Array.isArray(t.points) || t.points.length<2) bad('points 至少两个折点');
          else t.points.forEach((p,j)=>{if (!xy(p)) bad('points['+j+'] 需要 [x,y]');});
        } else {
          if (!xy(t.at)) bad('at 需要 [x,y]');
          if (!positive(t.drill) || !positive(t.diameter) || t.diameter<=t.drill) bad('外径 diameter 须大于正孔径 drill');
        }
        added.push(t);
      }
      design.pcb[k]=[...fixed,...added];
    }
    if (routes!==undefined && !Array.isArray(routes?.tracks) && !Array.isArray(routes?.vias)) errors.push('需要 tracks 或 vias 数组');
    if (errors.length) throw new InputError(errors.join('\n'));
    design.pcb.mode='routed';
    writeProvenance(design,design.pcb.tracks.map(()=>'model'),design.pcb.vias.map(()=>'model'));
    const candidates=[];
    if (routes) candidates.push({design:structuredClone(design),goal:'AI 走线'});
    if (tool) {
      const r=await routeVariants(design,geometry,{variants:variants||1,concurrency,plan,stitch:true,
        floorplan:design.meta.wishboard.floorplan,context:'standalone'});
      for (const [i,d] of (r.allVariants?.map(x=>x.result.design) || [r.design]).entries())
        candidates.push({design:d,goal:(routes?'AI + ':'')+'工具布线 '+(i+1)});
    }
    for (const {design:d,goal} of candidates) {
      const metrics=measureRouting(d,geometry,{includeCongestion:false});
      let id='v0';
      if (!review) {
        review=initReviewFromRouted({reviewDir:dir,designObj:d,geometryObj:geometry,v0Metrics:metrics,planDoc:plan}).review;
      } else {
        id='v'+review.nextTrySeq++;
        const from=review.current;
        const unconnected=metrics.connectivity.unconnected.length,drcErrors=metrics.drc.errors;
        const meta={id,from,goal,kind:'candidate',routesHash:routesHash(d),boardHash:boardHash(d),
          ok:!unconnected&&!drcErrors,unconnected,drcErrors};
        const files=saveVersionSnapshot(dir,id,{design:d,metrics,geometry,meta,planDoc:plan});
        review.versions[id]={...meta,...files,summary:summarizeMetricsShort(metrics)};
        review.history.push({type:'candidate',version:id,goal,at:new Date().toISOString()});
      }
      if (id==='v0') {
        const file=path.join(dir,id,'meta.json');
        writeJson(file,{...readJson(file),goal});
      }
      review.versions[id].goal=goal;
      review.aiChoice=true;
      saveReviewState(dir,review);
    }
    const comparison=[];
    for (const [id,v] of Object.entries(review.versions)) {
      const m=loadVersionMetrics(dir,id), d=loadVersionDesign(dir,id), g=loadVersionGeometry(dir,id);
      const target=path.join(dir,id,'board');
      if (!fs.existsSync(target+'.svg') || (png && !fs.existsSync(target+'.png')))
        writePreviewFiles(renderRouteSvg({design:d,geometry:g,metrics:m,hotspots:{},title:id+' 整板'}),target,{png});
      comparison.push({id,来源:v.goal,布通:m.connectivity.ratio,间距错误:m.drc.errors,非地过孔:m.vias.nonGnd,
        线长mil:Math.round(m.length.total_mil),转弯:m.bends.total,整板图:target+(fs.existsSync(target+'.png')?'.png':'.svg')});
      if (m.drc.errors) {
        const {runDrcLite}=await import('../drc-lite/check.js');
        for (const e of runDrcLite(d,g).errors) errors.push(id+' '+[e.a,e.b,e.at,e.text].join(' '));
      }
    }
    const table=[Object.keys(comparison[0]).join(' | '),...comparison.map(row=>Object.values(row).join(' | ')),
      ...errors,'请看整板图，执行 wish route review pick <版本> --dir "'+dir+'" --reason "选择理由"'];
    return {ok:true,review,comparison,errors,text:table.join('\n')};
  });
}

function summarizeMetricsShort(m) {
  const p1 = (m.planes || []).find((p) => p.layer === 1) || {};
  const p2 = (m.planes || []).find((p) => p.layer === 2) || {};
  const sz = (m.bends.smallSteps || 0) + (m.bends.zigzags || 0);
  const l1Live = p1.liveShare != null ? `${(p1.liveShare * 100).toFixed(1)}%` : '—';
  const l2Max = p2.maxShare != null ? `${(p2.maxShare * 100).toFixed(1)}%` : '—';
  return `布通 ${m.connectivity.ratio}、DRC ${m.drc.errors}、非地过孔 ${m.vias.nonGnd}、短跳线 ${m.shortJumpers.count}、线长 ${Math.round(m.length.nonGnd_mil)} mil、弯 ${m.bends.total}(台阶+锯齿${sz})、电源穿脚 ${m.powerPins?.count ?? "未知"}、斜线超长 ${m.diagonals.excess_mil ?? "未知"} mil、顶层接地 ${l1Live}(死铜${p1.deadCount ?? 0})、底层最大 ${l2Max}(死铜${p2.deadCount ?? 0})${innerPlaneText(m)}`;
}

function saveVersionSnapshot(reviewDir, verId, { design, metrics, meta, geometry = null, editsDoc = null, planDoc = null }) {
  const dir = versionDir(reviewDir, verId);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'design.json'), design);
  if (geometry) writeJson(path.join(dir, 'geometry.json'), geometry);
  writeJson(path.join(dir, 'metrics.json'), metrics);
  let editsFile = null;
  let planFile = null;
  if (editsDoc) {
    editsFile = `${verId}/edits.json`;
    writeJson(path.join(dir, 'edits.json'), editsDoc);
  }
  if (planDoc) {
    planFile = `${verId}/plan.json`;
    writeJson(path.join(dir, 'plan.json'), planDoc);
  }
  const fullMeta = { ...meta, editsFile, planFile };
  writeJson(path.join(dir, 'meta.json'), fullMeta);
  return { editsFile, planFile };
}

// 调用方持有 review.json 锁。只在显式保存时计算整板指标，最后原子发布版本索引。
export function saveManualVersion(dir, head, { design, geometry, info, repair }) {
  const review = loadReviewState(dir);
  const from = review.current;
  if (review.done) throw new InputError('复查已经结束');
  if (from !== head.base || !head.cursor || manualHead(dir, review)?.revision !== head.revision) throw new InputError('草稿已更新，请刷新');
  if (info.errors.length) throw new InputError(info.errors[0].text);
  const before = loadVersionMetrics(dir, from);
  const metrics = measureRouting(design, geometry, { includeCongestion: false });
  if (metrics.drc.errors) throw new InputError('还有间距错误，不能保存');
  const cmp = compareRouting(before, metrics);
  const base = compareRouting(loadVersionMetrics(dir, review.baseVersion || 'v0'), metrics);
  const id = 'v' + review.nextTrySeq++;
  const unconnected = metrics.connectivity.unconnected.length;
  const goal = '用户手动修改' + (unconnected ? '（未布完）' : '');
  const meta = { id, kind: 'manual', from, goal, routesHash: routesHash(design), boardHash: boardHash(design),
    ok: !unconnected, unconnected, drcErrors: 0, vsFrom: compactCompare(cmp), vsBase: compactCompare(base) };
  if (unconnected && repair) meta.repair = repair;
  const plan = review.versions[from].planFile;
  const files = saveVersionSnapshot(dir, id, { design, metrics, meta, planDoc: plan ? readJson(path.join(dir, plan)) : null,
    geometry: JSON.stringify(geometry) === JSON.stringify(readJson(path.join(dir, 'geometry.json'))) ? null : geometry });
  review.versions[id] = { ...meta, ...files, summary: summarizeMetricsShort(metrics) };
  review.history.push({ type: 'manual', at: new Date().toISOString(), version: id, from, goal, consumedRound: false });
  review.current = id;
  review.currentPickReason = goal;
  review.currentWorseNotice = base.verdict === 'worse' ? describeWorseItems(base) : null;
  review.nonBetterStreak = 0;
  review.savedDraft = head.revision;
  saveReviewState(dir, review);
  const worse = cmp.tiers.some(t => t.items.some(i => !i.referenceOnly && i.status === 'worse'));
  return id + ' · ' + goal + '：过孔 ' + before.vias.total + ' → ' + metrics.vias.total + ' 个，线长 ' +
    Math.round(before.length.total_mil) + ' → ' + Math.round(metrics.length.total_mil) + ' mil。' + (worse ? '变差：' + describeWorseItems(cmp) : '');
}

function compactCompare(cmp) {
  if (!cmp) return null;
  return {
    verdict: cmp.verdict,
    verdict_cn: cmp.verdict_cn,
    decidedByTier: cmp.decidedByTier,
    decidedByName: cmp.decidedByName
  };
}

/** 计算两个设计之间变动走线/过孔的包围框（用于 --plan 试改前后放大图）。 */
function diffZoomRect(beforeDesign, afterDesign, onlySpec, onlyTargetNets) {
  if (onlySpec) {
    try {
      const reg = parseRegion(onlySpec, afterDesign.board);
      if (reg && reg.rect) return G.expandRect(reg.rect, 40);
    } catch { /* 不是区域写法，按网络处理 */ }
  }
  const rects = [];
  const netSet = onlyTargetNets && onlyTargetNets.length ? new Set(onlyTargetNets) : null;
  if (netSet) {
    for (const d of [beforeDesign, afterDesign]) {
      for (const t of (d.pcb && d.pcb.tracks) || []) {
        if (!netSet.has(t.net) || !t.points || !t.points.length) continue;
        rects.push(G.rectOfPoints(t.points));
      }
      for (const v of (d.pcb && d.pcb.vias) || []) {
        if (!netSet.has(v.net) || !Array.isArray(v.at)) continue;
        rects.push({ x1: v.at[0] - 30, y1: v.at[1] - 30, x2: v.at[0] + 30, y2: v.at[1] + 30 });
      }
    }
  }
  if (!rects.length) return null;
  const u = G.expandRect(G.unionRect(rects), 60);
  const W = afterDesign.board.width;
  const H = afterDesign.board.height;
  // 若包围框已覆盖超过 75% 板面，直接出整板对比图更清晰
  if ((u.x2 - u.x1) * (u.y2 - u.y1) >= W * H * 0.75) return null;
  return { x1: Math.max(0, u.x1), y1: Math.max(0, u.y1), x2: Math.min(W, u.x2), y2: Math.min(H, u.y2) };
}

function safeZoomTag(zoom) {
  return String(zoom || 'zoom').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'zoom';
}

function resolveDefaultMaxRounds(mode, level) {
  if (mode === 'pipeline' && level === 'L2') return REVIEW_DEFAULTS.l2MaxRounds;
  if (mode === 'pipeline' && level === 'L3') return REVIEW_DEFAULTS.l3MaxRounds;
  return REVIEW_DEFAULTS.standaloneMaxRounds;
}

// ---------------------------------------------------------------- review start

/**
 * 初始化复查目录（独立模式、流水线模式、考试模式 C 共用）。
 * @param {{
 *   dir?: string, work?: string, design?: string|object, geometry?: string|object,
 *   plan?: string|object|null, variants?: number, keep?: boolean, maxRounds?: number,
 *   stripTracks?: boolean, reset?: boolean, mode?: 'standalone'|'pipeline'|'exam',
 *   level?: string|null, inputHash?: string|null, examMeta?: object|null,
 *   alternativesPrebuilt?: Array<object>|null, variantReportPrebuilt?: object|null,
 *   concurrency?: number
 * }} opts
 */
export async function reviewStart(opts = {}) {
  const { reviewDir, workDir, isWork } = resolveReviewDir({ dir: opts.dir, work: opts.work });
  const reviewFile = path.join(reviewDir, 'review.json');
  if (fs.existsSync(reviewFile) && !opts.reset) {
    throw new InputError(`复查目录 ${displayPath(reviewDir)} 已经存在 review.json：请换一个新目录，或直接在该目录继续 review show / try`);
  }

  let mode = opts.mode || (isWork ? 'pipeline' : 'standalone');
  let level = opts.level || null;
  let designObj = null;
  let geometryObj = null;
  let planDoc = null;
  let designLabel = null;
  let geometryLabel = null;
  let planLabel = null;
  let keep = !!opts.keep;
  let variants = opts.variants;
  let inputHash = opts.inputHash || null;

  if (isWork) {
    const stateFile = path.join(workDir, 'state.json');
    if (!fs.existsSync(stateFile)) throw new InputError(`${displayPath(workDir)} 不是 WishBoard 流水线目录（缺少 state.json）`);
    const st = readJson(stateFile);
    level = level || st.level;
    const dFile = path.join(workDir, 'design.json');
    const gFile = path.join(workDir, 'geometry.json');
    if (!fs.existsSync(dFile) || !fs.existsSync(gFile)) {
      throw new InputError(`${displayPath(workDir)} 缺少 design.json 或 geometry.json：请先运行 wish check --work ${displayPath(workDir)} 完成布线`);
    }
    designObj = typeof opts.design === 'object' && opts.design ? opts.design : loadDesign(dFile);
    geometryObj = typeof opts.geometry === 'object' && opts.geometry ? opts.geometry : loadGeometry(gFile);
    designLabel = displayPath(dFile);
    geometryLabel = displayPath(gFile);
    const pFile = path.join(workDir, 'route-plan.json');
    if (opts.plan) {
      planDoc = typeof opts.plan === 'object' ? opts.plan : readJson(path.resolve(opts.plan));
      planLabel = typeof opts.plan === 'string' ? displayPath(path.resolve(opts.plan)) : 'inline';
    } else if (fs.existsSync(pFile)) {
      planDoc = readJson(pFile);
      planLabel = displayPath(pFile);
    }
    // 流水线中 design.json 已由第 7 步布好，默认直接拿它当 v0（除非明确要求重布）
    if (opts.keep === undefined) keep = true;
    if (variants === undefined) variants = level === 'L1' ? 1 : resolveDefaultMultiVariants();
    if (!inputHash) {
      const { computeWorkInputHash } = await import('../pipeline/impl/route.js');
      inputHash = computeWorkInputHash(workDir, { level, planDoc, variants });
    }
    // 若第 7 步多方案布线存了匹配当前设计的备选版，自动带入复查目录
    const altCacheFile = path.join(workDir, 'reports', 'route-alternatives.json');
    if (!opts.alternativesPrebuilt && fs.existsSync(altCacheFile)) {
      try {
        const cached = readJson(altCacheFile);
        if (cached && cached.routesHash === routesHash(designObj)) {
          opts = {
            ...opts,
            alternativesPrebuilt: cached.alternatives || [],
            variantReportPrebuilt: cached.variantsReport || null
          };
        }
      } catch { /* 忽略损坏缓存 */ }
    }
  } else {
    if (!opts.design || !opts.geometry) {
      throw new InputError('wish route review start 需要 --design <d.json> --geometry <g.json> --dir <新目录>');
    }
    designObj = typeof opts.design === 'object' ? opts.design : loadDesign(opts.design);
    geometryObj = typeof opts.geometry === 'object' ? opts.geometry : loadGeometry(opts.geometry);
    designLabel = typeof opts.design === 'string' ? displayPath(path.resolve(opts.design)) : 'inline';
    geometryLabel = typeof opts.geometry === 'string' ? displayPath(path.resolve(opts.geometry)) : 'inline';
    if (opts.plan) {
      if (typeof opts.plan === 'object') {
        planDoc = opts.plan;
        planLabel = 'inline';
      } else {
        try { planDoc = readJson(path.resolve(opts.plan)); }
        catch (e) { throw new InputError(`读不到或无法解析 --plan 文件 ${opts.plan}：${e.message}`); }
        planLabel = displayPath(path.resolve(opts.plan));
      }
    }
    variants = normalizeVariantCount(variants, 1);
  }

  const defaultMax = resolveDefaultMaxRounds(mode, level);
  const maxRounds = opts.maxRounds !== undefined && opts.maxRounds !== null
    ? Number(opts.maxRounds)
    : defaultMax;
  if (mode==='pipeline' && (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 50)) {
    throw new InputError(`--max-rounds 要是 1～50 之间的整数，收到 ${opts.maxRounds}`);
  }

  // 若目录已存在且允许 reset（如考试 C 改摆放后重新 start / 流水线重布），清掉旧版本目录
  if (fs.existsSync(reviewDir) && opts.reset) {
    guardDraft(reviewDir);
    fs.rmSync(reviewDir, { recursive: true, force: true });
  }
  fs.mkdirSync(reviewDir, { recursive: true });
  writeJson(path.join(reviewDir, 'geometry.json'), geometryObj);
  if (planDoc) writeJson(path.join(reviewDir, 'base-plan.json'), planDoc);

  let v0Design;
  let v0Metrics;
  let v0VariantId = keep ? 'kept' : 'default';
  let alternatives = [];
  let variantsReport = opts.variantReportPrebuilt || null;

  if (keep) {
    v0Design = JSON.parse(JSON.stringify(designObj));
    v0Metrics = measureRouting(v0Design, geometryObj, { includeCongestion: false });
    if (Array.isArray(opts.alternativesPrebuilt)) alternatives = opts.alternativesPrebuilt;
  } else {
    const wb = designObj.meta && designObj.meta.wishboard;
    const routed = await routeVariants(designObj, geometryObj, {
      variants: normalizeVariantCount(variants, 1),
      concurrency: opts.concurrency,
      plan: planDoc,
      stripTracks: !!opts.stripTracks,
      stitch: true,
      floorplan: wb && wb.floorplan && wb.floorplan.blocks ? wb.floorplan : null,
      context: 'standalone'
    });
    v0Design = routed.design;
    v0Metrics = routed.metrics || measureRouting(v0Design, geometryObj, { includeCongestion: false });
    alternatives = routed.alternatives || [];
    variantsReport = routed.report && routed.report.variants ? routed.report.variants : null;
    if (variantsReport) v0VariantId = variantsReport.winnerId;
  }

  return initReviewFromRouted({
    reviewDir,
    mode,
    level,
    maxRounds,
    designObj: v0Design,
    geometryObj,
    planDoc,
    designLabel,
    geometryLabel,
    planLabel,
    variants: normalizeVariantCount(variants, 1),
    keep,
    inputHash,
    examMeta: opts.examMeta || null,
    v0Metrics,
    v0VariantId,
    alternatives,
    variantsReport
  });
}

/** 同步地从已布好的设计初始化复查目录（供 reviewStart、流水线第 7 步 L3 与考试方式 C 共用）。 */
export function initReviewFromRouted({
  reviewDir,
  mode = 'standalone',
  level = null,
  maxRounds = null,
  designObj,
  geometryObj,
  planDoc = null,
  designLabel = 'inline',
  geometryLabel = 'inline',
  planLabel = null,
  variants = 1,
  keep = true,
  inputHash = null,
  examMeta = null,
  v0Metrics = null,
  v0VariantId = 'default',
  alternatives = [],
  variantsReport = null,
  reset = false
}) {
  const defaultMax = resolveDefaultMaxRounds(mode, level);
  const resolvedMax = maxRounds !== undefined && maxRounds !== null ? Number(maxRounds) : defaultMax;
  if (fs.existsSync(reviewDir) && reset) {
    guardDraft(reviewDir);
    fs.rmSync(reviewDir, { recursive: true, force: true });
  }
  fs.mkdirSync(reviewDir, { recursive: true });
  writeJson(path.join(reviewDir, 'geometry.json'), geometryObj);
  if (planDoc) writeJson(path.join(reviewDir, 'base-plan.json'), planDoc);

  const v0Design = JSON.parse(JSON.stringify(designObj));
  const metrics0 = v0Metrics || measureRouting(v0Design, geometryObj, { includeCongestion: false });
  const v0Hash = routesHash(v0Design);
  saveVersionSnapshot(reviewDir, 'v0', {
    design: v0Design,
    metrics: metrics0,
    planDoc,
    meta: {
      id: 'v0',
      kind: 'base',
      from: null,
      goal: keep ? '已有布线结果（--keep）' : (variantsReport ? `多方案布线选中 #${variantsReport.winnerIndex + 1} ${variantsReport.winnerId}` : '默认布线结果'),
      variantId: v0VariantId,
      routesHash: v0Hash
    }
  });

  const versions = {
    v0: {
      id: 'v0',
      kind: 'base',
      from: null,
      goal: keep ? '已有布线结果（--keep）' : (variantsReport ? `多方案选中 ${variantsReport.winnerId}` : '默认布线结果'),
      variantId: v0VariantId,
      routesHash: v0Hash, boardHash: boardHash(designObj),
      ok: metrics0.drc.errors === 0 && metrics0.connectivity.unconnected.length === 0,
      drcErrors: metrics0.drc.errors,
      unconnected: metrics0.connectivity.unconnected.length,
      vsBase: null,
      vsFrom: null,
      editsFile: null,
      planFile: planDoc ? 'v0/plan.json' : null,
      summary: summarizeMetricsShort(metrics0)
    }
  };

  const altIds = [];
  for (let i = 0; i < Math.min(2, (alternatives || []).length); i += 1) {
    const alt = alternatives[i];
    const altId = `alt${i + 1}`;
    const altMetrics = alt.metrics || measureRouting(alt.design, geometryObj, { includeCongestion: false });
    const altHash = alt.routesHash || routesHash(alt.design);
    const vsBase = alt.vsWinner || compareRouting(metrics0, altMetrics);
    saveVersionSnapshot(reviewDir, altId, {
      design: alt.design,
      metrics: altMetrics,
      planDoc,
      meta: {
        id: altId,
        kind: 'alternative',
        from: 'v0',
        goal: `多方案备选 #${alt.index + 1} ${alt.id}（${alt.name || ''}）`,
        variantId: alt.id,
        variantIndex: alt.index,
        routesHash: altHash,
        vsBase: compactCompare(vsBase)
      }
    });
    versions[altId] = {
      id: altId,
      kind: 'alternative',
      from: 'v0',
      goal: `备选版 #${alt.index + 1} ${alt.id}`,
      variantId: alt.id,
      variantName: alt.name || alt.id,
      routesHash: altHash, boardHash: boardHash(alt.design),
      ok: altMetrics.drc.errors === 0 && altMetrics.connectivity.unconnected.length === 0,
      drcErrors: altMetrics.drc.errors,
      unconnected: altMetrics.connectivity.unconnected.length,
      vsBase: compactCompare(vsBase),
      vsFrom: compactCompare(vsBase),
      editsFile: null,
      planFile: planDoc ? `${altId}/plan.json` : null,
      summary: summarizeMetricsShort(altMetrics)
    };
    altIds.push(altId);
  }

  const nowIso = new Date().toISOString();
  const review = {
    schema: 'wishboard-route-review/1',
    mode,
    level,
    created_at: nowIso,
    updated_at: nowIso,
    maxRounds: mode==='pipeline'?resolvedMax:null,
    maxRoundsNote: REVIEW_DEFAULTS.maxRoundsNote,
    roundsUsed: 0,
    nextTrySeq: 1,
    nonBetterStreak: 0,
    current: 'v0',
    baseVersion: 'v0',
    currentPickReason: null,
    currentWorseNotice: null,
    shown: false,
    done: false,
    doneReason: null,
    finalVersion: null,
    finalWorseNotice: null,
    input: {
      design: designLabel,
      geometry: geometryLabel,
      plan: planLabel,
      variants: normalizeVariantCount(variants, 1),
      keep,
      routerVersion: ROUTER_VERSION,
      inputHash
    },
    ...(examMeta ? { exam: examMeta } : {}),
    variantsSummary: variantsReport,
    alternatives: altIds,
    versions,
    history: [
      {
        type: 'start',
        at: nowIso,
        base: 'v0',
        routesHash: v0Hash,
        variants: normalizeVariantCount(variants, 1),
        keep,
        alternatives: altIds
      }
    ]
  };
  saveReviewState(reviewDir, review);

  return {
    ok: true,
    reviewDir,
    review,
    v0Metrics: metrics0,
    variantsReport
  };
}

export function placementHint(m, remaining) {
  if (!m || !((m.connectivity.total && m.vias.nonGnd / m.connectivity.total > 0.5) || m.shortJumpers.count >= 5)) return '';
  return `过孔或跳线偏多，通常与摆放有关；改摆放后还可以重新 start ${remaining == null ? '（不限次数）' : `${remaining} 次`}`;
}

// 不让提示挤掉受行数限制的检查证据。
function reviewText(lines, enabled) {
  return lines.join('\n') + (enabled ? `  ${routeHint}` : '');
}

export function formatReviewStart(res, enabled = false) {
  const { review, reviewDir } = res;
  const v0 = review.versions.v0;
  const L = [];
  L.push(`已初始化复查目录：${displayPath(reviewDir)}（当前版 v0，routesHash ${v0.routesHash}，${review.maxRounds?'轮数上限 '+review.maxRounds+' 轮':'不限轮数'}）`);
  L.push(`  v0：${v0.summary}`);
  const hint = placementHint(res.v0Metrics, review.exam ? Math.max(0, 3 - review.exam.startCount) : null);
  if (hint) L.push(hint);
  if (review.variantsSummary && review.variantsSummary.count > 1) {
    const vs = review.variantsSummary;
    L.push(`  多方案：共 ${vs.count} 个方案（耗时 ${(vs.wall_ms / 1000).toFixed(1)} s），选中 #${vs.winnerIndex + 1} ${vs.winnerId}（${vs.winnerName}）`);
  }
  if (review.alternatives.length) {
    for (const id of review.alternatives) {
      const a = review.versions[id];
      L.push(`  备选 ${id}（${a.variantId}）：${a.summary}`);
    }
  }
  L.push(`下一步：运行 ${reviewHintCmd(review, reviewDir, 'show')} 查看预览图与热点清单。`);
  return reviewText(L, enabled);
}

// ---------------------------------------------------------------- review show

/**
 * 查看当前版（或指定版本）的图与精简清单（输出严格 ≤ 60 行）。
 */
export function reviewShow(opts = {}) {
  const { reviewDir } = resolveReviewDir({ dir: opts.dir, work: opts.work });
  const review = loadReviewState(reviewDir);
  const verId = opts.version || review.current;
  if (!Object.hasOwn(review.versions, verId)) {
    throw new InputError(`复查目录里没有版本 ${verId}，可选：${Object.keys(review.versions).join(', ')}`);
  }
  const geometry = loadVersionGeometry(reviewDir, verId);
  const design = loadVersionDesign(reviewDir, verId);
  const rawMetrics = loadVersionMetrics(reviewDir, verId);
  const hasFull = rawMetrics?.powerPins
    && Array.isArray(rawMetrics.shortJumpers && rawMetrics.shortJumpers.list)
    && Array.isArray(rawMetrics.bends && rawMetrics.bends.list)
    && Array.isArray(rawMetrics.diagonals && rawMetrics.diagonals.tooLong);
  const metrics = hasFull ? rawMetrics : measureRouting(design, geometry, { includeCongestion: false });
  const baseMetrics = verId === (review.baseVersion || 'v0') ? metrics : loadVersionMetrics(reviewDir, review.baseVersion || 'v0');
  const cmpBase = verId === (review.baseVersion || 'v0') ? null : compareRouting(baseMetrics, metrics);
  const hotspots = findHotspots(design, geometry, { top: 8, perKind: 3, metrics, ...(review.versions[verId].request ? { verifyBends: false } : {}) });
  const png = !opts.noPng;
  const vDir = versionDir(reviewDir, verId);

  let preview;
  let inv = null;
  let invPath = null;
  if (opts.zoom) {
    const tag = safeZoomTag(opts.zoom);
    const svgRes = renderRouteSvg({
      design,
      geometry,
      hotspots,
      metrics,
      zoom: opts.zoom,
      congestion: !!opts.congestion,
      title: `${verId} 局部放大 ${opts.zoom}`
    });
    preview = writePreviewFiles(svgRes, path.join(vDir, `zoom-${tag}`), { png });
    inv = regionInventory(design, geometry, opts.zoom);
    invPath = path.join(vDir, `zoom-${tag}-inventory.txt`);
    fs.writeFileSync(invPath, `${formatRegionInventory(inv)}\n`, 'utf8');
  } else {
    const svgRes = renderRouteSvg({
      design,
      geometry,
      hotspots,
      metrics,
      congestion: !!opts.congestion,
      title: `${verId} 整板（当前 ${review.current}）`
    });
    preview = writePreviewFiles(svgRes, path.join(vDir, 'board'), { png });
  }

  review.shown = true;
  review.history.push({
    type: 'show',
    at: new Date().toISOString(),
    version: verId,
    zoom: opts.zoom || null,
    svgPath: path.relative(reviewDir, preview.svgPath),
    pngPath: preview.pngPath ? path.relative(reviewDir, preview.pngPath) : null
  });
  saveReviewState(reviewDir, review);

  return {
    ok: true,
    reviewDir,
    review,
    version: verId,
    routesHash: review.versions[verId].routesHash,
    metrics,
    baseMetrics,
    cmpBase,
    hotspots,
    preview,
    zoom: opts.zoom || null,
    inventory: inv,
    inventoryPath: invPath
  };
}

function padHint(review, metrics) {
  if (!metrics.drc.byCode?.['DL-03']) return;
  const why = 'DL-03 是焊盘间距不足，改线不能解决。';
  if (review.mode === 'pipeline') return why + '流水线板请回到第 5 步调整摆放。';
  const cmd = review.mode === 'exam'
    ? '从仓库按 ui wait 给出的目录参数用 route review try（考场脚本不支持挪动）'
    : '用 route review try --dir <复查目录>';
  return why + `可请用户在看板上挪开器件，或领取用户消息后${cmd} 加 --request rN --issue N --moves <文件> 送审，不能无请求自行挪动。`;
}

/** 格式化 show 输出：严格保证 ≤ 60 行（任务 04e 第 4.3 节）。 */
export function formatReviewShow(res, enabled = false) {
  const { review, version, routesHash: rHash, metrics, baseMetrics, cmpBase, hotspots, preview, zoom, inventory, inventoryPath } = res;
  const rem = review.maxRounds ? Math.max(0, review.maxRounds - review.roundsUsed) : '不限';
  const L = [];

  L.push(`复查状态：查看 ${version}（当前采用 ${review.current}，routesHash ${rHash}）| 轮数 ${review.roundsUsed}${review.maxRounds?'/'+review.maxRounds:''}（剩余 ${rem}）`);
  if (review.currentWorseNotice && version === review.current) {
    L.push(`⚠ ${review.currentWorseNotice}`);
  }
  const imgLine = `${zoom ? `局部放大(${zoom})` : '整板预览'}：${preview.pngPath ? `${displayPath(preview.pngPath)} | ` : `(${preview.pngNote}) | `}${displayPath(preview.svgPath)}${inventoryPath ? ` | 清单 ${displayPath(inventoryPath)}` : ''}`;
  L.push(imgLine);

  // 主要指标（与 v0 对照）
  const p1 = (metrics.planes || []).find((p) => p.layer === 1) || {};
  const p2 = (metrics.planes || []).find((p) => p.layer === 2) || {};
  const b1 = (baseMetrics.planes || []).find((p) => p.layer === 1) || {};
  const b2 = (baseMetrics.planes || []).find((p) => p.layer === 2) || {};
  const pair = (a, b, fmt = (x) => String(x)) => (version === 'v0' || fmt(a) === fmt(b) ? fmt(b) : `${fmt(a)}→${fmt(b)}`);
  const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
  const szA = (baseMetrics.bends.smallSteps || 0) + (baseMetrics.bends.zigzags || 0);
  const szB = (metrics.bends.smallSteps || 0) + (metrics.bends.zigzags || 0);

  L.push(`指标对照（vs v0：${cmpBase ? cmpBase.verdict_cn : '本版即 v0'}）：`);
  L.push(`  第1级：布通 ${pair(baseMetrics.connectivity.ratio, metrics.connectivity.ratio)} | DRC ${pair(baseMetrics.drc.errors, metrics.drc.errors)}`);
  const hint = padHint(review, metrics);
  if (hint) L.push(hint);
  L.push(`  第2级：电源穿脚 ${pair(baseMetrics.powerPins?.count ?? '—', metrics.powerPins.count)} | 敏感区异网 ${pair(baseMetrics.sensitiveZones.count, metrics.sensitiveZones.count)} | 顶层接地 ${pair(b1.liveShare, p1.liveShare, pct)}(参考死铜 ${pair(b1.deadCount ?? 0, p1.deadCount ?? 0)}块/${pair(b1.deadArea_mil2 ?? 0, p1.deadArea_mil2 ?? 0)}mil²) | 底层最大 ${pair(b2.maxShare, p2.maxShare, pct)}(岛 ${pair(b2.islands ?? 0, p2.islands ?? 0)},死铜 ${pair(b2.deadCount ?? 0, p2.deadCount ?? 0)})`);
  L.push(`  第3级：短跳线 ${pair(baseMetrics.shortJumpers.count, metrics.shortJumpers.count)} | 斜线超出 ${pair(baseMetrics.diagonals.excess_mil, metrics.diagonals.excess_mil)} mil`);
  L.push(`  第4级：非地过孔 ${pair(baseMetrics.vias.nonGnd, metrics.vias.nonGnd)} | 非地线长 ${pair(Math.round(baseMetrics.length.nonGnd_mil), Math.round(metrics.length.nonGnd_mil))} mil | 弯 ${pair(baseMetrics.bends.total, metrics.bends.total)}(台阶+锯齿 ${pair(szA, szB)})${innerPlaneText(metrics)}`);

  // 备选版一行概要
  if (review.alternatives && review.alternatives.length) {
    for (const id of review.alternatives) {
      const a = review.versions[id];
      if (!a) continue;
      L.push(`备选 ${id}（${a.variantId}${id === review.current ? '，当前' : ''}）：${a.summary}`);
    }
  }
  if (!review.done && review.nonBetterStreak >= 2) {
    L.push(`提示：已连续 ${review.nonBetterStreak} 轮没有变好，可以考虑结束（${reviewHintCmd(review, res.reviewDir, 'done --reason "..."')}）。`);
  }

  // 最值得看的位置（最多 8 处）
  const shownList = (hotspots.hotspots || []).slice(0, 8);
  const byKindStr = Object.entries(hotspots.byKind || {})
    .map(([k, n]) => `${HOTSPOT_KINDS[k]?.label || k}(${k}) ${n}`)
    .join('、') || '无';
  L.push(`最值得看的位置（共 ${hotspots.total} 处，显示前 ${shownList.length} 处；分类：${byKindStr}）：`);
  if (!shownList.length) {
    L.push('  （未发现热点问题）');
  } else {
    for (const h of shownList) {
      const elems = h.elements.length ? h.elements.map((e) => `${e.id}(${e.net || '?'},L${e.layer || '双'})`).join('、') : (h.net || '—');
      const prob = h.problems.map((p) => `${p.title}:${p.metric}`).join('；');
      L.push(`  #${h.rank} [T${h.tier}] ${h.cell}(${h.at[0]},${h.at[1]}) ${elems} | ${prob}`);
      const pWithEdit = h.problems.find((p) => Array.isArray(p.suggestedEdits) && p.suggestedEdits.length);
      const pRej = h.problems.find((p) => p.verified === false && p.rejectReason);
      if (pWithEdit) {
        L.push(`      可照抄 edits：${JSON.stringify(pWithEdit.suggestedEdits)}`);
      } else if (pRej) {
        L.push(`      未给建议：简化后会${pRej.rejectReason}`);
      }
    }
  }

  // 若指定 --zoom，附区域元素一行汇总并指向完整清单
  if (inventory && L.length < 58) {
    L.push(`放大区 ${inventory.region}：走线 ${inventory.tracks.length} 条、过孔 ${inventory.vias.length} 个、焊盘 ${inventory.pads.length} 个（完整清单见 ${displayPath(inventoryPath)}）`);
    for (const t of inventory.tracks.slice(0, Math.max(0, 59 - L.length))) {
      L.push(`  ${t.id}(${t.net},L${t.layer},w${t.width},${t.source}): ${t.points.map((p) => `[${p[0]},${p[1]}]`).join('→')}`);
    }
  }

  if (L.length > 60) {
    const trimmed = L.slice(0, 59);
    trimmed.push('…（其余已截断，完整清单见对应文件或用 --zoom 查看局部）');
    return reviewText(trimmed, enabled);
  }
  return reviewText(L, enabled);
}

// ---------------------------------------------------------------- review try

/**
 * 试改一轮（--edits 或 --plan [--only]），自动判定采用规则，输出 ≤ 30 行。
 */
export async function reviewTry(opts = {}) {
  const { reviewDir } = resolveReviewDir(opts);
  if (!fs.existsSync(reviewDir)) loadReviewState(reviewDir);
  return locked(path.join(reviewDir, 'review.json'), () => {
    if (!opts.request) {
      if (opts.issue != null || opts.moves) throw new InputError('--moves 和 --issue 需要配合 --request 使用；请先领取用户在看板上发来的挪动请求，或请用户在看板上移动器件');
      guardDraft(reviewDir);
    }
    return runTry(opts);
  });
}

// review.json 的锁也保护每个问题独立的尝试次数。只有真正产生新版本的试改才计数：
// 读不了文件、路径不对、被规则拒绝的都不计，与普通 review try 被拒不计轮数一致。
async function requestTrial(opts, review, dir) {
  const { queue } = await import('../ui/events.js');
  const request = opts.request, issue = Number(opts.issue);
  const row = queue(path.join(opts.work || dir, 'ui')).list().find(r => r.id === request);
  if (!row || !['taken','reply','ask'].includes(row.status)) throw new InputError('消息不存在、尚未领取或用户已经决定');
  if (!row.issues.some(i => i.no === issue)) throw new InputError('请用 --issue 指定这条消息中的问题编号');
  review.requestAttempts ??= {};
  const key = request + ':' + issue;
  const prior = Object.values(review.versions).filter(v => v.request === request && v.issue < issue)
    .sort((a,b) => b.issue - a.issue || Number(b.id.slice(1)) - Number(a.id.slice(1)))[0];
  return { request, issue, key, start: prior?.id || row.board.version };
}

async function runTry(opts) {
  const { reviewDir } = resolveReviewDir({ dir: opts.dir, work: opts.work });
  const review = loadReviewState(reviewDir);
  if (review.done) {
    throw new InputError('本次复查已经结束（review done），不能再试改');
  }
  if (opts.moves && (opts.work || review.mode === 'pipeline')) throw new InputError('这块板的器件位置由流水线管理，需要回到第 5 步');
  const trial = opts.request ? await requestTrial(opts, review, reviewDir) : null;
  const binding = trial ? { request: trial.request, issue: trial.issue } : {};
  let moveDoc, moveReport;
  if (opts.moves) {
    if (opts.plan || opts.edits || opts.release) throw new InputError('--moves 不与 --plan、--edits、--release 合用');
    try { moveDoc = typeof opts.moves === 'string' ? readJson(path.resolve(opts.moves)) : opts.moves; }
    catch (e) { throw new InputError('无法读取 --moves：' + e.message); }
    if (typeof moveDoc?.reason !== 'string' || !moveDoc.reason.trim()) throw new InputError('--moves 必须写明 reason');
  }
  const board = path.dirname(reviewDir);
  const staged = path.basename(reviewDir)==='review' && fs.existsSync(path.join(board,'进度.json'));
  if (staged && !opts.edits && !opts.moves && !opts.plan) opts = {...opts,plan:boardPlan(board) || {version:1}};
  const goal = String(opts.goal || moveDoc?.reason || (trial ? `${trial.request} 问题 ${trial.issue}` : '')).trim();
  function reminder(improved) {
    const counters=review.streaks ??= {};
    const key=trial?.key ?? 'goal:'+goal;
    counters[key]=improved ? 0 : (counters[key]||0)+1;
    return counters[key]>=3 ? '连续 3 次没有改善，建议换思路，或把目前最好的结果交给用户看。' : null;
  }
  const cmdLabel = review.mode === 'exam' ? 'route review try' : 'wish route review try';
  if (!goal) throw new InputError(`${cmdLabel} 必须写明 --goal "<想改善什么>"`);
  if ((opts.edits && opts.plan) || (!opts.edits && !opts.plan && !moveDoc)) {
    throw new InputError(`${cmdLabel} 必须指定 --edits <e.json> 或 --plan <p.json>（二选一）`);
  }
  if (opts.only && !opts.plan) {
    throw new InputError('--only 只能配合 --plan 使用');
  }
  if (!trial && review.maxRounds!=null && review.roundsUsed >= review.maxRounds) {
    throw new InputError(`已达到轮数上限（${review.roundsUsed}${review.maxRounds?'/'+review.maxRounds:''} 轮），请用 ${reviewHintCmd(review, reviewDir, 'pick <vN> --reason "..."')} 选定版本后运行 ${reviewHintCmd(review, reviewDir, 'done --reason "..."')}`);
  }

  const fromId = opts.from || trial?.start || review.current;
  if (!trial && review.versions[fromId]?.request && fromId !== review.current) throw new InputError('用户提出的修改只能在网页上采用');
  if (!Object.hasOwn(review.versions, fromId)) {
    throw new InputError(`找不到出发版本 ${fromId}，可选：${Object.keys(review.versions).join(', ')}`);
  }

  const geometry = loadVersionGeometry(reviewDir, fromId);
  const fromDesign = loadVersionDesign(reviewDir, fromId);
  if (opts.expectedPlace && JSON.stringify(opts.expectedPlace)!==JSON.stringify(fromDesign.pcb.place)) {
    throw new InputError('摆放已变化，请先归档旧 review 目录，再重新 start');
  }
  const fromMetrics = loadVersionMetrics(reviewDir, fromId);
  const currentIdBefore = review.current;
  const currentMetrics = currentIdBefore === fromId ? fromMetrics : loadVersionMetrics(reviewDir, currentIdBefore);
  const baseMetrics = loadVersionMetrics(reviewDir, review.baseVersion || 'v0');
  const release = Array.isArray(opts.release) ? opts.release : (opts.release ? String(opts.release).split(',').map((s) => s.trim()).filter(Boolean) : []);
  const png = !opts.noPng;

  let newDesign = null;
  let newMetrics = null;
  let zoomRect = null;
  let editsDoc = null;
  let planDoc = null;
  let groundViasReport = null;
  let tooBroadWarning = null;
  let unmetPlan = [];
  let editResult = null;
  let routeReport = null;

  if (moveDoc) {
    const { tryMoves } = await import('../ui/pcb.js');
    try {
      const { design, ...counts } = await tryMoves(fromDesign, geometry, moveDoc.moves, review.versions[fromId].repair);
      newDesign = design;
      moveReport = { ...counts, moves: moveDoc.moves };
    } catch (e) { throw new InputError(e.message); }
    newMetrics = measureRouting(newDesign, geometry, { includeCongestion: false });
    zoomRect = G.expandRect(G.rectOfPoints(moveDoc.moves.flatMap(m => [fromDesign.pcb.place[m.ref], m.at])), 160);
  } else if (opts.edits) {
    if (typeof opts.edits === 'object') {
      editsDoc = opts.edits;
    } else {
      try { editsDoc = readJson(path.resolve(opts.edits)); }
      catch (e) { throw new InputError(`读不到或无法解析 --edits 文件 ${opts.edits}：${e.message}`); }
    }
    const er = editRoutes(fromDesign, geometry, editsDoc, {
      release,
      editsPath: opts.edits,
      allowPipeline: true,
      skipHotspots: true,
      metricsBefore: fromMetrics
    });
    editResult = er;
    if (!er.ok) {
      // 不合法的 edits：整组不执行，不消耗轮数，但记入 review.json（任务 04e 第 4.2 节）
      review.history.push({
        type: 'try_rejected',
        at: new Date().toISOString(),
        from: fromId,
        goal,
        editsFile: typeof opts.edits === 'string' ? displayPath(path.resolve(opts.edits)) : 'inline',
        consumedRound: false,
        suggestion: er.report.suggestion,
        failures: er.report.failures
      });
      const considerStopHint=reminder(false);
      saveReviewState(reviewDir, review);
      return {
        ok: false,
        considerStopHint,
        rejected: true,
        padHint: padHint(review, fromMetrics),
        consumedRound: false,
        reviewDir,
        review,
        from: fromId,
        goal,
        suggestion: er.report.suggestion,
        failures: er.report.failures,
        groundVias: er.report.groundVias || null
      };
    }
    newDesign = er.design;
    newMetrics = er.metricsAfter;
    zoomRect = er.zoomRect;
    groundViasReport = er.report.groundVias || null;
  } else {
    if (typeof opts.plan === 'object') {
      planDoc = opts.plan;
    } else {
      try { planDoc = readJson(path.resolve(opts.plan)); }
      catch (e) { throw new InputError(`读不到或无法解析 --plan 文件 ${opts.plan}：${e.message}`); }
    }
    if (staged) {
      planDoc = boardPlan(board,planDoc);
      if (fromDesign.meta?.wishboard?.trunks) fromDesign.meta.wishboard.trunks = boardTrunks(board);
    }
    const pchk = checkRoutePlan(planDoc, fromDesign, geometry);
    if (!pchk.validInput) {
      review.history.push({
        type: 'try_rejected',
        at: new Date().toISOString(),
        from: fromId,
        goal,
        planFile: typeof opts.plan === 'string' ? displayPath(path.resolve(opts.plan)) : 'inline',
        only: opts.only || null,
        consumedRound: false,
        errors: pchk.errors
      });
      const considerStopHint=reminder(false);
      saveReviewState(reviewDir, review);
      return {
        ok: false,
        considerStopHint,
        rejected: true,
        padHint: padHint(review, fromMetrics),
        consumedRound: false,
        reviewDir,
        review,
        from: fromId,
        goal,
        failures: [{ opIndex: 0, op: 'plan', reason: goal, errors: pchk.errors.map((e) => ({ kind: e.code, text: e.message })) }]
      };
    }
    const wb = fromDesign.meta && fromDesign.meta.wishboard;
    const r = routeDesign(fromDesign, geometry, {
      plan: planDoc,
      only: opts.only || null,
      release,
      stitch: true,
      floorplan: wb && wb.floorplan && wb.floorplan.blocks ? wb.floorplan : null,
      context: 'standalone'
    });
    routeReport = r.report;
    if (routeReport.localReroute?.rolledBack) {
      const failures = [{ op: '局部重布', errors: routeReport.notes.map(text => ({ text })) }];
      review.history.push({ type: 'try_rejected', at: new Date().toISOString(), from: fromId, goal, consumedRound: false, failures });
      saveReviewState(reviewDir, review);
      return { ok: false, rejected: true, padHint: padHint(review, fromMetrics), consumedRound: false, reviewDir, review, from: fromId, goal, failures, routeReport };
    }
    newDesign = r.design;
    newMetrics = measureRouting(newDesign, geometry, { includeCongestion: false });
    if (r.report.localReroute && r.report.localReroute.tooBroadWarning) {
      tooBroadWarning = r.report.localReroute.tooBroadWarning;
    }
    if (r.report.plan && Array.isArray(r.report.plan.unmet)) {
      unmetPlan = r.report.plan.unmet;
    }
    const touchedNets = r.report.localReroute
      ? [...(r.report.localReroute.targetNets || []), ...(r.report.localReroute.pushedNets || [])]
      : [];
    zoomRect = diffZoomRect(fromDesign, newDesign, opts.only || null, touchedNets);
  }

  const verId = `v${review.nextTrySeq}`;
  review.nextTrySeq += 1;
  if (!trial) review.roundsUsed += 1;
  else review.requestAttempts[trial.key] = (review.requestAttempts[trial.key] || 0) + 1;

  const cmpFrom = compareRouting(fromMetrics, newMetrics);
  const cmpCurrent = fromId === currentIdBefore ? cmpFrom : compareRouting(currentMetrics, newMetrics);
  const cmpBase = compareRouting(baseMetrics, newMetrics);
  const newHash = routesHash(newDesign);
  const fullyLegal = newMetrics.drc.errors === 0 && newMetrics.connectivity.unconnected.length === 0;

  // 自动采用规则（第 4.2 节）：相对当前版“更好”，并且相对 v0 不是“更差”，自动成为当前版
  const autoAdopted = !review.aiChoice && !staged && !trial && cmpCurrent.verdict === 'better' && cmpBase.verdict !== 'worse';
  if (autoAdopted) {
    review.current = verId;
    review.currentPickReason = null;
    review.currentWorseNotice = null;
    review.nonBetterStreak = 0;
  } else if (!trial) {
    review.nonBetterStreak = (review.nonBetterStreak || 0) + 1;
  }
  const considerStopHint = reminder(cmpFrom.verdict==='better');

  // 若这次是 --edits 继承出发版本的规划路径，方便 done 时同步 route-plan.json
  const effectivePlan = planDoc || (review.versions[fromId].planFile ? readJson(path.join(reviewDir, review.versions[fromId].planFile)) : null);

  const saved = saveVersionSnapshot(reviewDir, verId, {
    design: newDesign,
    geometry: plain(path.join(reviewDir, fromId, 'geometry.json')) ? geometry : null,
    metrics: newMetrics,
    editsDoc,
    planDoc: effectivePlan,
    meta: {
      id: verId,
      kind: 'try',
      ...binding, mode: moveDoc ? 'moves' : editsDoc ? 'edits' : 'plan',
      only: opts.only || null,
      from: fromId,
      goal,
      routesHash: newHash,
      autoAdopted,
      cmpFrom: compactCompare(cmpFrom),
      cmpCurrent: compactCompare(cmpCurrent),
      cmpBase: compactCompare(cmpBase),
      moveReport, groundVias: groundViasReport,
      tooBroadWarning,
      unmetPlan
    }
  });

  // 输出改动前后放大图（PNG + SVG）
  const vDir = versionDir(reviewDir, verId);
  const beforeSvg = renderRouteSvg({
    design: fromDesign,
    geometry,
    metrics: fromMetrics,
    hotspots: trial ? {} : undefined,
    zoom: zoomRect,
    title: `${fromId}（改前）`
  });
  const afterSvg = renderRouteSvg({
    design: newDesign,
    geometry,
    metrics: newMetrics,
    hotspots: trial ? {} : undefined,
    zoom: zoomRect,
    title: `${verId}（改后：${goal.slice(0, 24)}）`
  });
  const beforePreview = writePreviewFiles(beforeSvg, path.join(vDir, 'before'), { png });
  const afterPreview = writePreviewFiles(afterSvg, path.join(vDir, 'after'), { png });

  review.versions[verId] = {
    id: verId,
    kind: 'try',
    ...binding, mode: moveDoc ? 'moves' : editsDoc ? 'edits' : 'plan',
    only: opts.only || null,
    from: fromId,
    goal: moveDoc && !fullyLegal ? goal + '（未布完）' : goal,
    routesHash: newHash, boardHash: boardHash(newDesign),
    ok: fullyLegal,
    drcErrors: newMetrics.drc.errors,
    unconnected: newMetrics.connectivity.unconnected.length,
    autoAdopted,
    vsFrom: compactCompare(cmpFrom),
    vsBase: compactCompare(cmpBase),
    editsFile: saved.editsFile,
    planFile: saved.planFile,
    summary: summarizeMetricsShort(newMetrics)
  };

  review.history.push({
    type: 'try',
    at: new Date().toISOString(),
    round: trial ? null : review.roundsUsed,
    version: verId,
    from: fromId,
    goal,
    ...binding, mode: moveDoc ? 'moves' : editsDoc ? 'edits' : 'plan',
    only: opts.only || null,
    consumedRound: !trial,
    autoAdopted,
    vsFrom: compactCompare(cmpFrom),
    vsCurrent: compactCompare(cmpCurrent),
    vsBase: compactCompare(cmpBase),
    routesHash: newHash
  });
  saveReviewState(reviewDir, review);

  return {
    ok: true,
    rejected: false,
    consumedRound: !trial,
    reviewDir,
    review,
    version: verId,
    from: fromId,
    ...binding, moveReport, previousCurrent: currentIdBefore,
    goal,
    autoAdopted,
    routesHash: newHash,
    cmpFrom,
    cmpCurrent,
    cmpBase,
    groundVias: groundViasReport,
    tooBroadWarning,
    unmetPlan,
    considerStopHint,
    beforePreview,
    afterPreview,
    padHint: padHint(review, newMetrics),
    disconnected: newMetrics.connectivity.unconnected,
    editReport: editResult ? editResult.report : null,
    routeReport
  };
}

/** 格式化 try 输出：严格保证 ≤ 30 行（任务 04e 第 4.3 节）。 */
export function formatReviewTry(res, enabled = false) {
  const { review } = res;
  const rem = review.maxRounds ? Math.max(0, review.maxRounds - review.roundsUsed) : '不限';
  const L = [];

  const disconnected = res.routeReport?.localReroute?.disconnected || res.disconnected || res.routeReport?.connectivity?.unconnected;
  if (disconnected?.length) L.push(`断开网络：${disconnected.join('、')}`);
  if (res.rejected) {
    if (res.considerStopHint) L.push(res.considerStopHint);
    L.push(`试改被拒（未执行、未计入轮数，剩余 ${rem}${review.maxRounds?'/'+review.maxRounds:''} 轮）| 出发 ${res.from} | 目标：${res.goal}`);
    if (res.padHint) L.push(res.padHint);
    if (res.suggestion) L.push(res.suggestion.text);
    for (const f of res.failures || []) {
      for (const e of f.errors || []) {
        const loc = e.segment ? ` 第${e.segment}段(${e.from.join(',')}→${e.to.join(',')},L${e.layer})` : '';
        L.push(`  ✗ [${f.op}]${loc} ${e.text}`);
        if (L.length >= 26) break;
      }
      if (L.length >= 26) break;
    }
    L.push('请修正 edits 后重试（本次未消耗轮数，已记入 review.json）。');
    return reviewText(L.slice(0, 30), enabled);
  }

  const { version, from, previousCurrent, goal, autoAdopted, cmpFrom, cmpCurrent, cmpBase, groundVias, tooBroadWarning, unmetPlan, considerStopHint, beforePreview, afterPreview } = res;
  if (res.request) {
    L.push(`${res.request} 问题 ${res.issue} · ${from} → ${version}${disconnected?.length ? '（未布完）' : ''} · ${goal}`);
    const m = res.moveReport;
    if (m) L.push(`移动 ${m.moves.map(i => i.ref + ' → [' + i.at + ']' + (i.angle != null ? ' ' + i.angle + '°' : '')).join('、')}；断开 ${m.removed} 根，补回 ${m.restored} 根`);
  } else L.push(`第 ${review.roundsUsed}${review.maxRounds?'/'+review.maxRounds:''} 轮 → ${version}（出发 ${from}，routesHash ${res.routesHash}）| 目标：${goal}`);
  if (considerStopHint) L.push(considerStopHint);
  if (res.padHint) L.push(res.padHint);
  const cost = cmpCurrent.tiers.find(t => t.tier === 4);
  if (cost) L.push(`第 4 级代价（相对当前）：${cost.items.map(i => `${i.label} ${i.a}→${i.b}`).join('，')}`);
  if (cmpCurrent.overBudget?.length) L.push(`超预算：${cmpCurrent.overBudget.join('、')}`);
  if (res.request) {
    L.push(`只供用户选择，未采用，不占轮数，当前仍为 ${review.current}。请看图后回复用户。`);
  } else if (autoAdopted) {
    L.push(`结论：已自动采用 ${version}（相对当前版「更好」，相对 v0「${cmpBase.verdict_cn}」）`);
  } else if (cmpCurrent.verdict === 'same' || cmpCurrent.verdict === 'mixed') {
    L.push(`结论：未自动采用（相对当前版「${cmpCurrent.verdict_cn}」，相对 v0「${cmpBase.verdict_cn}」）；如认可请执行 ${reviewHintCmd(review, res.reviewDir, `pick ${version} --reason "..."`)}`);
  } else {
    L.push(`结论：未自动采用（相对当前版「${cmpCurrent.verdict_cn}」，相对 v0「${cmpBase.verdict_cn}」，当前仍为 ${review.current}）`);
  }
  if (from !== previousCurrent) {
    L.push(`相对出发版 ${from}：${cmpFrom.verdict_cn}${cmpFrom.decidedByName ? `（${cmpFrom.decidedByName}）` : ''}`);
  }

  // 只列变化了的指标（先展示相对出发版的变化）
  const changed = [];
  for (const t of cmpFrom.tiers || []) {
    for (const it of t.items || []) {
      if (it.a === it.b) continue;
      if (it.referenceOnly && Math.abs((it.b || 0) - (it.a || 0)) < 1e-4) continue;
      const mark = it.referenceOnly ? '参考' : it.status === 'better' ? '↑' : it.status === 'worse' ? '↓' : '·';
      changed.push(`  [${mark}] ${it.label}：${fmtMetricVal(it.key, it.a)} → ${fmtMetricVal(it.key, it.b)}`);
    }
  }
  if (changed.length) {
    L.push('变化指标（相对出发版）：');
    for (const line of changed.slice(0, 12)) L.push(line);
    if (changed.length > 12) L.push(`  …另有 ${changed.length - 12} 项变化，详见 ${version}/meta.json`);
  } else {
    L.push('变化指标：全部主要指标数值未变');
  }

  if (groundVias && groundVias.yielded > 0) {
    L.push(`地过孔让位与补回：让开 ${groundVias.yielded} 个（${groundVias.yieldedIds.join('、')}），补回 ${groundVias.restored} 个（扇出 ${groundVias.restoredFanout}，缝合 ${groundVias.restoredStitch}）`);
  }
  if (tooBroadWarning) L.push(`提示：${tooBroadWarning}`);
  if (unmetPlan && unmetPlan.length) {
    L.push(`未满足规划（${unmetPlan.length} 项）：${unmetPlan.slice(0, 2).map((u) => `${u.id}:${u.detail}`).join('；')}`);
  }
  L.push(`改前图：${beforePreview.pngPath ? `${displayPath(beforePreview.pngPath)} | ` : ''}${displayPath(beforePreview.svgPath)}`);
  L.push(`改后图：${afterPreview.pngPath ? `${displayPath(afterPreview.pngPath)} | ` : ''}${displayPath(afterPreview.svgPath)}`);
  if (review.maxRounds) L.push(`剩余轮数：${rem}/${review.maxRounds}`);
  return reviewText(L.slice(0, 30), enabled);
}

// ---------------------------------------------------------------- review pick

/**
 * 指定当前版。允许选任何全连通且 DRC = 0 的版本（包括比 v0 更差的，此时首行写明退化项和理由）。
 */
function guardStage(reviewDir,n) {
  if (path.basename(reviewDir)!=='review') return;
  const p=read(path.join(path.dirname(reviewDir),'进度.json'));
  if (p && (p.当前<n || (n===5 && p.步骤[4].状态!=='已过关')))
    throw new InputError('请先在看板确认前面的步骤，试布结果仍然保留');
}

export function reviewPick(opts = {}) {
  guardDraft(resolveReviewDir(opts).reviewDir);
  const { reviewDir } = resolveReviewDir({ dir: opts.dir, work: opts.work });
  const review = loadReviewState(reviewDir);
  if (review.done) throw new InputError('本次复查已经结束（review done），不能再切换版本');
  const verId = String(opts.version || '').trim();
  const reason = String(opts.reason || '').trim();
  const pickLabel = review.mode === 'exam' ? 'route review pick' : 'wish route review pick';
  if (!verId) throw new InputError(`${pickLabel} 需要指定版本号（例如 v1、v0、alt1）`);
  if (!reason) throw new InputError(`${pickLabel} 必须写明 --reason "<理由>"`);
  if (!Object.hasOwn(review.versions, verId)) {
    throw new InputError(`找不到版本 ${verId}，可选：${Object.keys(review.versions).join(', ')}`);
  }

  if (!opts.webDecision) guardStage(reviewDir,4);
  if (review.versions[verId].request && !opts.webDecision) throw new InputError('用户提出的修改只能在网页上采用');
  if (review.aiChoice && review.current!==verId) {
    const locks=lockedNets(boardPlan(path.dirname(reviewDir)));
    if (locks.size) {
      const copper=id=>{
        const {pcb}=loadVersionDesign(reviewDir,id);
        return JSON.stringify([pcb.tracks,pcb.vias].map(items=>items.filter(t=>locks.has(t.net))));
      };
      if (copper(review.current)!==copper(verId)) throw new InputError('候选会改变用户锁定的网络，无法切换');
    }
  }
  const verMetrics = loadVersionMetrics(reviewDir, verId);
  const baseMetrics = loadVersionMetrics(reviewDir, review.baseVersion || 'v0');
  if (verMetrics.drc.errors > 0 || verMetrics.connectivity.unconnected.length > (opts.webDecision?.maxUnconnected ?? 0)) {
    throw new InputError(
      `不能选用 ${verId}：存在 ${verMetrics.drc.errors} 个 DRC 错误、${verMetrics.connectivity.unconnected.length} 个未布通网络`
      + (verMetrics.connectivity.unconnected.length ? `（${verMetrics.connectivity.unconnected.join('、')}）` : '')
      + '；只允许选择已布通且 DRC 为 0 的版本'
    );
  }

  const cmpBase = verId === (review.baseVersion || 'v0') ? null : compareRouting(baseMetrics, verMetrics);
  const worseNotice = cmpBase && cmpBase.verdict === 'worse'
    ? `比默认版更差：差在${describeWorseItems(cmpBase)}；模型理由：${reason}`
    : null;

  review.current = verId;
  review.currentPickReason = reason;
  review.currentWorseNotice = worseNotice;
  review.history.push({
    type: 'pick',
    at: new Date().toISOString(),
    version: verId,
    reason,
    vsBase: compactCompare(cmpBase),
    worseNotice
  });
  saveReviewState(reviewDir, review);

  return {
    ok: true,
    reviewDir,
    review,
    version: verId,
    reason,
    cmpBase,
    worseNotice
  };
}

export function formatReviewPick(res) {
  const L = [];
  if (res.worseNotice) L.push(res.worseNotice);
  const v = res.review.versions[res.version];
  L.push(`已切换当前版为 ${res.version}（routesHash ${v.routesHash}，相对 v0：${res.cmpBase ? res.cmpBase.verdict_cn : '本版即 v0'}）`);
  L.push(`  理由：${res.reason}`);
  L.push(`  指标：${v.summary}`);
  return L.join('\n');
}

// ---------------------------------------------------------------- review done

/**
 * 结束复查，写出最终版（final.json + report.md）；若用 --work 则同步写回流水线 routes.json / design.json / route-plan.json。
 */
export async function reviewDone(opts = {}) {
  const { reviewDir } = resolveReviewDir(opts);
  if (!fs.existsSync(reviewDir)) loadReviewState(reviewDir);
  return locked(path.join(reviewDir, 'review.json'), () => {
    guardDraft(reviewDir);
    return runDone(opts);
  });
}

async function runDone(opts) {
  guardStage(resolveReviewDir(opts).reviewDir,5);
  const { reviewDir, workDir, isWork } = resolveReviewDir({ dir: opts.dir, work: opts.work });
  const review = loadReviewState(reviewDir);
  const reason = String(opts.reason || '').trim();
  const doneLabel = review.mode === 'exam' ? 'route review done' : 'wish route review done';
  if (!reason) throw new InputError(`${doneLabel} 必须写明 --reason "<理由>"`);

  if (opts.webVersion) {
    if (!isWork || review.current !== opts.webVersion) throw new InputError('当前版本已更新，请刷新');
    review.shown = true;
    review.history.push({ type: 'show', at: new Date().toISOString(), version: review.current, web: true });
  }
  // L3 档位要求先看过图（review show）才能 done
  if (review.mode === 'pipeline' && review.level === 'L3' && !review.shown) {
    throw new InputError('L3 要求先看图再结束复查：请先运行 wish route review show --work <工作目录>，再执行 review done');
  }

  const finalId = review.current;
  const finalDesign = loadVersionDesign(reviewDir, finalId);
  const finalMetrics = loadVersionMetrics(reviewDir, finalId);
  const baseMetrics = loadVersionMetrics(reviewDir, review.baseVersion || 'v0');
  const geometry = loadVersionGeometry(reviewDir, finalId);

  if (finalMetrics.drc.errors > 0 || finalMetrics.connectivity.unconnected.length > 0) {
    throw new InputError(
      `当前版 ${finalId} 存在 ${finalMetrics.drc.errors} 个 DRC 错误、${finalMetrics.connectivity.unconnected.length} 个未布通网络，不能作为最终版；请先 review pick 一个全通且 0 DRC 的版本`
    );
  }

  const cmpBase = finalId === (review.baseVersion || 'v0') ? null : compareRouting(baseMetrics, finalMetrics);
  const worseNotice = cmpBase && cmpBase.verdict === 'worse'
    ? `比默认版更差：差在${describeWorseItems(cmpBase)}；模型理由：${review.currentPickReason || reason}`
    : null;

  // 写出 final.json 与最终报告 report.md
  const finalPath = path.join(reviewDir, 'final.json');
  writeJson(finalPath, finalDesign);

  const reportLines = [];
  if (worseNotice) reportLines.push(worseNotice, '');
  reportLines.push(`# 布线复查报告`);
  reportLines.push('');
  reportLines.push(`- 最终采用版本：**${finalId}**（routesHash \`${routesHash(finalDesign)}\`）`);
  reportLines.push(`- 相对默认版 v0：**${cmpBase ? cmpBase.verdict_cn : '与 v0 相同'}**`);
  reportLines.push(`- 结束理由：${reason}`);
  reportLines.push(`- 轮数：已用 ${review.roundsUsed}${review.maxRounds?'/'+review.maxRounds:''} 轮（${review.maxRoundsNote}）`);
  reportLines.push(`- 最终指标：${review.versions[finalId].summary}`);
  reportLines.push(`- v0 指标：${review.versions.v0.summary}`);
  reportLines.push('');
  reportLines.push('## 复查过程');
  for (const h of review.history) {
    if (h.type === 'try') {
      reportLines.push(`- ${h.request ? `${h.request} 问题 ${h.issue}` : `第 ${h.round} 轮`} ${h.version}（出发 ${h.from}，${h.mode}${h.only ? ` --only ${h.only}` : ''}）：目标「${h.goal}」→ 相对出发版 ${h.vsFrom?.verdict_cn}，相对 v0 ${h.vsBase?.verdict_cn}${h.autoAdopted ? '（自动采用）' : ''}`);
    } else if (h.type === 'try_rejected') {
      reportLines.push(`- 未计轮试改（出发 ${h.from}）：目标「${h.goal}」→ 被规则拒绝，未执行`);
    } else if (h.type === 'pick') {
      reportLines.push(`- 手动选用 ${h.version}：理由「${h.reason}」${h.worseNotice ? `（${h.worseNotice}）` : ''}`);
    }
  }
  const reportPath = path.join(reviewDir, 'report.md');
  fs.writeFileSync(reportPath, `${reportLines.join('\n')}\n`, 'utf8');

  const finalPlanFile = review.versions[finalId].planFile;
  const finalPlanDoc = finalPlanFile ? readJson(path.join(reviewDir, finalPlanFile)) : null;

  let pipelineSync = null;
  if (isWork) {
    const { applyReviewToPipelineWork } = await import('../pipeline/impl/route.js');
    pipelineSync = applyReviewToPipelineWork(workDir, {
      review,
      finalId,
      finalDesign,
      geometry,
      finalPlanDoc,
      reason,
      worseNotice
    });
  }

  review.done = true;
  review.doneReason = reason;
  review.finalVersion = finalId;
  review.finalWorseNotice = worseNotice;
  review.finalPath = path.relative(reviewDir, finalPath);
  review.reportPath = path.relative(reviewDir, reportPath);
  if (pipelineSync && pipelineSync.inputHash) review.input.inputHash = pipelineSync.inputHash;
  review.history.push({
    type: 'done',
    at: new Date().toISOString(),
    version: finalId,
    reason,
    routesHash: routesHash(finalDesign),
    vsBase: compactCompare(cmpBase),
    worseNotice
  });
  saveReviewState(reviewDir, review);

  return {
    ok: true,
    reviewDir,
    workDir,
    review,
    finalVersion: finalId,
    finalPath,
    reportPath,
    routesHash: routesHash(finalDesign),
    cmpBase,
    worseNotice,
    pipelineSync
  };
}

export function formatReviewDone(res) {
  const L = [];
  if (res.worseNotice) L.push(res.worseNotice);
  L.push(`复查结束：采用 ${res.finalVersion}（routesHash ${res.routesHash}，相对 v0：${res.cmpBase ? res.cmpBase.verdict_cn : '本版即 v0'}）`);
  L.push(`  理由：${res.review.doneReason}`);
  L.push(`  最终设计：${displayPath(res.finalPath)}`);
  L.push(`  复查报告：${displayPath(res.reportPath)}`);
  if (res.pipelineSync) {
    L.push(`  已写回流水线：routes.json、design.json${res.pipelineSync.syncedPlan ? '、route-plan.json' : ''}（再运行 wish check --work 将直接复核此版本不重布）`);
  }
  return L.join('\n');
}
