import path from 'node:path';
import { read, save, lockedSync } from '../util/atomic.js';
import { frame } from '../exam/placement.js';

export function dimensions(b) {
  const mm = n=>+(n*.0254).toFixed(4);
  return {width:mm(b.width),height:mm(b.height),radius:mm(b.圆角),
    holes:b.安装孔.map(h=>({ref:h.ref,at:h.at.map(mm),drill:mm(h.drill),pad:mm(h.pad),r:mm(h.r)}))};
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
    const {holes}=frame({board:b});
    delete b.孔参数;
    save(target,{...b,安装孔:holes});
    return dimensions({...b,安装孔:holes});
  });
}
