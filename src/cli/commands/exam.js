import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';

async function exam([cmd,...args],io) {
  try {
    const { pack, load, json, read, external } = await import('../../exam/pack.js');
    if (cmd === 'pack') {
      const a = parseArgs(args,{ positional: 1, flags: ['group'], values: ['out','mode','hole-edge-mm','hole-drill-mm','hole-pad-mm'] });
      if (!a._[0] || !a.out) throw Error('需要原理图副本和 --out 新目录');
      const holes = {};
      for (const key of ['edge','drill','pad']) {
        const v = a[`hole-${key}-mm`];
        if (v !== undefined) holes[key] = Number(v);
      }
      io.stdout(pack(a._[0],a.out,a.mode,holes,a.group).join('、'));
    } else if (cmd === 'baseline' && args.length === 1) {
      const { baseline } = await import('../../exam/placement.js');
      const dir = external(args[0]), file = path.join(dir,'placement.json');
      if (read(file).some(p => p.x !== null || p.y !== null || p.rot !== null || p.side !== null)) throw Error('只能填空模板');
      fs.writeFileSync(file,json(baseline(load(dir))));
      io.stdout('已填写程序笨摆放');
    } else throw Error('需要 pack 或 baseline');
    return 0;
  } catch (e) { throw new InputError(e.message); }
}

async function place([cmd,...args],io) {
  let footer;
  const status = text => { footer = text; };
  if (cmd === 'check' && args[0] === '--place') {
    const a = parseArgs(args,{values:['place','zoom']});
    const { checkBoard } = await import('../../exam/run.js');
    try { io.stdout(checkBoard(path.resolve(a.place),a.zoom)); return 0; }
    catch (e) { io.stderr(e.message); return 1; }
  }
  if (cmd==='try' && args.includes('--place')) {
    const a = parseArgs(args,{values:['place','file']});
    const {tryFile,tryFiles} = await import('../../placement/modules.js');
    const files = a.file?.split(',').filter(Boolean) ?? [];
    try { io.stdout(files.length>1 ? await tryFiles(path.resolve(a.place),files) : tryFile(path.resolve(a.place),files[0])); return 0; }
    catch (e) { io.stderr(e.message); return 1; }
  }
  if (cmd==='pins') {
    const a = parseArgs(args,{values:['place','file','set','note'],flags:['try','apply']});
    if (!a.place) throw new InputError('需要 --place <板目录>');
    if (a.apply && a.file) throw new InputError('--apply 按当前摆放写回。先用 place propose 交这版摆放，再运行 place pins --apply');
    const {planPins,pinsText,applyPins} = await import('../../stages/pins.js');
    const dir = path.resolve(a.place);
    try {
      const plan = planPins(dir,{file:a.file && path.resolve(a.file),wish:a.set && JSON.parse(fs.readFileSync(a.set,'utf8').replace(/^\uFEFF/,''))});
      io.stdout(pinsText(plan));
      if (a.try) {
        const {tryFile} = await import('../../placement/modules.js');
        io.stdout('换脚后试布：'+tryFile(dir,a.file && path.resolve(a.file),plan.next));
      }
      if (a.apply && plan.plan.size) {
        const done = applyPins(dir,plan.plan,a.note);
        io.stdout(['已写回原理图 '+done.v+' 和这块板，引脚对照表在 sch/换脚对照.md。汇报时告诉用户换了哪些脚、程序要改哪里',
          ...done.todo.map(i=>'第 1 步要补：'+i.label+'：'+i.detail+'；'+i.command)].join('\n'));
      }
      return 0;
    } catch (e) { io.stderr(e.message); return 1; }
  }
  if (['start','check','try'].includes(cmd)) {
    if (args.length && !(cmd === 'check' && args.length === 2 && args[0] === '--zoom' && /^@[A-Z]+\d+(?::[A-Z]+\d+)?$/i.test(args[1]))) {
      throw new InputError('只允许 start、place check [--zoom @C3:F4] 或 place try');
    }
    const { attempt } = await import('../../exam/run.js');
    try { io.stdout(attempt(process.cwd(),cmd,args[1],status)); return 0; }
    catch (e) { io.stderr(e.message); return 1; }
    finally { if (footer) io.stderr(footer); }
  }
  if (cmd === 'modules') {
    const a = parseArgs(args,{values:['place','out','file']});
    if (!a.place) throw new InputError('需要 --place <板目录>');
    const { modulesFile } = await import('../../placement/modules.js');
    try {
      const {out,failed,feedback} = modulesFile(path.resolve(a.place),a.out,a.file);
      io.stdout(feedback);
      io.stdout('候选：'+out+(failed.length?'；未找到位置：'+failed.join('、'):''));
      return failed.length ? 1 : 0;
    } catch (e) { io.stderr(e.message); return 1; }
  }
  if (['group','arrange','move-group','_group'].includes(cmd)) {
    const internal = cmd === '_group';
    if (internal) {
      if (args.shift() !== 'place' || !['group','arrange'].includes(args[0])) throw new InputError('只允许 place group 或 arrange');
      cmd = args.shift();
    }
    const { attempt, arrangeFile } = await import('../../exam/run.js');
    try {
      const a = internal ? { argv:args } : parseArgs(args, {
        group:{values:['choose','place'],flags:['reset']},
        arrange:{values:['only','side','place','file','out','targets'],flags:['redo']},
        'move-group':{values:['place','file','out','group','by','to','rotate']}
      }[cmd]);
      if (!internal && !a.place) throw Error('需要 --place <摆放目录>');
      if (cmd === 'group' && a.place && fs.existsSync(path.join(a.place,'进度.json'))) {
        if (a.choose !== undefined && a.reset) throw Error('--reset 和 --choose 不能一起用');
        const { read } = await import('../../exam/pack.js');
        const { choose } = await import('../../stages/nets.js');
        const groups = choose(a.place,a.choose ? read(a.choose) : {},a.reset);
        io.stdout(`已写分组.json、分组.md，${groups.主件.length} 个主件。`);
        return 0;
      }
      if (!internal && cmd !== 'group') {
        if (cmd === 'move-group' && !a.group) throw Error('需要 --group <主件>');
        if (!a.file || !a.out) throw Error('--file 和 --out 必须一起用');
        const result = arrangeFile(path.resolve(a.place), a);
        io.stdout(result.text);
        return result.ok ? 0 : 1;
      }
      io.stdout(attempt(path.resolve(a.place || '.'), cmd, null, status, a));
      return 0;
    } catch (e) { io.stderr(e.message); return 1; }
    finally { if (footer) io.stderr(footer); }
  }
  if (cmd === '_route') {
    const { examRoute } = await import('../../exam/run.js');
    try {
      const r = await examRoute(process.cwd(), args, status);
      if (r && r.text) io.stdout(r.text);
      return r && r.ok === false ? 1 : 0;
    } catch (e) {
      io.stderr(e.message);
      return 1;
    } finally { if (footer) io.stderr(footer); }
  }
  if (cmd === 'propose') {
    const a = parseArgs(args,{ values: ['place','request','issue','file','reason'] });
    if (!a.place || !!a.request !== !!a.issue || !a.file) throw new InputError('需要 --place <摆放目录> [--request rN --issue N] [--reason 说明] --file <新摆放.json>');
    const { propose } = await import('../../ui/place.js');
    const { oneGo } = await import('../../ui/live.js');
    try { io.stdout(propose(path.resolve(a.place), { free: oneGo(path.resolve(a.place)), request: a.request, reason:a.reason, issue: a.issue, file: path.resolve(a.file) })); return 0; }
    catch (e) { throw new InputError(e.message); }
  }
  if (cmd !== 'score') throw new InputError('需要 start、check、try、propose 或 score');
  const a = parseArgs(args,{ positional: 1, values: ['pack','ref','out','name','others','variants'] });
  if (!a._[0] || !a.pack) throw new InputError('需要 placement.json 和 --pack 考场目录');
  const { score } = await import('../../exam/score.js');
  try { io.stdout(score(a._[0],a)); return 0; }
  catch (e) { throw new InputError(e.message); }
}

