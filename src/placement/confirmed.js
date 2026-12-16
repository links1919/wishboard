import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// 看板与块内朝向、整齐度检查共用，已选定的成员与自动确定的成员同等处理。
export function confirmedGroups(data) {
  const groups = data.分组.map(g => ({ main:g.主件, refs:[g.主件, ...g.小组.flatMap(u =>
    u.成员.filter(m => m.状态 === '确定').map(m => m.位号))] }));
  for (const u of data.独立小组 || []) groups.push({ main:u.局部主件 || u.成员[0], refs:u.成员 });
  return groups;
}

// 分组文件缺失、写入中或损坏时，仍可编辑和检查摆放。
export function groupOverlay(dir) {
  const file = path.join(dir, '分组.json');
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry:false })?.isFile()) return {};
    const raw = fs.readFileSync(file, 'utf8');
    const groups = confirmedGroups(JSON.parse(raw.replace(/^\uFEFF/, '')));
    return { groups, hash:createHash('sha256').update(raw).digest('hex').slice(0,16) };
  } catch { return {}; }
}
