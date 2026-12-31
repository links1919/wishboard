import path from 'node:path';
import fs from 'node:fs';
import { parseArgs } from '../args.js';
import { InputError } from '../../lint/load.js';
import { read } from '../../exam/pack.js';
import { updateNets } from '../../stages/nets.js';
import { progress, inspect, back } from '../../stages/progress.js';

function status(p) {
  return [`画板五步 ${p.当前}/5`,...p.步骤.map((s,i) =>
    `${i+1} ${s.名称}：${s.状态}` + (s.状态 === '已过关' ? ` · ${s.确认人} ${s.过关时间}` : ''))].join('\n');
}
async function execute(name,argv,io) {
  if (name === 'new') {
    const a = parseArgs(argv,{values:['board'],positional:1}), file = a._[0];
    if (!file) throw Error('需要原理图副本.epro2');
    if (!fs.existsSync(file)) throw Error(`工程还不存在：${file}`);
    const { importBoard, remember } = await import('../../ui/library.js');
    const ctx = importBoard(path.basename(file),fs.readFileSync(file),undefined,a.board,file);
    fs.mkdirSync(ctx.dir,{recursive:true});
    remember(ctx);
    const dir = ctx.placeDir || path.dirname(ctx.reviewDir);
    io.stdout(`已建板：${dir}\n${status(progress(dir))}`);
    return 0;
  }
  const op = argv[0], all = op==='check' && argv.includes('--all'), extra = {check:'stage',back:'to',set:'file',size:'file',next:'note'}[op];
  const a = parseArgs(argv.slice(1).filter(s=>s!=='--all' || !all),{values:extra ? ['board',extra] : ['board']});
  if (!a.board) throw Error('需要 --board <板目录>');
  const dir = path.resolve(a.board), p = op === 'next' ? null : progress(dir);
  if (name === 'nets') {
    if (!['suggest','set','show'].includes(op)) throw Error('需要 suggest、show 或 set');
    if (op === 'set' && !a.file) throw Error('需要 --file 角色.json');
    const entries = op === 'show' ? read(path.join(dir,'电路要点.json')).网络 : updateNets(dir,a.file ? read(a.file) : undefined);
    const items = Object.entries(entries).sort(([,x],[,y]) => (x.状态 === '确定') - (y.状态 === '确定'));
    io.stdout(items.map(([n,e]) => `${e.状态} ${n}：${e.角色}${e.线宽 ? ` ${e.线宽} mil` : ''} · ${e.来源} · ${e.理由}`).join('\n') || '没有关键网络');
  } else if (op === 'size') {
    const {resize,dimensions}=await import('../../stages/size.js');
    io.stdout(JSON.stringify(a.file ? resize(dir,read(a.file)) : dimensions(read(path.join(dir,'板子.json')))));
  } else if (op === 'finish') {
    const {finish} = await import('../../stages/finish.js');
    if (p.当前!==5) throw Error('请先在看板确认前面的步骤，再生成交付结果');
    const result = finish(dir);
    io.stdout([result.conclusion,...result.steps.map(s=>[s.name,s.status,s.detail].join(' · ')),
      ...result.issues.map(i=>i.line),...result.advice.map(i=>(i.rule==='WL-RTE-001'?'🔴 ':'')+'建议 '+i.line),result.out,path.join(dir,'终审报告.md')].filter(Boolean).join('\n'));
    return result.ok ? 0 : 1;
  } else if (op === 'check') {
    const c = inspect(dir,a.stage === undefined ? undefined : Number(a.stage));
    const tips = c.items.filter(i=>i.advice), brief = i=>i.label+' '+i.detail.replace(/^(must|should|advisory)，/,'').split(/[，。]/)[0].slice(0,40);
    // 建议的全文很长，反复检查时只列标题。
    io.stdout([`第 ${c.n} 步 ${c.name}`,...(all ? c.items : c.items.filter(i=>!i.advice || ['WL-RTE-001','换过引脚'].includes(i.label))).map(i => i.advice ? (i.label==='WL-RTE-001'?'🔴 ':'')+'建议 · '+i.label+' '+i.detail : `${i.unchecked ? '没做' : i.ok ? '通过' : '未通过'} · ${i.label}` + (i.unchecked ? `：${i.detail}` : i.ok ? '' : `：${i.detail}；${i.command}`)),
      ...(all || !tips.length ? [] : ['另有 '+tips.length+' 条建议，不影响过关，加 --all 看位置和改法：'+tips.map(brief).join('；')])].join('\n'));
    return c.ok ? 0 : 1;
  } else if (op === 'next') {
    const {nextStep} = await import('../../ui/live.js');
    io.stdout(await nextStep(dir,a.note));
  } else if (op === 'pass') throw Error('请在看板点「确认，继续」，命令行不能代确认');
  else if (op === 'back') io.stdout(status(back(dir,Number(a.to))));
  else if (op === 'status') io.stdout(status(p));
  else throw Error('需要 status、check、next、finish、pass 或 back');
  return 0;
}
export const commands = [
  ['new','从原理图副本在“我的板子”里建板',['<副本.epro2> [--board 板名]'],'board.epro2'],
  ['nets','建议、查看或确认电路要点',['suggest --board <目录>','show --board <目录>','set --board <目录> --file 角色.json'],'show --board work/board'],
  ['stage','画板五步：查看、检查、终审、确认或退回',['size --board <目录> [--file 尺寸.json]','status --board <目录>','check --board <目录> [--stage N] [--all]','next --board <目录> [--note 取舍]（看板连接的 AI 用，停给用户看的步骤不能用）','finish --board <目录>','back --board <目录> --to N'],'status --board work/board']
].map(([name,summary,forms,example]) => ({ name,summary,usage:forms.map(s => `node bin/wish.js ${name} ${s}`),
  options:[name === 'new' ? '--board 板名：多板工程必填' : '--board 目录：含进度.json 的板目录，详见 docs/stages.md'],
  examples:[`node bin/wish.js ${name} ${example}`],exit:'0 成功；1 检查未通过；2 输入或操作错误',
  async run(argv,io) {
    try { return await execute(name,argv,io); } catch (e) { throw new InputError(e.message); }
  }
}));
