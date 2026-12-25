// 空板底稿是双层而设计是四层（或反过来）时，改 PCB 文档的铜层开关和物理叠层。
// 四层取嘉立创常用的 1.6 mm 7628 叠层：外层 1 oz，内层 0.5 oz，两张 8.28 mil 半固化片夹 1.1 mm 芯板。厚度单位 mil。
import { INNER_LAYERS } from '../geom/layers.js';

const phys = (id,thickness,material=null,permittivity=null,lossTangent=null) => ({id,thickness,material,permittivity,lossTangent,isKeepIsland:true});
// 顶层和底层之间从上到下的顺序；介质层号从 361 起，与客户端自己生成的四层板一致。
const stacks = {
  2: [phys(361,59.449,'FR4',4.5,0)],
  4: [phys(361,8.283,'7628 RC49% 8.6mil',4.4,0.02),phys(15,0.598),phys(362,41.929,'1.1mm H/HOZ Copper',4.6,0.02),
    phys(16,0.598),phys(363,8.283,'7628 RC49% 8.6mil',4.4,0.02)]
};
const dielectric = id => ({layerId:id,layerType:'SUBSTRATE',layerName:'Dielectric'+(id-360),use:false,show:false,locked:false,
  activeColor:'#000000',activateTransparency:1,inactiveColor:'#000000',inactiveTransparency:0.4});
// 层号只有记录编号里一定有，客户端导出的工程不在正文里重复写。
const layerNo = r => JSON.parse(r.head.id)[1];
const between = id => id>=361 || id>=15 && id<=46;

/** lines 是 PCB 文档的记录行；层数已经相符时原样返回。E 是官方 eprj3 写入器。 */
export function setCopperLayers(lines,E,count) {
  const records = lines.map(line=>line.trim() ? E.parseRecord(line) : null);
  const of = type => records.filter(r=>r?.head?.type===type && r.body);
  // 同一层改过几次会有几条记录，以最后一条为准
  const layers = new Map(of('LAYER').map(r=>[layerNo(r),r])), order = new Map(of('LAYER_PHYS').map(r=>[layerNo(r),r]));
  if ([...layers].filter(([id,r])=>id>=15 && id<=46 && r.body.use).length+2===count) return lines;
  if (!INNER_LAYERS.every(id=>layers.has(id)) || !order.has(1) || !order.has(2)) throw Error('底稿 PCB 没有图层设置，不能改层数');
  const stack = stacks[count], top = order.get(1).body.zIndex, bottom = order.get(2).body.zIndex;
  // 客户端导出的双层板 zIndex 是连号，中间塞不下内层，底层和它下面的都往后挪
  const shift = Math.max(0,top+stack.length+1-bottom);
  const lastLayer = of('LAYER').at(-1), lastPhys = of('LAYER_PHYS').at(-1);
  const out = [], put = (head,body) => out.push(E.formatRecord(head,body));
  records.forEach((r,i)=>{
    const type = r?.body && r.head.type, id = ['LAYER','LAYER_PHYS'].includes(type) ? layerNo(r) : null;
    if (type==='LAYER' && INNER_LAYERS.includes(id)) put(r.head,{...r.body,use:count===4,show:count===4});
    else if (type==='LAYER_PHYS' && r.body.zIndex>=bottom) put(r.head,{...r.body,zIndex:r.body.zIndex+shift});
    else if (type!=='LAYER_PHYS' || !between(id)) out.push(lines[i]);
    if (r && r===lastLayer) for (const s of stack) if (!layers.has(s.id))
      put({...r.head,id:JSON.stringify(['LAYER',s.id])},dielectric(s.id));
    if (r && r===lastPhys) stack.forEach(({id:layer,...rest},k)=>
      put({...r.head,id:JSON.stringify(['LAYER_PHYS',layer])},{...rest,zIndex:top+1+k}));
  });
  return out;
}
