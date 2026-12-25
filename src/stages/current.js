import fs from 'node:fs';
import path from 'node:path';
import { read } from '../util/atomic.js';
import { boardLayers } from '../exam/placement.js';
import { innerPlan } from '../geom/layers.js';
import { loadReviewState, loadVersionGeometry, manualHead } from '../route/review.js';

const layersOf = board => JSON.stringify([...innerPlan(board)]);
export function currentBoard(dir,allowBase = true) {
  const review = path.join(dir,'review'), exists = fs.existsSync(path.join(review,'review.json'));
  let design, geometry, draft = false, version = '底稿';
  if (exists) {
    const state = loadReviewState(review), id = state.current;
    if (!/^(v\d+|alt[12])$/.test(id) || !Object.hasOwn(state.versions,id)) throw Error('无效复查版本');
    design = read(path.join(review,id,'design.json'));
    geometry = loadVersionGeometry(review,id);
    draft = !!manualHead(review,state)?.cursor;
    version = id;
  } else if (allowBase) {
    design = read(path.join(dir,'design.json'));
    geometry = read(path.join(dir,'geometry.json'));
  }
  const b=read(path.join(dir,'板子.json'));
  const stale=!!(design && b?.安装孔 && (
    b.width!==design.board.width || b.height!==design.board.height || layersOf(boardLayers(b))!==layersOf(design.board) ||
    Math.abs(b.圆角-(design.meta?.layout?.board?.cornerRadius??0))>.001 ||
    JSON.stringify(b.安装孔.map(h=>[h.ref,h.at,h.drill,h.pad,h.r]))!==
      JSON.stringify((design.meta?.wishboard?.floorplan?.holes||[]).map(h=>[h.ref,h.at,h.drill,h.pad,h.r]))));
  return {design,geometry,draft,version,stale};
}

// 原工程有几块板时，这块在工程里的板名；单板工程没有。
export const boardName = (dir,state) => state?.原工程板名 ?? currentBoard(dir).design?.meta?.wishboard?.import?.source?.board;

// 布线用的摆放和 placement.json 不同的器件。第 4 步挪过，或退回改了摆放还没重新布线，都会不同。
export function movedParts(design,rows) {
  const place = design?.pcb?.place || {}, bottom = design?.meta?.wishboard?.bottomParts || {};
  return rows.filter(r => {
    const p = place[r.ref];
    return !Array.isArray(p) || Math.abs(p[0]-r.x) >= .01 || Math.abs(p[1]-r.y) >= .01 || (p[2] || 0) !== (r.rot || 0) || !!bottom[r.ref] !== (r.side==='bottom');
  }).map(r => r.ref);
}

// 检查使用最新角色；不回写导入底稿或历史版本。
export function applyRoles(dir,design) {
  const entries = read(path.join(dir,'电路要点.json'))?.网络;
  const localPower = new Set();
  if (!entries) return localPower;
  for (const [name,e] of Object.entries(entries)) if (e.状态 === '确定') {
    if (e.线宽) {
      if (e.角色 === '局部电源') localPower.add(name);
      (design.powers ??= {})[name] = e.角色 === '地' ? 'down' : 'up';
      (design.nets ??= {})[name] = { ...design.nets[name], width:e.线宽 };
    } else delete design.powers?.[name];
  }
  return localPower;
}
