import { parseArgs } from '../args.js';
import { InputError, loadDesign, loadGeometry } from '../../lint/load.js';

export const command = {
  name: 'export-epro2', order: 84,
  summary: '把摆放和铜写入嘉立创专业版工程副本，离线读回比对',
  usage: ['node bin/wish.js export-epro2 --design design.json --geometry geometry.json --base 原始.epro2 --out 新.epro2 [--title 名称] [--board 板名]'],
  options: ['--base 底稿（只读）', '--out 新文件（不覆盖）', '--title 可选的新工程名', '--board 多板工程要写回的板名，默认取导入时选的那块'],
  examples: ['node bin/wish.js export-epro2 --design work/import/design.json --geometry work/import/geometry.json --base test/fixtures/import/mini.epro2 --out work/mini-new.epro2'],
  notes: ['示例先按 wish import --help 中的例子生成 work/import。', '不启动客户端。打开后需重建铺铜并正式检查 DRC，见 docs/import.md。'],
  exit: '0 离线比对通过；1 读回失败（另存 .invalid）；2 输入或文件错误',
  async run(argv, io) {
    const required = ['design', 'geometry', 'base', 'out'];
    const a = parseArgs(argv, { values: [...required, 'title', 'board'] });
    for (const k of required) if (!a[k]) throw new InputError(`export-epro2 需要 --${k}`);
    const { exportEpro2 } = await import('../../import/export.js');
    try {
      const result = exportEpro2({ ...a, design: loadDesign(a.design), geometry: loadGeometry(a.geometry) });
      io.stdout(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    } catch (e) { throw new InputError(e.message); }
  }
};
