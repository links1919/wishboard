// wish sch：画原理图、改原理图。各子命令的实现在 src/sch/ 下。
import { InputError } from '../../lint/load.js';

const modules = {new:'cli-edit',show:'cli-edit',edit:'cli-edit',view:'cli-view',check:'cli-view',propose:'cli-board',status:'cli-board'};

export const command = {
  name:'sch', order:20, summary:'画原理图、改原理图：看引脚坐标、按改图文件写出新工程、出图、检查连接',
  usage:['node bin/wish.js sch new --name <名称> --out <新工程.epro2>','node bin/wish.js sch show <工程.epro2> [--ref U1,R2] [--json]',
    'node bin/wish.js sch edit <工程.epro2> --file <改图.json> --out <新工程.epro2>','node bin/wish.js sch view <工程.epro2> [--before <改前.epro2>] --out <图片名>',
    'node bin/wish.js sch check <工程.epro2> [--before <改前.epro2>]',
    'node bin/wish.js sch propose --board <板目录> --file <改图.json> [--from vN] [--note 说明]','node bin/wish.js sch status --board <板目录>'],
  options:['改图.json 的写法见 docs/schematic.md；edit 永远写新文件，不改输入'],
  examples:['node bin/wish.js sch show 原理图.epro2 --ref U1'],
  exit:'0 正常；1 检查有错误；2 输入错误',
  async run([op,...args],io) {
    if (!modules[op]) throw new InputError('需要 '+Object.keys(modules).join('、'));
    const {run} = await import(`../../sch/${modules[op]}.js`);
    try { return await run(op,args,io); }
    catch (e) { throw e instanceof InputError ? e : new InputError(e.code==='ENOENT' ? '文件还不存在：'+e.path : e.message); }
  }
};
