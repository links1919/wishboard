import { INNER_LAYERS } from '../geom/layers.js';
import path from 'node:path';
import { read, save, lockedSync } from '../util/atomic.js';
import { frame, boardLayers, layerFields, defaultInner } from '../exam/placement.js';

export function dimensions(b) {
  const mm = n=>+(n*.0254).toFixed(4);
  return {width:mm(b.width),height:mm(b.height),radius:mm(b.圆角),...boardLayers(b),
    holes:b.安装孔.map(h=>({ref:h.ref,at:h.at.map(mm),drill:mm(h.drill),pad:mm(h.pad),r:mm(h.r)}))};
}

function setLayers(dir,b,changes) {
  const layers = changes.layers ?? b.层数 ?? 2;
  if (![2,4].includes(layers)) throw Error('层数只能是 2 或 4');
  b.layers = layers;
  if (layers===2) { delete b.层数; delete b.内层; return; }
  const nets = read(path.join(dir,'网络.json'),[]), known = new Set(nets.map(n=>n.网络));
  const old = b.层数===4 && b.内层 || defaultInner(nets);
  const inner = Object.fromEntries(INNER_LAYERS.map(id=>{
    const x = {net:old[id]?.网络 ?? null,tracks:old[id]?.走线===true,...changes.inner?.[id]};
    if (x.net && !known.has(x.net)) throw Error('没有名为 '+x.net+' 的网络');
    return [id,x];
  }));
  if (Object.keys(changes.inner ?? {}).some(k=>!INNER_LAYERS.map(String).includes(k))) throw Error('内层只有 15 和 16');
  Object.assign(b,layerFields({layers,inner}));
}

export function resize(dir,changes) {
  const file = path.join(dir,'进度.json');
  return lockedSync(file,()=>{
    const p = read(file);
    if (p.已有PCB || p.当前!==1) throw Error('请退回第 1 步编辑空板');
    const target = path.join(dir,'板子.json'), b = read(target);
    const mil = n=>{
      if (!Number.isFinite(n)) throw Error('尺寸请填毫米数');
      return +(n/.0254).toFixed(3);
    };
    const old = dimensions(b);
    for (const [key,k] of Object.entries({width:'width',height:'height',radius:'圆角'}))
      if (key in changes && changes[key]!==old[key]) b[k]=mil(changes[key]);
    if ('holes' in changes) {
      if (!Array.isArray(changes.holes)) throw Error('holes 需要数组');
      b.无需安装孔 = !changes.holes.length;
      b.安装孔 = changes.holes.map((h,i)=>{
        if (!Array.isArray(h?.at)) throw Error('安装孔 '+(i+1)+' 缺 at 坐标');
        return {...h,at:h.at.map(mil),...Object.fromEntries(['drill','pad','r'].filter(k=>k in h).map(k=>[k,mil(h[k])]))};
      });
    }
    if ('layers' in changes || 'inner' in changes) setLayers(dir,b,changes);
    const {holes}=frame({board:b});
    delete b.孔参数;
    save(target,{...b,安装孔:holes});
    return dimensions({...b,安装孔:holes});
  });
}
