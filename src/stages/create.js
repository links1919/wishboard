import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { save, read } from '../util/atomic.js';
import { json, material } from '../exam/pack.js';
import { initial } from './progress.js';
import { updateNets } from './nets.js';
import { boardFile } from '../exam/placement.js';

export function recordSource(dir,file,bytes) {
  const state = path.join(dir,'进度.json');
  const 原工程 = {path:path.resolve(file),sha256:createHash('sha256').update(bytes).digest('hex')};
  save(state,{...read(state),原工程});
}

// 保留与方式 C 相同的四个输入，不生成考场脚本、任务书或计时记录。
export function initialize(dir, data, { name, existing = false, matched = true } = {}) {
  fs.mkdirSync(dir,{recursive:true});
  const put = (key,value) => save(path.join(dir,key+'.json'),Buffer.from(json(value)));
  put('器件',data.parts);
  put('板子',data.board);
  put('原理图位置',data.positions || {});
  const nets = data.nets.map(n => data.symbols ? { ...n, 类型:({up:'电源',down:'地'})[data.symbols[n.网络]] || '信号' } : n);
  put('原始网络',nets);
  put('网络',nets);
  if (!existing) put('placement',data.parts.map(p => ({ ref:p.位号,x:null,y:null,rot:null,side:null })));
  updateNets(dir);
  const 初始摆放=existing ? undefined : createHash('sha256').update(fs.readFileSync(path.join(dir,'placement.json'))).digest('hex');
  put('进度',{...initial(existing,matched),初始摆放, 板名:name || data.board.名称 || path.basename(dir)});
}
export function fromSchematic(dir,project,name) {
  initialize(dir,material(project,'C',{}),{ name });
  // 多板工程交付时要知道写回哪一块
  const state = path.join(dir,'进度.json');
  if (project.board) save(state,{...read(state),原工程板名:project.board});
}
export function fromPcb(dir,{ design, sch, cmp, ok }) {
  const previous = read(path.join(dir,'进度.json'));
  const matched = !!cmp && ok;
  if (previous) {
    if (!previous.已有PCB) throw Error('不能覆盖原理图摆放目录');
    save(path.join(dir,'进度.json'),{...previous,网表已核对:matched});
    return;
  }
  const nets = new Map();
  const parts = design.parts.map(p => {
    const 焊盘 = Object.entries(p.pins || {}).map(([num,net]) => {
      if (net && net !== 'NC') {
        if (!nets.has(net)) nets.set(net,{ 网络:net, 类型:'信号', 引脚:[] });
        nets.get(net).引脚.push(`${p.id}.${num}`);
      }
      return { num,net };
    });
    return { 位号:p.id, 名称:p.ic, 值:p.value, 焊盘 };
  });
  initialize(dir,{ parts, nets:[...nets.values()], symbols:sch.powerNets,
    positions:Object.fromEntries(sch.parts.map(p => [p.ref,p.position])), board:{ ...boardFile(design.board || {}), 规则:design.pcb?.rules } },
    { name:design.name, existing:true, matched });
}
