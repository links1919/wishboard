import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { routesHash } from '../route/provenance.js';
import { boardHash, loadVersionGeometry, loadReviewState, manualHead, saveManualVersion } from '../route/review.js';
import { buildEpro2 } from '../import/export.js';
import { ensureDir, plain, read, save, locked } from '../util/atomic.js';
import { inspect, applyAction } from './pcb.js';
import { home } from './library.js';
import { currentReport, finishInput } from '../stages/finish.js';
import { boardName } from '../stages/current.js';
import { progress } from '../stages/progress.js';

function originalFile(dir, work) {
  const base = path.dirname(dir), file = path.join(base, 'original.epro2');
  if (!work && path.basename(dir) === 'review' && path.dirname(fs.realpathSync(base)) === fs.realpathSync(home()) && plain(file)) return file;
  return null;
}

function stepFile(dir, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效的草稿记录');
  const folder = path.join(dir, 'manual');
  ensureDir(folder);
  return path.join(folder, id + '.json');
}

function state(dir, head, base, original, data) {
  const pcb = data ? inspect(data.design, data.geometry, base.baseline, base.work) : base;
  if (data?.repair && pcb.info.unconnected.length) {
    const widths = data.repair.widths.filter(([net]) => pcb.info.unconnected.includes(net));
    const active = new Set(pcb.info.pads.filter(p => pcb.info.unconnected.includes(p.net)).map(p => p.id));
    pcb.repair = { widths, ground: data.repair.ground.filter(id => active.has(id)),
      landings: data.repair.landings.filter(([id]) => active.has(id)) };
  }
  const status = { dirty: !!head.cursor, redo: head.cursor < head.steps.length, exportable: !!original };
  return { ...pcb, base, original, head, status };
}

export function openChanges(dir, board, work) {
  const design = read(path.join(dir, board.version, 'design.json'));
  if (routesHash(design) !== board.routesHash || board.boardHash && boardHash(design) !== board.boardHash) throw Error('板子与复查记录不一致，请检查版本');
  const geometry = loadVersionGeometry(dir, board.version);
  const review = loadReviewState(dir);
  const base = inspect(design, geometry, null, !!work || review.mode === 'pipeline');
  base.repair = review.versions[board.version].repair;
  let head = manualHead(dir, review);
  const hash = boardHash(design);
  if (head && (head.base !== board.version || head.baseHash && head.baseHash !== hash)) {
    if (head.cursor) throw Error('草稿的起始版本不匹配，未覆盖草稿');
    head = null;
  }
  head ||= { base: board.version, cursor: 0, steps: [] };
  head.baseHash = hash;
  const data = head.cursor ? read(stepFile(dir, head.steps[head.cursor - 1])) : null;
  if (head.cursor && !data) throw Error('草稿文件缺失');
  return state(dir, head, base, originalFile(dir, base.work), data);
}

// 快照不可变；写完新快照才移动游标。耗时补线不持锁，提交前重新核对版本和游标。
export async function change(dir, model, action) {
  const { base, original } = model;
  const head = { ...model.head };
  let result;
  if (!['undo', 'redo', 'save', 'discard'].includes(action.type)) result = await applyAction(model, action);
  return locked(path.join(dir, 'review.json'), () => {
    const review = loadReviewState(dir), previous = manualHead(dir, review);
    if (review.done) throw Error('复查已经结束，不能继续编辑');
    const version = review.versions[review.current];
    if (review.current !== head.base || (version.boardHash && version.boardHash !== head.baseHash) ||
        (previous?.base === head.base && (!previous.baseHash || previous.baseHash === head.baseHash) ? previous.revision : undefined) !== head.revision) throw Error('其他页面已经更新草稿，请刷新');
    if (action.type === 'save') return { note: saveManualVersion(dir, head, model) };
    if (result?.noop) return { pcb: model, result };
    head.revision = randomUUID();
    let data;
    if (action.type === 'discard') {
      head.cursor = 0; head.steps = [];
    } else if (result) {
      data = { design: result.design, geometry: result.geometry, repair: result.repair || model.repair };
      head.steps = [...head.steps.slice(0, head.cursor), head.revision];
      head.cursor++;
    } else {
      head.cursor += action.type === 'undo' ? -1 : 1;
      if (head.cursor < 0 || head.cursor > head.steps.length) throw Error('没有更多记录');
      if (head.cursor) {
        data = read(stepFile(dir, head.steps[head.cursor - 1]));
        if (!data) throw Error('草稿文件缺失');
      }
    }
    const pcb = state(dir, head, base, original, data);
    if (result) save(stepFile(dir, head.revision), data);
    save(path.join(dir, 'manual.json'), head);
    const { note, end, at, added } = result || {};
    return { pcb, note, result: { end, at, added } };
  });
}

// 终审导出过这一版就给那一份，没有就照终审的写法现做。dir 是五步板的目录，旧目录没有。
export function exportBoard(model, dir) {
  if (!model.original || !plain(model.original)) throw Error('没有原工程');
  if (model.status.dirty) throw Error('请先保存当前草稿');
  if (model.info.errors.length || model.info.unconnected.length) throw Error('还有错误或未布完，不能导出');
  const report = dir && currentReport(dir, finishInput(dir));
  if (report?.ok && plain(report.out)) return { bytes: fs.readFileSync(report.out), final: true };
  // 从原理图做起的板，原工程里的 PCB 是空的，要先放进器件。
  const p = dir && progress(dir), temp = p && !p.已有PCB && fs.mkdtempSync(path.join(os.tmpdir(), 'wish-export-'));
  try {
    const built = buildEpro2(fs.readFileSync(model.original), model.design, model.geometry, undefined,
      p ? { preserveSilk: true, blankDir: temp || undefined, board: boardName(dir, p) } : {});
    built.verify(built.bytes);
    return { bytes: built.bytes };
  } finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }
}