export const commands = [
  { name: 'exam', summary: '生成离线考场或填写下限基线（组织者用）', usage: ['node bin/wish.js exam pack <副本.epro2> --out <新目录> [--mode A|B|C] [--group] [--hole-edge-mm 数值] [--hole-drill-mm 数值] [--hole-pad-mm 数值]', 'node bin/wish.js exam baseline <空考场目录>'], options: ['--group 默认关；只给弱模型开启分组和自动摆小件，强模型不开。'], examples: ['node bin/wish.js exam pack --help'], run: exam },
  { name: 'place', summary: '检查、试布、给看板提新摆放或考后评分', usage: ['node bin/wish.js place start', 'node bin/wish.js place check [--place <板目录>] [--zoom @C3:F4]', 'node bin/wish.js place try [--place <板目录> [--file <候选.json>[,<候选2.json>…]]]', 'node bin/wish.js place pins --place <板目录> [--file <候选.json>] [--set <换法.json>] [--try] [--apply [--note 说明]]', 'node bin/wish.js place group --place <目录> [--choose <文件>|--reset]', 'node bin/wish.js place modules --place <板目录> [--file <主件种子.json>] [--out <候选.json>]', 'node bin/wish.js place arrange --place <目录> --file <出发摆放.json> --out <新摆放.json> [--targets <文件>] [--only <主件> [--side top|bottom]] [--redo]', 'node bin/wish.js place move-group --place <目录> --file <摆放> --out <新摆放> --group <主件> (--by dx,dy | --to x,y) [--rotate 90|180|270]', 'node bin/wish.js place propose --place <摆放目录> [--request rN --issue N] [--reason 说明] --file <新摆放.json>', 'node bin/wish.js place score <placement.json> --pack <目录> [--ref <工程>] [--out <新目录>] [--name <名称>] [--others <清单>]'], options: [
    '考场独立摆：.\\wish.cmd place arrange 直接改 placement.json，检查合法后存快照。',
    '看板改方案：--file 与 --out 一起用，可同一路径，覆盖输出。只检查、不编号、不计次；再用 place propose 提交候选。'
  ], examples: ['node bin/wish.js place check --help'], run: place }
];
