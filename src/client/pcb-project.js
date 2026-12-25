// 五步板只有已展开的焊盘几何，不要求有 build.js 的原理图库或 .epro2 底稿。
// 用官方文件夹工程写入器直接生成独立 PCB，客户端检查和交付使用同一工程。
import path from 'node:path';
import { createRequire } from 'node:module';
import { findSkill } from '../verify/official.js';
import { cornerRadiusOf, flipAngle } from '../geom/index.js';
import { copperLayers } from '../geom/layers.js';
import { regions } from '../import/rewrite-pcb.js';
import { setCopperLayers } from '../import/stackup.js';

export function outline(d) {
  const {width:w,height:h} = d.board, r = cornerRadiusOf(d);
  const polygon = d.meta?.wishboard?.import?.outlinePolygon;
  if (polygon?.length) return [...polygon[0],'L',...polygon.slice(1).flat(),...polygon[0]];
  if (!r) return [0,0,'L',w,0,w,h,0,h,0,0];
  return [r,0,'L',w-r,0,'ARC',90,w,r,'L',w,h-r,'ARC',90,w-r,h,
    'L',r,h,'ARC',90,0,h-r,'L',0,r,'ARC',90,r,0];
}

// 背面器件的几何已经按板上看到的样子左右翻过；封装要写翻之前的，客户端放到背面时会自己翻。
export function libraryPads(pads,bottom) {
  return pads.map(p => bottom
    ? {...p,x:p.at[0] ? -p.at[0] : 0,y:p.at[1],angle:p.angle ? -p.angle : 0,layer:p.layer === 2 ? 1 : p.layer === 1 ? 2 : p.layer}
    : {...p,x:p.at[0],y:p.at[1]});
}

// 长圆孔写错时客户端会丢掉整个器件。relativeAngle 是孔相对焊盘的转角，让孔的长边顺着焊盘的长边。
export function holeBody(pad) {
  const out = pad.plated === false ? {plated:false} : {}, h = pad.hole;
  if (h?.type !== 'SLOT') return out;
  const along = h.width >= h.height === pad.width >= pad.height;
  return {...out,hole:{holeType:'SLOT',width:h.width,height:h.height},relativeAngle:along ? 0 : 90};
}

export function pcbProject(dir, design, geometry) {
  const skill = findSkill();
  if (skill.notFound) throw Error('导出需要 easyeda-eprj3 文件写入器');
  const E = createRequire(import.meta.url)(path.join(skill.dir,'scripts/lib/eprj3.js'));
  const copper = copperLayers(design);
  const project = E.Project.create(dir,'WishBoard');
  const {file} = project.ensurePcbDocument('PCB1',{outline:outline(design)});
  const lines = setCopperLayers(E.readLines(file),E,copper.length), docs = [], pcb = design.pcb;
  // 贴片焊盘直连铺铜，避免密脚处的十字热焊盘隔断铜带。通孔保留热焊盘。
  for (const [i,line] of lines.entries()) {
    const {head,body} = E.parseRecord(line);
    const pads = body.ruleContext?.sglPad?.content;
    if (!pads) continue;
    for (const rule of pads) rule.connType = 'DIRECT';
    lines[i] = E.formatRecord(head,body);
  }
  const nets = new Set();
  for (const part of design.parts) {
    const f = geometry.footprints.find(f => f.ref === part.id);
    if (!f?.pads.length) throw Error(part.id+' 缺少封装焊盘');
    const [x,y,angle=0] = pcb.place[part.id];
    const bottom = design.meta?.wishboard?.bottomParts?.[part.id];
    const title = f.title || part.ic || part.id;
    const uuid = E.uuid32(), deviceUuid = E.uuid32();
    const meta = {client:project.client,ms:project.ms(),source:'',title};
    const pads = libraryPads(f.pads,bottom);
    const fp = E.buildFootprintDoc({...meta,uuid,pads});
    const block = E.pcbComponentBlock({compId:E.randId(),x,y,angle:bottom ? flipAngle(angle) : angle,
      deviceUuid,deviceName:part.ic,footprintUuid:uuid,refdes:part.id,uniqueId:E.randId(),
      attrFootprint:fp.attrs.Footprint,attrDesignator:fp.attrs.Designator,
      zIndexFootprint:-1,zIndexDesignator:-1,ticketBase:0,
      pads:fp.pads.map((p,i) => {
        const name = part.pins[p.num] ?? pads[i].net;
        const net = name && name !== 'NC' ? name : '';
        if (net) nets.add(net);
        return {...p,net};
      })});
    // 保留方形首脚、椭圆焊盘和底层摆放。无丝印布局输入时隐藏位号，避免盖住焊盘。
    const byId = new Map(fp.pads.map((p,i) => [p.elemId,pads[i]]));
    for (const line of fp.lines) {
      const {type,id,head,body} = E.parseRecord(line);
      if (type === 'PAD') {
        const pad = byId.get(id);
        body.defaultPad.padType = !pad.shape || pad.shape === 'POLYGON' ? 'RECT' : pad.shape;
        body.padAngle = pad.angle || 0;
        Object.assign(body,holeBody(pad));
      }
      docs.push(E.formatRecord(head,body));
    }
    docs.push(...E.buildDeviceDoc({...meta,uuid:deviceUuid,footprintUuid:uuid,footprintName:title}));
    for (const line of block.lines) {
      const {type,head,body} = E.parseRecord(line);
      if (type === 'COMPONENT' && bottom) body.layerId = 2;
      if (type === 'ATTR') body.valueVisible = false;
      lines.push(E.formatRecord(head,body));
    }
  }
  for (const {net,layer,width,points} of pcb.tracks || []) {
    for (let i=1;i<points.length;i++) {
      const [startX,startY] = points[i-1], [endX,endY] = points[i];
      lines.push(E.pcbTrackLine({netName:net,layerId:layer,width,startX,startY,endX,endY,ticketBase:0}));
    }
  }
  for (const v of pcb.vias || []) lines.push(E.pcbViaLine({netName:v.net,x:v.at[0],y:v.at[1],
    holeDiameter:v.drill,viaDiameter:v.diameter,ticketBase:0}));
  for (const k of design.meta?.layout?.keepouts || []) {
    const bodies = k.circle ? [{path:[['CIRCLE',...k.circle.at,k.circle.r,0]],layerId:12,prohibitType:['COPPER']}] : regions(k,p=>p,copper);
    for (const b of bodies) lines.push(E.pcbRegionLine({...b,prohibit:b.prohibitType,ticketBase:0}));
  }
  for (const net of nets) lines.push(E.pcbNetLine(net,0));
  E.renumberMainDoc(lines,E.lastDocHeadIndex(lines));
  E.writeLines(file,[...docs,...lines]);
  project.save();
  return project.indexFile;
}
