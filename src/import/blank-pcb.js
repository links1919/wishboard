import path from 'node:path';
import { createRequire } from 'node:module';
import { findSkill } from '../verify/official.js';
import { outline } from '../client/pcb-project.js';
import { writeZip } from '../client/zip.js';
import { readZipEntries } from './zip.js';
import { liveRecords, splitHead } from './epru.js';
import { openProject } from './project.js';
import { readFootprint } from './footprint.js';
import { streamParts } from './rewrite-pcb.js';
import { selectBoard } from './project.js';
import { setCopperLayers } from './stackup.js';
import { copperLayers } from '../geom/layers.js';

// 原理图上改过的参数（阻值、容值）和通道编号要一起写进 PCB。
// 漏写时客户端按器件库的默认值显示，从 PCB 导出的物料清单会错。
const structural = new Set(['Designator','Device','Footprint','Symbol','Unique ID','Reuse Block','Group ID','Channel ID','Name']);
function instanceAttrs({attrs,devAttrs,page,id,serial}) {
  const own = Object.entries(attrs).filter(([k,v])=>!structural.has(k) && v!=null && v!==(devAttrs[k] ?? ''));
  return {...Object.fromEntries(own),'Channel ID':'$'+(page+1)+(/^e\d+$/.test(id) ? 'e' : 'I')+serial};
}

// wish new 的空板没有 COMPONENT / PAD_NET。先用原库和原理图身份补齐，
// 再走与已有 PCB 相同的写回、网络匹配和读回校验。
export function populateBlank(bytes,r,design,dir) {
  const skill = findSkill();
  if (skill.notFound) throw Error('初始化空板需要 easyeda-eprj3');
  const E = createRequire(import.meta.url)(path.join(skill.dir,'scripts/lib/eprj3.js'));
  const entries = readZipEntries(bytes,{directories:true});
  const data = entries.find(e=>e.name===r.project.epruName).data();
  const board = r.project.docs.find(d=>d.docType==='BOARD');
  let before, after, lines;
  if (r.pcb) {
    ({before,after,lines} = streamParts(data,r));
    if (r.pcb.doc.stats.byType.COMPONENT || r.pcb.segs.length || r.pcb.vias.length)
      throw Error('底稿 PCB 不是空板，不能初始化');
    lines = lines.map(l=>l.trimEnd()).filter(Boolean)
      .filter(l=>!r.pcb.outlineRec || E.parseRecord(l).body?.polyType!=='BOARD_OUTLINE');
    const poly = E.parseRecord(E.pcbPolyLine({layerId:11,path:outline(design),ticketBase:0}));
    lines.push(E.formatRecord(poly.head,{...poly.body,polyType:'BOARD_OUTLINE'}));
  } else {
    before = data.toString()+'\n';
    after = '';
    const project = E.Project.create(path.join(dir,'template'),'WishBoard');
    const {file} = project.ensurePcbDocument('PCB1',{outline:outline(design)});
    lines = E.readLines(file).map(line=>{
      const {head,body} = E.parseRecord(line);
      return head.type==='META' ? E.formatRecord(head,{...body,board:board?.uuid}) : line;
    });
  }
  lines = setCopperLayers(lines,E,copperLayers(design).length);
  const nets = new Set(), label = net=>r.sch.autoNames?.get(net) ?? net;
  for (const part of r.sch.parts) {
    const fp = r.sch.lib.footprints.get(part.footprintUuid);
    const pins = design.parts.find(p=>p.id===part.ref)?.pins;
    if (!fp || !part.uid || !pins) throw Error(part.ref+' 缺少封装、Unique ID 或引脚');
    const attrs = Object.fromEntries(liveRecords(fp,'ATTR').map(a=>[a.body.key,a.id]));
    const pads = readFootprint(fp).pads.map(({id,num})=>{
      const net = pins[num]==='NC' ? '' : label(pins[num] || '');
      if (net) nets.add(net);
      return {num,elemId:id,net};
    });
    const [x,y] = design.pcb.place[part.ref];
    const block = E.pcbComponentBlock({compId:E.randId(),x,y,pads,refdes:part.ref,uniqueId:part.uid,
      deviceUuid:part.deviceUuid,deviceName:part.name,footprintUuid:part.footprintUuid,
      attrFootprint:attrs.Footprint || 'fp',attrDesignator:attrs.Designator || 'ref',
      zIndexFootprint:-1,zIndexDesignator:-1,ticketBase:0});
    for (const line of block.lines) {
      const {head,body} = E.parseRecord(line);
      lines.push(head.type==='COMPONENT' ? E.formatRecord(head,{...body,attrs:{...body.attrs,...instanceAttrs(part)}}) : line);
    }
  }
  for (const net of nets) lines.push(E.pcbNetLine(net,0));
  for (const h of design.meta?.wishboard?.floorplan?.holes ?? [])
    lines.push(E.pcbViaLine({x:h.at[0],y:h.at[1],holeDiameter:h.drill,viaDiameter:h.pad,ticketBase:0}));
  for (const p of design.meta?.layout?.pours ?? []) {
    const [x,y,u,v] = p.outline ?? [0,0,design.board.width,design.board.height];
    for (const layerId of p.layers ?? copperLayers(design)) lines.push(E.pcbPourLine({netName:label(p.net),layerId,
      path:[[x,y,'L',u,y,u,v,x,v,x,y]],name:p.net+' L'+layerId,ticketBase:0}));
  }
  E.renumberMainDoc(lines,r.pcb ? -1 : E.lastDocHeadIndex(lines));
  const text = before+lines.join('\n')+'\n'+after;
  return writeZip(entries.map(e=>[e.rawName,e.name===r.project.epruName ? Buffer.from(text) : e.data(),e.utf8]));
}

// 原理图改过后转成空 PCB：只留图层、规则等设置和板框，器件、铜、丝印由导出时重写。
const settings = new Set(['CANVAS','LAYER','META','ACTIVE_LAYER','RULE_TEMPLATE','PRIMITIVE','SILK_OPTS','PREFERENCE','LAYER_PHYS','RULE','RULE_SELECTOR','PANELIZE']);
export function blankPcb(bytes,board) {
  const project = selectBoard(openProject(bytes),board);
  const pcbs = project.docs.filter(d=>d.docType==='PCB');
  const used = pcbs.filter(d=>Object.keys(d.stats.byType).some(t=>!settings.has(t) && !['NET','POURED','POLY'].includes(t)));
  if (!used.length) return bytes;
  if (pcbs.length>1) throw Error('工程里有 '+pcbs.length+' 个 PCB，请先导出只含一块板的工程');
  const doc = pcbs[0], entries = readZipEntries(bytes,{directories:true});
  const {before,lines,after} = streamParts(entries.find(e=>e.name===project.epruName).data(),{project,pcb:{doc}});
  const outlines = new Set(liveRecords(doc,'POLY').filter(r=>r.body.polyType==='BOARD_OUTLINE').map(r=>r.id));
  const kept = lines.filter(line=>{
    if (!line.trim()) return true;
    const head = JSON.parse(splitHead(line)[0]);
    return settings.has(head.type) || (head.type==='POLY' && outlines.has(head.id));
  });
  const text = before+kept.join('')+after;
  return writeZip(entries.map(e=>[e.rawName,e.name===project.epruName ? Buffer.from(text) : e.data(),e.utf8]));
}
