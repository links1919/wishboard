import * as G from '../geom/index.js';
import { buildObstacles, shapeBBox, shapeDistance, shareLayer, querySegment, ObstacleIndex } from '../drc-lite/geometry.js';
import { pointShapeDist } from './grid.js';

export function pourRules(rules = {}, standalone = false) {
  const pick = kind => Object.entries(rules).find(([key,r]) => key.startsWith(kind+'/') && r.state==='DEFAULT')?.[1].ctx;
  const copper = pick('COPPER');
  const safe = rules['SAFE/Copper_copperRegion']?.ctx ?? pick('SAFE');
  return layer => {
    const row = list => list?.find(r=>r.layerId===layer) ?? list?.[0];
    const pad = key => {
      const p = row(copper?.[key]?.content);
      return {direct:p?.connType==='DIRECT' || (standalone && key==='sglPad'),
        width:p?.spoWidth || 10, gap:p?.spoSpac || 10, angle:p?.spoAng ?? 90};
    };
    // SAFE 下三角矩阵第 8 行对应铺铜，文件中的长度已是 mil。
    return {clearance:row(safe?.safeSpacing)?.content?.[7]?.[0] || 10,
      smd:pad('sglPad'),through:pad('mulPad')};
  };
}

// 分层找能容纳铜带的区域，再按真实铜接触跨层合并。孤立过孔也算断点。
export function groundGroups(design,geometry,pour,rules,data = buildObstacles(design,geometry)) {
  const {board,obstacles,rules:pcb} = data;
  const pours = Array.isArray(pour) ? pour : [pour];
  const net = pours[0].net;
  const ground = design.powers?.[net]==='down' || /^(A|D|P)?GND\d*$/i.test(net);
  const parts = obstacles.filter(o=>o.net===net && o.kind!=='keepout');
  const parent = parts.map((_,i)=>i);
  function root(i) {
    while (parent[i]!==i) { parent[i]=parent[parent[i]]; i=parent[i]; }
    return i;
  }
  const join = (i,j) => { parent[root(i)]=root(j); };
  parts.forEach((a,i)=>{
    for (let j=0;j<i;j++) if (shareLayer(a,parts[j]) && shapeDistance(a.shape,parts[j].shape)<=0.01) join(i,j);
  });
  const index = new ObstacleIndex(obstacles);
  // 2 mil 网格，按至少 6 mil 宽的铜带保守判断窄缝。
  const step = Math.max(2, Math.sqrt(board.W*board.H/4e6)), radius = 3;
  const cols = Math.ceil(board.W/step)+2, rows = Math.ceil(board.H/step)+2;
  const pos = x => (x-0.5)*step;
  const layers = [];
  const on = p => p.layers ?? [p.layer ?? 1];
  for (const layer of new Set(pours.flatMap(on))) {
    const rule = rules(layer);
    const relief = o => o.layers.length===1 ? rule.smd : rule.through;
    const cells = new Int32Array(cols*rows).fill(-1);
    const regions = pours.filter(p=>on(p).includes(layer)).map(p=>({
      rect:p.rect ?? G.rect(...p.outline), polygon:p.polygon
    }));
    for(let y=1;y<rows-1;y++) for(let x=1;x<cols-1;x++) {
      const a=pos(x), b=pos(y);
      if(regions.some(({rect:r,polygon})=>a>=r.x1 && a<=r.x2 && b>=r.y1 && b<=r.y2 &&
        (!polygon || pointShapeDist([a,b],{type:'poly',points:polygon})===0)) &&
        G.pointEdgeDist(a,b,board.W,board.H,board.r)>=pcb.edgeClearance+radius) cells[y*cols+x]=0;
    }
    function scan(o,margin,visit) {
      const b = G.expandRect(shapeBBox(o.shape),margin);
      for(let y=Math.max(1,Math.ceil(b.y1/step+0.5));y<rows-1 && pos(y)<=b.y2;y++)
        for(let x=Math.max(1,Math.ceil(b.x1/step+0.5));x<cols-1 && pos(x)<=b.x2;x++)
          if(pointShapeDist([pos(x),pos(y)],o.shape)<=margin) visit(y*cols+x);
    }
    for(const o of obstacles) {
      if(!o.layers.includes(layer)) continue;
      const ko=o.kind==='keepout';
      if(ko && ((o.keepGround && ground) || !o.prohibit.some(p=>['POUR','COPPER','PLANE','FILL','ALL'].includes(p)))) continue;
      if(o.net===net && (o.kind!=='pad'||relief(o).direct)) continue;
      const gap=ko ? 0 : o.net===net ? relief(o).gap : rule.clearance;
      scan(o,gap+radius,k=>{cells[k]=-1;});
    }
    const queue=new Int32Array(cells.length);
    let count=0;
    for(let k=0;k<cells.length;k++) if(!cells[k]) {
      cells[k]=++count;
      queue[0]=k;
      let end=1;
      for(let h=0;h<end;h++) {
        const i=queue[h];
        for(const j of [i-1,i+1,i-cols,i+cols]) if(!cells[j]) { cells[j]=count; queue[end++]=j; }
      }
    }
    const owner=new Map();
    const at=([x,y])=>cells[(1+Math.floor(y/step))*cols+1+Math.floor(x/step)];
    layers.push(pt=>owner.has(at(pt)) ? root(owner.get(at(pt))) : -1);
    parts.forEach((o,i)=>{
      if(!o.layers.includes(layer)) return;
      function touch(id) {
        if(!(id>0)) return;
        if(owner.has(id)) join(i,owner.get(id));
        else owner.set(id,i);
      }
      if(o.kind!=='pad'||relief(o).direct) return scan(o,radius,k=>touch(cells[k]));
      const {width,gap,angle}=relief(o);
      for(let n=0;n<4;n++) {
        const theta=(angle+n*90)*Math.PI/180;
        // 只查伸出焊盘的那段；焊盘里面本来就是铜，密脚处从中心量会误判接不上。
        const c=o.center;
        let a=null;
        for(let d=1;d<=Math.hypot(o.w,o.h)+gap+radius+step;d++) {
          const b=[c[0]+d*Math.cos(theta),c[1]+d*Math.sin(theta)];
          if(!a && pointShapeDist(b,o.shape)>0) a=b;
          if(pointShapeDist(b,o.shape)<gap+radius) continue;
          if(a && at(b)>0 && !querySegment(index,{layer,net,a,b,width},rule.clearance).length) touch(at(b));
          if(pointShapeDist(b,o.shape)>gap+radius+step) break;
        }
      }
    });
  }
  const groups=new Map();
  parts.forEach((o,i)=>{
    if(o.kind==='track') return;
    const id=root(i);
    if(!groups.has(id)) groups.set(id,{id,items:[]});
    groups.get(id).items.push({...o,at:o.center??o.shape.c,index:i});
  });
  return {groups:[...groups.values()].sort((a,b)=>b.items.length-a.items.length),layers};
}

