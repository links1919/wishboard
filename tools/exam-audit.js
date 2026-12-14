// 仅供审核者考前单独运行；不导入出题模块，不写文件，不回显坐标。
import { check, facing } from '../src/exam/placement.js';
import { NORMAL_EDGE } from '../src/geom/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { importProject } from '../src/import/index.js';

const [dir,reference] = process.argv.slice(2);
if (!dir || !reference) throw Error('用法：node tools/exam-audit.js <空白考场> <参照工程>');
const { pcb,design } = importProject(reference,{netlist:'pcb',allowNetlistDiff:true});
if (!pcb?.comps.length) throw Error('参照工程没有 PCB 器件');
const names = fs.readdirSync(dir);
const expected = ['任务说明.md','器件.json','网络.json','板子.json','placement.json','wish.cmd','wish'];
const read = name => {
  const file = path.join(dir,name);
  if (!fs.lstatSync(file).isFile()) throw Error('只允许普通文件');
  return fs.readFileSync(file,'utf8');
};
const mode = JSON.parse(read('板子.json')).方式;
if (mode === 'B') {
  expected.push('routes.json');
  const r = JSON.parse(read('routes.json'));
  if (r.tracks.length || r.vias.length) throw Error('走线模板非空');
} else if (mode === 'C') {
  expected.push('改线说明.md');
}
if (names.length !== expected.length || expected.some(n => !names.includes(n))) throw Error('材料清单不符');
if (JSON.parse(read('placement.json')).some(p => [p.x,p.y,p.rot,p.side].some(v => v !== null))) throw Error('摆放模板非空');
// 只在题面指定位置和板子安装孔字段豁免按机械参数复算的四角孔心；脚本等其余位置照查。
const b = JSON.parse(read('板子.json'));
const mechanical = b.孔参数?.edge;
const scan = structuredClone(b);
let task = read('任务说明.md');
if (mechanical != null) {
  const expectedCenters = [0,1,2,3].map(i => [i&1 ? 70/0.0254-mechanical : mechanical, i&2 ? 40/0.0254-mechanical : mechanical].map(x => +x.toFixed(3)));
  const label = '孔心（mil）：'+expectedCenters.map(at => `(${at.join(', ')})`).join('、')+'；';
  if (!task.includes(label) || JSON.stringify(b.安装孔.map(h => h.at)) !== JSON.stringify(expectedCenters)) throw Error('机械孔心与参数不符');
  task = task.replace(label,'公开孔位；');
  for (const h of scan.安装孔) delete h.at;
  console.log('按组织者机械参数复核公开孔位：4');
}
const text = names.map(n => n+'\n'+(n === '任务说明.md' ? task : n === '板子.json' ? JSON.stringify(scan) : read(n))).join('\n');
// 扫描相邻数值（包括跨行数组、x/y 字段、正文），同时检查原工程和换算后的板坐标。
const numbers = text.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi).map(Number);
const key = (x,y) => `${Math.round(x*1000)},${Math.round(y*1000)}`;
const pairs = new Set(numbers.slice(1).map((y,i) => key(numbers[i],y)));
const has = ([x,y]) => pairs.has(key(x,y));
const board = design.pcb;
const findings = {
  文件名: Number(text.includes(path.basename(reference)) || text.includes(path.parse(reference).name)),
  原始器件坐标: pcb.comps.filter(p => has([p.x,p.y])).length,
  板坐标含孔: Object.values(board.place).filter(has).length,
  原始线段端点: pcb.segs.filter(s => has(s.a) || has(s.b)).length,
  板坐标走线点: board.tracks.flatMap(t => t.points).filter(has).length,
  原始过孔含安装孔: pcb.vias.filter(v => has(v.at)).length,
  板坐标过孔: board.vias.filter(v => has(v.at)).length
};
console.log(`文件 ${names.length}，器件 ${pcb.comps.length}，含孔 ${Object.keys(board.place).length}，原始线段 ${pcb.segs.length}，原始过孔含孔 ${pcb.vias.length}，命中：`,findings);
if (Object.values(findings).some(Boolean)) process.exitCode = 1;

// 参照摆放只在内存中转换，绝不写入试卷。导入器已将背面角度归一化。
const parts = JSON.parse(read('器件.json'));
const rows = parts.map(({位号:ref}) => {
  const [x,y,rot] = board.place[ref] || [];
  return {ref,x,y,rot,side:design.meta.wishboard.bottomParts?.[ref] ? 'bottom' : 'top'};
});
const errors = check({parts,board:b},rows);
console.log('作者摆放',rows.length,errors.length ? errors.join('\n') : '合法');
if (errors.length) process.exitCode = 1;
for (const part of parts.filter(p => p.板边方向)) {
  const {ref,x,y,rot,side} = rows.find(r => r.ref === part.位号);
  const edge = NORMAL_EDGE[facing(part,rot,side === 'bottom')];
  const distances = {left:x,right:design.board.width-x,bottom:y,top:design.board.height-y};
  const nearest = Object.keys(distances).sort((a,b) => distances[a]-distances[b])[0];
  console.log(ref,part.板边方向,rot,edge,'作者最近边',nearest,edge === nearest ? '一致' : '未确认');
  if (edge !== nearest) process.exitCode = 1;
}
