// 布线结果的指纹：走线、过孔、泪滴声明的 JSON 取 SHA-256 前 16 位。
// 性能或重构类改动要求“布线输出逐字节不变”，改前改后各跑一遍，比较这个值（B1～B3、T1、S1、S2、B5 的结果里都有 routes_hash）。
import { createHash } from 'node:crypto';

export function routesHash(design) {
  const pcb = (design && design.pcb) || {};
  const layout = (design && design.meta && design.meta.layout) || {};
  const text = JSON.stringify({ tracks: pcb.tracks || [], vias: pcb.vias || [], teardrops: layout.teardrops || [] });
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}
