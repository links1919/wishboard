import { resize, dimensions } from '../stages/size.js';
import fs from 'node:fs';
import path from 'node:path';
import { read } from '../util/atomic.js';
import { boardDir, progress, inspect, pass, back } from '../stages/progress.js';
import { choose, roles, updateNets, widths } from '../stages/nets.js';
import { setLock } from '../stages/trunks.js';
import { placeCtx } from './library.js';
import { hasReview, reviewOf } from './place.js';
import { layerStack } from '../route/preview.js';
import { confirmPlacement } from './placeflow.js';

// 只接受当前会话对应的目录。布线检查比较费时，文件未变时轮询不重复计算。
export async function stages(ctx,messages,body,startService,automatic=false) {
  const dir = boardDir(ctx);
  if (!dir) return { legacy:true };
  const file = name => path.join(dir,name+'.json');
  let p = progress(dir), n = body.n ?? p.当前;
  if (!Number.isInteger(n) || n < 1 || n > 5) throw Error('无效步骤');
  if (body.action === 'pass') {
    if (messages.list?.().some(r=>!r.decision && (r.status==='ask' || r.response?.issues?.some(i=>i.version))))
      throw Error('请先采用或退回待决定的方案');
    if (n !== p.当前) throw Error('步骤已变化，请刷新');
    if (n === 3) {
      if (!ctx.placeDir) throw Error('请在摆放视图确认');
      await confirmPlacement(ctx,messages,automatic);
    } else await messages.notify(pass(dir,automatic?'自动检查':'作者',n),{stage:n});
    p = progress(dir);
    n = p.当前;
  } else if (body.action==='back') {
    p=back(dir,n);
    await messages.notify('用户退回第 '+n+' 步，请重新处理这一步。',{stage:n});
  } else if (body.action==='revise') {
    if (n!==p.当前 || typeof body.changes!=='string' || !body.changes.trim() || body.changes.length>500) throw Error('请在当前步骤写下修改要求');
    await messages.notify('重做第 '+n+' 步，用户要求：'+body.changes,{stage:n});
  } else if (body.action==='size') {
    resize(dir,body.changes);
  } else if (body.action === 'net' || body.action === 'group') {
    if (n !== 1 || !body.changes) throw Error('需要电路要点修改');
    if (body.action === 'net') updateNets(dir,body.changes,'作者');
    else choose(dir,body.changes);
  } else if (body.action === 'lock' || body.action === 'unlock') {
    if (n!==4 || p.已有PCB) throw Error('请在模块互连步骤设置网络锁');
    setLock(dir,body.changes,body.action==='lock');
  } else if (body.action) throw Error('无效操作');
  const reviewDir = reviewOf(dir);
  if (body.open && !p.已有PCB && n > 1) {
    if (n < 4 && !ctx.placeDir) return { url:await startService(placeCtx(dir)) };
    if (n >= 4 && ctx.placeDir && hasReview(dir)) return { url:await startService({reviewDir,dir:path.join(reviewDir,'ui'),workDir:null}) };
  }
  const stamp = [n,...['进度','电路要点','分组','板子','模块','route-plan','placement','review/review','review/manual','design','geometry','终审报告'].map(k =>
    fs.statSync(file(k),{throwIfNoEntry:false})?.mtimeMs)].join(':');
  if (body.stamp === stamp && !body.action) return { unchanged:true };
  const result = { p, stamp, check:inspect(dir,n), waiting:n >= 4 && !!ctx.placeDir, review:hasReview(dir) };
  if (n === 1) {
    const size = p.已有PCB ? null : dimensions(read(file('板子')));
    Object.assign(result,{ size, entries:read(file('电路要点')).网络, groups:read(file('分组')),roles,defaults:widths(read(file('板子'))),
      // 网络按引脚数从多到少，页面拿第一个地、第一个电源当内层默认。
      stack:layerStack(size ? { board:size } : read(file('design'))),
      netOrder:read(file('网络')).sort((a,b) => (b.引脚?.length || 0) - (a.引脚?.length || 0)).map(n => n.网络) });
  }
  return result;
}
