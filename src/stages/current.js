import fs from 'node:fs';
import path from 'node:path';
import { read } from '../util/atomic.js';
import { loadReviewState, loadVersionGeometry, manualHead } from '../route/review.js';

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
    b.width!==design.board.width || b.height!==design.board.height ||
    Math.abs(b.圆角-(design.meta?.layout?.board?.cornerRadius??0))>.001 ||
    JSON.stringify(b.安装孔.map(h=>[h.ref,h.at,h.drill,h.pad,h.r]))!==
      JSON.stringify((design.meta?.wishboard?.floorplan?.holes||[]).map(h=>[h.ref,h.at,h.drill,h.pad,h.r]))));
  return {design,geometry,draft,version,stale};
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
