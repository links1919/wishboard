import { browserSetting } from './setup.js';
import { buildContext } from '../src/lint/context.js';
import { parseRegion } from '../src/route/ref.js';
import { findHeadlessBrowser, previewViewport, renderRouteSvg } from '../src/route/preview.js';
import { layoutChecks, layoutText } from '../src/placement/checks.js';
import { placementView } from '../src/placement/view.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildFixture } from './fixtures/import/make-fixture.js';
import { main } from '../src/cli/main.js';
import { pack, load, json, read } from '../src/exam/pack.js';
import { check, baseline, frame } from '../src/exam/placement.js';
import { attempt } from '../src/exam/run.js';
import { score } from '../src/exam/score.js';
import { planes } from '../src/exam/planes.js';
import { distances, wires } from '../src/exam/metrics.js';

function setup(t,mode='A') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'wish-exam-'));
  t.after(() => fs.rmSync(root,{ recursive:true,force:true }));
  const dir = path.join(root,'exam'), src = buildFixture({blank:true});
  const files = pack(src,dir,mode), data = load(dir), rows = baseline(data);
  const file = path.join(dir,'placement.json');
  return { root,dir,src,files,data,rows,file };
}

test('pack 只收空板，生成可复现的七件套，不接受参照参数或已布板', async t => {
  const { root,dir,src,files,data,file } = setup(t);
  assert.deepEqual(files,['任务说明.md','器件.json','网络.json','板子.json','placement.json','wish.cmd','wish']);
  assert.equal(data.parts.length,4);
  assert.equal(data.board.安装孔.length,4);
  assert.ok(read(file).every(p => ['x','y','rot','side'].every(k => p[k] === null)));
  const other = path.join(root,'other');
  assert.throws(() => pack(buildFixture(),other),/空 PCB/);
  assert.throws(() => pack(src,other,'A','ref'));
  assert.equal(await main(['exam','pack','x','--out',other,'--ref','ref'],{ stderr:()=>{} }),2);
  assert.ok(!fs.existsSync(other));
  pack(src,other);
  for (const f of files) assert.deepEqual(fs.readFileSync(path.join(dir,f)),fs.readFileSync(path.join(other,f)));
});

test('check 累计缺失、重复、未摆、角度、面、板边、圆角、孔、重叠；直插占双面', t => {
  const { data,rows,file } = setup(t);
  const [c,j,r] = rows;
  assert.deepEqual(check(data,rows),[]);
  assert.match(check(data,read(file)).join(),/未摆/);
  const msg = check(data,[c,c,{...j,rot:45,side:'bottom',x:-1},{...r,x:150,y:150}]).join();
  for (const word of ['缺失','重复','重叠','角度','直插','出板','禁布区']) assert.ok(msg.includes(word),msg);
  const conflict = p => check(data,[c,j,{...r,side:'bottom',x:p.x,y:p.y},rows[3]]);
  assert.deepEqual(conflict(c),[]);
  assert.match(conflict(j).join(),/重叠/);
  const b = data.parts[0].占位框;
  assert.match(check(data,[{...c,x:20-b.x1,y:20-b.y1}]).join(),/离板边过近/);
  const back = frame(data,[{...c,side:'bottom'},...rows.slice(1)]).geometry.footprints[0];
  assert.equal(back.pads[0].layer,2);
  assert.equal(back.pads[0].at[0],-data.parts[0].焊盘[0].at[0]);
});

test('未开分组的 place check 只列摆放失败项，不影响合法性', t => {
  const { dir,file,rows,data } = setup(t);
  fs.writeFileSync(file,json(rows));
  const text = attempt(dir,'check'), layout = layoutChecks(frame(data,rows));
  assert.match(text,/^合法/);
  assert.ok(text.endsWith(layoutText(layout)));
  assert.ok(layout.failures.length);
  assert.equal(text.match(/建议级未通过/g)?.length,1);
  assert.match(layout.totals,/通过 \d+，未通过 \d+，需人工确认 \d+/);
  for (const r of layout.results) {
    assert.doesNotMatch(r.id,/WL-(RTE|SILK|SIG-00[136]|MECH-00[47]|PWR-00[23])/);
    assert.equal(text.includes(r.id),r.status === 'fail');
    if (r.status === 'fail' && r.severity === 'advisory') assert.ok(!text.includes(r.title));
    else if (r.status === 'fail') assert.ok(text.includes(`${r.id} ${r.title}：${r.evidence[0]}。建议：${r.fix}`));
  }
});

