import path from 'node:path';
import { read, save, lockedSync } from '../util/atomic.js';
import { confirmedGroups } from '../placement/confirmed.js';

export function trunkNets(nets,groups,roles={}) {
  const owner = new Map();
  if (groups) for (const g of confirmedGroups(groups)) for (const id of g.refs) owner.set(id,g.main);
  return nets.filter(n => {
    const role = roles[n.网络];
    if (role?.状态==='确定' && ['电源','局部电源'].includes(role.角色)) return true;
    const modules = new Set(n.引脚.map(pin => owner.get(pin.split('.')[0])).filter(Boolean));
    return modules.size>=2;
  }).map(n => n.网络);
}

export function boardTrunks(dir) {
  return trunkNets(read(path.join(dir,'网络.json'),[]),read(path.join(dir,'分组.json')),
    read(path.join(dir,'电路要点.json'))?.网络);
}

const file = dir => path.join(dir,'route-plan.json');
export const lockedNets = plan => new Set((plan?.locks || []).flatMap(l => l.nets || [l.net]));

// 显式规划可以追加限制，不能绕过板目录的网络锁。
export function boardPlan(dir,extra=null) {
  const plan = read(file(dir));
  if (!extra || !plan?.locks?.length) return extra || plan;
  const known = lockedNets(extra);
  const locks = [...(extra.locks || [])];
  for (const net of lockedNets(plan)) if (!known.has(net)) locks.push({net,reason:'板级网络锁'});
  return {...extra,locks};
}

export function setLock(dir,net,lock) {
  if (typeof net!=='string' || !read(path.join(dir,'网络.json'),[]).some(n => n.网络===net)) throw Error('未知网络 '+net);
  return lockedSync(file(dir),() => {
    const plan = read(file(dir),{version:1});
    if (lockedNets(plan).has(net)===lock) return;
    if (lock) (plan.locks ??= []).push({net,reason:'保留当前网络铜'});
    else plan.locks = plan.locks.flatMap(item => {
      if (!item.nets) return item.net===net ? [] : [item];
      const nets = item.nets.filter(n => n!==net);
      return nets.length ? [{...item,nets}] : [];
    });
    save(file(dir),plan);
  });
}