test('check 不用额度，非法 try 也记录，拒绝第九次', t => {
  const { dir,file,rows } = setup(t);
  for (let i=0;i<8;i++) assert.throws(() => attempt(dir,'try'),/未摆/);
  fs.writeFileSync(file,json(rows));
  assert.match(attempt(dir,'check'),/^合法/);
  assert.throws(() => attempt(dir,'try'),/最多 8 次/);
  const log = fs.readFileSync(path.join(dir,'记录.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.length,10); assert.match(log[8].SHA256,/^[a-f0-9]{64}$/);
  assert.ok(!fs.existsSync(path.join(dir,'预览.svg')));
});

test('B 原样检查短路、间距不足、断开、死头；同摆放另评自动布线', t => {
  const { dir,file,rows,root } = setup(t,'B');
  const f = path.join(dir,'routes.json');
  assert.deepEqual(read(f),{tracks:[],vias:[]});
  const raw = json({ tracks:['VCC','SIGNAL','SIGNAL'].map((net,i) => ({ net,width:10,layer:1,points:[[500,500+i*7],[600,500+i*7]] })),vias:[] });
  fs.writeFileSync(file,json(rows)); fs.writeFileSync(f,raw);
  const text = attempt(dir,'try');
  for (const s of ['短路','间距不足','断开','死头 VCC']) assert.ok(text.includes(s),text);
  const out = path.join(root,'score');
  score(file,{pack:dir,out});
  const cols = read(path.join(out,'评分.json'));
  assert.equal(cols.length,3); assert.equal(cols[1].stats.死头,6);
  assert.deepEqual(cols[0].stats,cols[2].stats);
  assert.equal(fs.readFileSync(f,'utf8'),raw);
});

test('A 试布与两轮评分结果、预览一致（时钟单独输出）', t => {
  const { root,dir,file,rows } = setup(t);
  fs.writeFileSync(file,json(rows));
  assert.match(attempt(dir,'try'),/布通/);
  const dirs = ['a','b'].map(k => path.join(root,k));
  for (const out of dirs) score(file,{pack:dir,out});
  for (const f of ['评分.json','对比.md','01.svg','01.txt']) assert.deepEqual(...dirs.map(d => fs.readFileSync(path.join(d,f))));
  assert.deepEqual(read(path.join(dirs[0],'评分.json'))[0].stats,read(path.join(dir,'记录.jsonl')).指标);
});

test('曼哈顿 MST、非地交叉和最近电源焊盘边距手算', () => {
  const pads = [[0,0,'A'],[10,10,'A'],[12,10,'A'],[0,10,'B'],[10,0,'B'],[0,5,'G'],[20,5,'G']]
    .map(([x,y,net],num) => ({ref:'U',num,net,at:[x,y]}));
  const isGround = n => n === 'G';
  assert.deepEqual(wires({pads,isGround,design:{}}),{ 非地飞线:42,地飞线:20,飞线交叉:1,背面器件:0 });
  const pin = x => ({ref:'U1',num:x,part:{kind:'ic'},net:'V',rect:{x1:x,y1:0,x2:x+2,y2:2}});
  const cap = { id:'C1',kind:'capacitor',pads:[pin(0),{net:'G'}] };
  const s = distances({pads:[pin(30),pin(10)],partList:[cap],isGround,powerUp:new Set(['V']),board:{}},[]);
  assert.equal(s.去耦.C1,'U1.10: 8'); assert.equal(s.去耦平均,8); assert.equal(s.去耦最大,8);
});

test('地铜估算：顶层被异网铜分开，地过孔只接左岛，底层完整；不足四格不计', () => {
  const design = { board:{width:100,height:60},pcb:{ rules:{clearance:1,edgeClearance:1},
    tracks:[{net:'A',layer:1,width:10,points:[[50,0],[50,60]]}],
    vias:[{net:'GND',at:[15,15],diameter:12,drill:6}] } };
  const ctx = { design,isGround:n => n === 'GND' };
  assert.deepEqual(planes(ctx),[
    {岛数:2,最大占比:0.5,死铜数:1,'死铜面积mil²':2400},
    {岛数:1,最大占比:1,死铜数:0,'死铜面积mil²':0}
  ]);
  design.board = {width:10,height:30};
  assert.equal(planes(ctx)[0].岛数,0);
});

import { Space } from '../src/route/space.js';
import { resolveParams } from '../src/route/params.js';
import { validateWith } from '../src/schema/index.js';
import { spawnSync } from 'node:child_process';

test('定制孔参数同步到安装孔焊盘、E14 禁布圆及路由几何', t => {
  const {root,src} = setup(t), dir = path.join(root,'custom');
  pack(src,dir,'A',{edge:2.6,drill:3,pad:4});
  const data = load(dir), ex = frame(data,baseline(data));
  assert.deepEqual(data.board.安装孔,ex.holes);
  assert.deepEqual(ex.holes[0].at,[102.362,102.362]);
  for (const h of ex.holes) {
    const pad = ex.geometry.footprints.find(f => f.ref === h.ref).pads[0];
    assert.equal(pad.hole,h.drill); assert.equal(pad.width,h.pad);
    assert.equal(ex.design.meta.layout.keepouts.find(k => k.ref === h.ref).circle.r,h.r);
    assert.ok(Math.abs(h.r*0.0254-3)<1e-6 && Math.abs(h.pad*0.0254-4)<1e-6);
  }
  assert.throws(() => pack(src,path.join(root,'bad'),'A',{ref:'x'}));
});

test('仅操作方向可出板，检查旋转、背面、铜边距，40 mil 非硬约束', t => {
  const {data:{board}} = setup(t);
  const box = {x1:-40,x2:10,y1:-10,y2:10};
  const part = {位号:'USB1',板边方向:'-X',本体框:box,占位框:box,焊盘:[{num:'1',at:[0,0],width:10,height:10,layer:1}]};
  const run = (x,y,rot,side='top') => check({board,parts:[part]},[{ref:'USB1',x,y,rot,side}]);
  assert.deepEqual(run(20,600,0),[]);
  assert.deepEqual(run(600,20,90),[]);
  assert.deepEqual(run(board.width-20,600,0,'bottom'),[]);
  assert.match(run(16,600,0).join(),/离板边过近/);
  part.板边方向 = '未知';
  assert.match(run(20,600,0).join(),/本体出板/);
  assert.deepEqual(run(41,600,0),[]);
});

test('本地启动器只转发 place check/try，拒绝额外参数', t => {
  const {dir,rows,file} = setup(t);
  fs.writeFileSync(file,json(rows));
  const win = process.platform === 'win32';
  const launcher = path.join(dir, win ? 'wish.cmd' : 'wish');
  const run = (extraEnv, ...args) => spawnSync(win ? 'cmd.exe' : 'sh', win ? ['/d', '/c', launcher, ...args] : [launcher, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...extraEnv }
  });
  for (const cmd of ['check','try']) {
    const proc = run({}, 'place', cmd);
    assert.equal(proc.status, 0, proc.stderr);
  }
  assert.equal(run({}, 'place','check','--zoom','@C3:F4').status, 0);
  assert.match(fs.readFileSync(path.join(dir,'摆放.svg'),'utf8'), /@C3:F4/);
  for (const args of [['place','score'],['route'],['place','try','--ref'],['place','try','--zoom','@A1'],
    ['place','check','--zoom'],['place','check','--zoom','x'],['place','check','--zoom','@C3:F4','--ref'],
    ['place','check','--ref','@C3:F4']]) assert.equal(run({}, ...args).status, 2, args.join(' '));
  // 环境变量 NoDefaultCurrentDirectoryInExePath=1 禁用 cmd 在当前目录查找无路径命令，用完整路径调用不受影响
  const strictEnv = { NoDefaultCurrentDirectoryInExePath: '1' };
  const strictCheck = run(strictEnv, 'place', 'check');
  assert.equal(strictCheck.status, 0, strictCheck.stderr);
  assert.equal(run(strictEnv, 'place', 'score').status, 2);
});

test('04d：圆焊盘斜角处，过孔表放行的异网过孔应通过复核', () => {
  const design = {board:{width:400,height:400,layers:2},parts:[{id:'H1',ic:'HDR',pins:{1:'A'}}],
    pcb:{place:{H1:[200,200,0]},rules:{clearance:6},tracks:[],vias:[]}};
  const geometry = {footprints:[{ref:'H1',bbox:{x1:-35,y1:-35,x2:35,y2:35},
    pads:[{num:'1',at:[0,0],width:70,height:70,shape:'ELLIPSE',layer:12,hole:40}]}]};
  const s = new Space(design,geometry,resolveParams()), at = [240,240];
  assert.equal(s.via.fixed[s.grid.cellAt(at)],0);
  assert.ok(Math.hypot(40,40)-35-12 > 6);
  assert.deepEqual(s.checkVia('B',at),[]);
});

test('04e-6：方式 C 打包、自查、启动器鉴权、复查与两列评分全流程；改摆放未重 start 时评分拒绝', t => {
  const { root, dir, files, rows, file } = setup(t, 'C');
  assert.deepEqual(files, ['任务说明.md', '改线说明.md', '器件.json', '网络.json', '板子.json', 'placement.json', 'wish.cmd', 'wish']);
  const guideText = fs.readFileSync(path.join(dir, '改线说明.md'), 'utf8');
  const taskText = fs.readFileSync(path.join(dir, '任务说明.md'), 'utf8');
  const guideLines = guideText.trimEnd().split('\n').length;
  assert.ok(guideLines <= 150, `改线说明.md 应 ≤ 150 行，实际 ${guideLines} 行`);
  assert.match(taskText, /90 分钟/);
  assert.match(taskText, /10 分钟/);
  assert.match(guideText, /10 分钟/);

  // 审核脚本 tools/exam-audit.js 同步支持 C（以空考场 + 含 PCB 器件的参照合成板校验）
  const auditRef = path.join(root, 'synth-reference-board.epro2');
  fs.writeFileSync(auditRef, buildFixture());
  const auditProc = spawnSync(process.execPath, [path.resolve('tools/exam-audit.js'), dir, auditRef], {
    encoding: 'utf8', env: { ...process.env, WISH_NO_CLIENT: '1' }
  });
  assert.equal(auditProc.status, 0, `exam-audit 应支持方式 C：${auditProc.stdout}\n${auditProc.stderr}`);

  fs.writeFileSync(file, json(rows));
  const win = process.platform === 'win32';
  const launcher = path.join(dir, win ? 'wish.cmd' : 'wish');
  const run = (...args) => spawnSync(win ? 'cmd.exe' : 'sh', win ? ['/d', '/c', launcher, ...args] : [launcher, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, WISH_NO_CLIENT: '1', WISH_NO_BROWSER: '1', WISH_ROUTE_VARIANTS: '1' }
  });

  // 1) place check & place try
  assert.equal(run('place', 'check').status, 0);
  assert.equal(run('place','check','--zoom','@C3:F4').status, 0);
  assert.equal(run('place','check','--zoom','@C3:F4','--dir','other').status, 2);
  assert.equal(run('place', 'try').status, 0);

  // 2) 启动器拒绝其他命令与路径参数、禁止选项
  assert.equal(run('route', 'edit', '--edits', 'x.json').status, 2);
  assert.equal(run('place', 'score').status, 2);
  assert.equal(run('lint-pcb').status, 2);
  fs.writeFileSync(path.join(dir, 'p.json'), json({ version: 1, layers: { 2: { role: 'gnd-priority', direction: 'h', reason: '底层保地' } } }));
  assert.equal(run('route', 'plan-check', 'p.json').status, 0);
  assert.notEqual(run('route', 'plan-check', '../p.json').status, 0, '必须拒绝路径参数');
  assert.notEqual(run('route', 'plan-check', './p.json').status, 0, '必须拒绝相对路径');
  assert.notEqual(run('route', 'review', 'start', '--dir', 'other').status, 0, '必须拒绝 --dir');

  // 3) 复查全流程：start → show → try(--plan) → done
  const pStart = run('route', 'review', 'start');
  assert.equal(pStart.status, 0, pStart.stderr);
  assert.match(pStart.stdout, /wish\.cmd route review show/, '考场内 start 应提示可执行命令');
  assert.doesNotMatch(pStart.stdout, /--dir/, '考场内提示不得包含禁用的 --dir 参数');
  const pShow = run('route', 'review', 'show', '--no-png');
  assert.equal(pShow.status, 0, pShow.stderr);
  const pTry = run('route', 'review', 'try', '--goal', '测试局部规划试改', '--plan', 'p.json', '--no-png');
  assert.equal(pTry.status, 0, pTry.stderr);
  assert.notEqual(run('route', 'review', 'try', '--goal', '路径越界', '--plan', '../p.json').status, 0, 'try 必须拒绝路径参数');
  const pDone = run('route', 'review', 'done', '--reason', '合成小题复查完成');
  assert.equal(pDone.status, 0, pDone.stderr);

  // 记录.jsonl 记入了所有命令
  const logs = fs.readFileSync(path.join(dir, '记录.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(logs.some((e) => e.命令 === 'route review start'));
  assert.ok(logs.some((e) => e.命令 === 'route review done'));

  // 4) 评分：输出程序笨摆放 + 同一摆放默认布线（1方案）+ 改线后最终版（共 3 列，选手占 2 列）
  const outOk = path.join(root, 'score-c-ok');
  score(file, { pack: dir, out: outOk, name: 'Model-C' });
  const cols = read(path.join(outOk, '评分.json'));
  assert.equal(cols.length, 3);
  assert.match(cols[0].name, /1方案/);
  assert.match(cols[1].name, /同一摆放 \+ 默认布线（1方案）/);
  assert.match(cols[2].name, /改线后的最终版/);
  assert.deepEqual(cols[0].stats, cols[1].stats);

  // 5) 改了 placement.json 却没有重新 start → 评分必须拒绝！
  const moved = rows.map((r, i) => (i === 0 ? { ...r, x: r.x + 15 } : r));
  fs.writeFileSync(file, json(moved));
  assert.throws(() => score(file, { pack: dir, out: path.join(root, 'score-c-bad'), name: 'Model-C' }), /不一致|重新运行 route review start/);

  // 6) start 最多 3 次：之前记录中已有 2 次 start（1 次因 --dir 被拒 + 1 次成功），再 start 1 次为第 3 次成功，第 4 次被拒
  assert.equal(run('route', 'review', 'start').status, 0);
  const p4 = run('route', 'review', 'start');
  assert.notEqual(p4.status, 0, '第 4 次 start 必须被拒');
  assert.match(p4.stderr, /最多 3 次/);
});

test('04e-审核第2节：改线说明.md 的全部 JSON 示例与正文写法均通过 schema 校验；残留死锁自动接管并记中断、运行中锁拒绝且不报 EEXIST', async t => {
  const { dir, rows, file } = setup(t, 'C');
  const guide = fs.readFileSync(path.join(dir, '改线说明.md'), 'utf8');

  const task = fs.readFileSync(path.join(dir, '任务说明.md'), 'utf8');
  const examples = [...task.matchAll(/place check --zoom "([^"]+)"/g)];
  assert.equal(examples.length, 2);
  for (const [, zoom] of examples) assert.equal(parseRegion(zoom, load(dir).board).kind, 'grid');
  assert.match(task, /图和清单只说明现状，不代表评分结论，飞线短不等于一定好布/);

  // (a) 提取改线说明.md 中所有 ```json 代码块以及行内 JSON 片段并逐一跑真实 schema 校验
  const blocks = [...guide.matchAll(/```json\r?\n([\s\S]*?)```/g)];
  assert.equal(blocks.length, 2, '改线说明.md 应包含 edits 与 route-plan 两段完整 JSON 示例');
  const editsExample = JSON.parse(blocks[0][1]);
  assert.deepEqual(validateWith('route-edits', editsExample), [], 'edits 示例必须通过 route-edits 校验');
  const planExample = JSON.parse(blocks[1][1]);
  assert.deepEqual(validateWith('route-plan', planExample), [], 'plan 示例必须通过 route-plan 校验');

  // 正文行内提到的每一种写法（rip: target/targets/between/region，draw: points/vias/引用，route: layer/layers/via/corridor/maxVias，plan: 三种区域）
  const inlineOps = [...guide.matchAll(/`(\{"op":[^`]+\})`/g)].map((m) => JSON.parse(m[1]));
  assert.ok(inlineOps.length >= 2, '正文应含 rip between/region 行内写法示例');
  for (const op of inlineOps) {
    assert.deepEqual(validateWith('route-edits', { version: 1, routesHash: '1122334455667788', edits: [op] }), []);
  }
  const allProseEdits = {
    version: 1,
    routesHash: '1122334455667788',
    edits: [
      { op: 'rip', target: 't5.1', reason: '单段删除' },
      { op: 'rip', targets: ['t5', 'v1', 'v2'], reason: '多目标删除' },
      { op: 'rip', net: 'SIG1', between: ['U1.1', 'J1.2'], reason: '按两焊盘间删除' },
      { op: 'rip', net: 'SIG1', region: '@B2:D3', reason: '按区域删除' },
      { op: 'draw', net: 'SIG1', layer: 1, width: 10, points: ['U1.1', [210, 310], 'v1', 't2'], vias: [{ at: [300, 310] }], reason: '手画含引用与过孔' },
      { op: 'route', net: 'SIG2', from: 'U1.2', to: 'R1.1', layer: 1, reason: 'route 单层 layer 写法' },
      { op: 'route', net: 'SIG2', from: 'U1.2', to: 'R1.1', layers: [1], via: [[320, 260]], corridor: '@B2:D3', maxVias: 0, reason: 'route 全可选项写法' }
    ]
  };
  assert.deepEqual(validateWith('route-edits', allProseEdits), []);
  const allProsePlan = {
    version: 1,
    layers: { 1: { role: 'signal', direction: 'h', reason: '顶层' }, 2: { role: 'gnd-priority', direction: 'h', reason: '底层' } },
    nets: [
      { net: 'PWR5', layer: 2, strict: false, corridor: 'edge:top/150', order: 1, reason: '板边通道' },
      { net: 'SIG1', layer: 1, strict: true, maxVias: 0, corridor: '@B2:E3', waypoints: [[350, 310]], reason: '网格通道' }
    ],
    chains: [{ net: 'PWR5', pads: ['J1.1', 'C1.1', 'U1.8'], strict: true, reason: '串珠' }],
    avoid: [{ region: [260, 180, 440, 260], layer: 2, mode: 'soft', reason: '矩形避让' }],
    locks: [{ net: 'CLK', reason: '锁定' }]
  };
  assert.deepEqual(validateWith('route-plan', allProsePlan), []);

  // (b) 锁文件恢复测试：写一个已退出子进程的 PID 作为残留死锁 → 自动接管并记“上一条命令被中断”，且不计入 try/start 次数
  fs.writeFileSync(file, json(rows));
  const lockFile = path.join(dir, '记录.jsonl.lock');
  const logFile = path.join(dir, '记录.jsonl');
  const deadProc = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
  const deadPid = deadProc.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, cmd: 'place try', startedAt: new Date(Date.now() - 5000).toISOString() }) + '\n');
  assert.match(attempt(dir, 'check'), /^合法/);
  const snapshot = task.match(/`(摆放历史\/\d+\.json)`/)[1];
  assert.deepEqual(read(path.join(dir, snapshot)), rows);
  assert.equal(fs.existsSync(lockFile), false, '执行完后应释放锁');
  const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(entries.some((e) => e.说明 === '上一条命令被中断' && e.被中断PID === deadPid), '应记录上一条命令被中断');
  assert.equal(entries.filter((e) => e.命令 === 'try').length, 0, '被中断的 try 不得计入次数');

  // (c) 正在运行的进程（当前进程 process.pid）持锁 → 拒绝且提示友好信息，不暴露 EEXIST
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, cmd: 'place try', startedAt: new Date().toISOString() }) + '\n');
  try {
    assert.throws(
      () => attempt(dir, 'check'),
      (err) => /上一条命令还在运行，请等它结束/.test(err.message) && !/EEXIST/.test(err.message)
    );
  } finally {
    if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
  }
});

test('04e2：合法摆放的 PNG、SVG、编号与评分 MST 一致；B 不读走线、不试布', t => {
  const { dir, file, rows, data } = setup(t,'B');
  fs.writeFileSync(file,json(rows));
  fs.writeFileSync(path.join(dir,'routes.json'), 'invalid');
  const env = process.env.WISH_NO_BROWSER;
  t.after(() => { process.env.WISH_NO_BROWSER = env; });
  if (browserSetting === undefined) delete process.env.WISH_NO_BROWSER;
  // 模拟把临时目录指到报告目录，浏览器的 profile、扩展和 scoped_dir 不得漏到外面。
  const tmp = path.join(dir, 'reports');
  fs.mkdirSync(tmp);
  let text;
  const saved = process.env;
  try {
    process.env = { ...saved, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    text = attempt(dir,'check');
  } finally {
    process.env = saved;
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
  const svg = fs.readFileSync(path.join(dir,'摆放.svg'),'utf8');
  const stats = wires(buildContext(frame(data,rows)));
  assert.deepEqual(read(path.join(dir,'记录.jsonl')).指标,stats);
  assert.ok(text.includes(`非地 ${stats.非地飞线}（上次未知），地 ${stats.地飞线}`));
  assert.ok(text.split('\n').length <= 25);
  assert.doesNotMatch(svg, /<title>GND /);
  const numbered = [...svg.matchAll(/data-wire="([1-5])".*?<title>(.*?)<\/title>/g)];
  assert.equal(numbered.length, 3);
  for (const [,num,desc] of numbered) assert.ok(text.replaceAll('  ',' ').includes(`#${num} ${desc}`));
  const png = path.join(dir,'摆放.png');
  if (findHeadlessBrowser()) assert.equal(fs.readFileSync(png).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  else assert.match(text,/仅输出 SVG/);
  assert.ok(!fs.existsSync(path.join(dir,'预览.svg')));
});

test('04e2：复查、换序、放大、退回不重复存；非法摆放标红、漏摆不画，按上一轮算差值', t => {
  const {dir,file,rows,data} = setup(t);
  const env = process.env.WISH_NO_BROWSER;
  process.env.WISH_NO_BROWSER = '1';
  t.after(() => { process.env.WISH_NO_BROWSER = env; });
  const history = path.join(dir,'摆放历史'), png = path.join(dir,'摆放.png');
  const svg = () => fs.readFileSync(path.join(dir,'摆放.svg'),'utf8');
  const run = (a,zoom) => { fs.writeFileSync(file,json(a)); return attempt(dir,'check',zoom); };
  assert.match(run(rows), /001.json/);
  const first = svg();
  assert.match(run([...rows].reverse()), /001.json/);
  assert.equal(svg(),first);
  assert.match(run(rows,'@C3:F4'),/001.json/);
  assert.notEqual(svg(),first);
  const [c,j,r] = rows;
  assert.match(run([{...c,side:'bottom'},...rows.slice(1)]), /002.json[\s\S]*背面器件 1（\+1）/);
  const [x,y] = data.board.安装孔[0].at;
  fs.writeFileSync(png,'stale');
  assert.throws(() => run([{...c,x,y},{...j,x,y},{...r,x:-50}]), /错误 \d+ 项[\s\S]*仅输出 SVG[\s\S]*禁布区[\s\S]*重叠[\s\S]*出板[\s\S]*R2 缺失/);
  assert.ok(!fs.existsSync(png));
  for (const {ref} of [c,j,r]) assert.match(svg(), new RegExp(`data-ref="${ref}"[^>]+stroke="#dc172e"`));
  assert.match(svg(),/未摆：R2/);
  assert.doesNotMatch(svg(),/data-ref="R2"/);
  fs.writeFileSync(file,'{');
  assert.throws(() => attempt(dir,'check'),/未摆 4 个[\s\S]*不是合法的 JSON/);
  assert.doesNotMatch(svg(),/data-ref=/);
  fs.copyFileSync(path.join(history,'001.json'),file);
  assert.match(attempt(dir,'check'),/001.json/);
  assert.equal(svg(),first);
  assert.deepEqual(fs.readdirSync(history).sort(),['001.json','002.json']);
  assert.equal(fs.readFileSync(file,'utf8'),json(rows));
});

test('04e2：已摆器件集合改变时不报差值，数量相同但位号不同也不比较', t => {
  const { dir, file, rows } = setup(t);
  const checkRows = a => {
    fs.writeFileSync(file, json(a));
    try { return attempt(dir, 'check'); } catch (e) { return e.message; }
  };
  assert.match(checkRows([]), /上次未知/);
  for (const a of [rows, rows.slice(1), rows.slice(0, -1), rows]) {
    const line = checkRows(a).split('\n')[1];
    assert.match(line, /已摆器件不同，不比较/);
    assert.doesNotMatch(line, /（[+-]?\d|上次未知/);
  }
  assert.match(checkRows([...rows].reverse()), /非地 [\d.]+（0）/);
});

test('04e2：拒绝历史目录跳转、快照与图的硬链接', t => {
  const {dir,file,rows,root} = setup(t);
  fs.writeFileSync(file,json(rows));
  const history = path.join(dir,'摆放历史'), outside = path.join(root,'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside,history,'junction');
  assert.throws(() => attempt(dir,'check'),/普通目录/);
  assert.deepEqual(fs.readdirSync(outside),[]);
  fs.unlinkSync(history);
  fs.mkdirSync(history);
  const target = path.join(outside,'other');
  fs.writeFileSync(target,json(rows));
  for (const f of [path.join(history,'001.json'),path.join(dir,'摆放.png'),path.join(dir,'摆放.svg')]) {
    fs.rmSync(f,{force:true});
    fs.linkSync(target,f);
    assert.throws(() => attempt(dir,'check'),/独立普通文件/);
    assert.equal(fs.readFileSync(target,'utf8'),json(rows));
    fs.unlinkSync(f);
  }
});

test('04e2：背面非对称封装先镜像再旋转，缩放后的框、焊盘与 1 脚和布线图重合', t => {
  const {data,rows} = setup(t);
  data.parts[0].占位框.x1 = -95;
  data.parts[0].焊盘[0].at = [-32,7];
  Object.assign(rows[0],{x:700,y:700,rot:90,side:'bottom'});
  const ex = frame(data,rows), zoom = '@C3:F4';
  const { X,Y } = previewViewport(ex.design.board,{zoom});
  const {svg} = placementView(ex,{parts:data.parts,zoom}).image;
  const route = renderRouteSvg({...ex,zoom}).svg;
  for (const id of ['ref="C1"','pad="C1.1"','pad="C1.2"']) {
    const rect = svg.match(new RegExp(`data-${id} (x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+")`))[1];
    assert.ok(route.includes(`<rect ${rect}`),rect);
  }
  assert.ok(svg.includes(`data-pin1="C1" cx="${X(693)}" cy="${Y(732)}"`));
  assert.match(route,/>C1\.1<\/text>/);
});
