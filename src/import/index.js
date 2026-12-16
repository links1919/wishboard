// 导入嘉立创 EDA 专业版工程（.epro2）：公共接口。任务 04c 的客户端回读也用这里的 openProject / readSchematic / readPcb。
//
//   const r = importProject('x.epro2', { netlist: 'sch', allowNetlistDiff: false });
//   r.design / r.geometry / r.report   —— 总是会生成（网表不一致时也生成，方便检查差别）
//   r.ok === false 且 r.errors 非空   —— 网表不一致（IMP-E10）等需要人确认的问题
//   writeImport(r, outDir)             —— 写 design.json、geometry.json、import-report.json、import-report.md
import fs from 'node:fs';
import path from 'node:path';
import { openProject, selectBoard, ImportError } from './project.js';
import { readSchematic } from './schematic.js';
import { readPcb } from './pcb.js';
import { buildRefMap, pcbNetlist, compareNetlists, describeDifferences } from './compare.js';
import { buildProject } from './build.js';
import { buildReport, formatReportMd, baseName } from './report.js';
import { formatJson } from '../util/json.js';

export { openProject, readSchematic, readPcb, ImportError, buildRefMap, pcbNetlist, compareNetlists, describeDifferences, buildProject, buildReport, formatReportMd };

/**
 * @param {string|Buffer} source .epro2 路径或字节
 * @param {{board?: string, maxOutputLength?: number, netlist?: 'sch'|'pcb', labelAlias?: 'none'|'slash', powerAlias?: 'none'|'flag', allowNetlistDiff?: boolean}} [options] labelAlias、powerAlias 默认都开（slash、flag）
 */
export function importProject(source, options = {}) {
  const project = selectBoard(openProject(source, options.maxOutputLength), options.board);
  const sch = readSchematic(project, { labelAlias: options.labelAlias, powerAlias: options.powerAlias });
  if (!sch.parts.length) throw new ImportError('工程里没有带位号的原理图器件（SCH_PAGE 里没有 COMPONENT），无法导入', 'IMP-E04');
  const pcb = readPcb(project, sch.lib);
  const refmap = pcb ? buildRefMap(sch.parts, pcb.comps) : null;
  const pcbNets = pcb ? pcbNetlist(pcb, refmap) : null;
  let cmp = null;
  if (pcb && pcbNets.nets.length) {
    const ignore = new Set([...refmap.schOnly, ...refmap.pcbOnly]);
    cmp = compareNetlists(sch.nets, pcbNets.nets, { ignoreRefs: ignore });
  }
  const built = buildProject({ project, sch, pcb, lib: sch.lib, refmap, pcbNets, cmp, options });
  const sourceName = typeof source === 'string' ? baseName(source) : null;
  const report = buildReport({ project, sch, pcb, refmap, pcbNets, cmp, built, options, sourceName });
  const errors = [];
  if (cmp && !cmp.ok && !options.allowNetlistDiff) {
    const msg = `原理图与 PCB 的网表不一致（${cmp.differences.length} 组差别）；PCB 可能没有从原理图更新，或原理图改过没同步。差别：\n  - ${describeDifferences(cmp).join('\n  - ')}\n确认后加 --allow-netlist-diff 继续（design.json 取自${built.info.source === 'pcb' ? ' PCB' : '原理图'}网表，--netlist pcb|sch 可以换）`;
    errors.push({ code: 'IMP-E10', message: msg });
  }
  report.errors = errors.map((e) => `${e.code}：${e.message}`);
  return { ok: errors.length === 0, errors, design: built.design, geometry: built.geometry, report, info: built.info, project, sch, pcb, refmap, cmp };
}

/** 写出结果。outDir 不存在时创建。返回写出的文件路径。 */
export function writeImport(result, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const files = {
    design: path.join(outDir, 'design.json'), geometry: path.join(outDir, 'geometry.json'),
    reportJson: path.join(outDir, 'import-report.json'), reportMd: path.join(outDir, 'import-report.md')
  };
  fs.writeFileSync(files.design, formatJson(result.design));
  fs.writeFileSync(files.geometry, formatJson(result.geometry));
  fs.writeFileSync(files.reportJson, formatJson(result.report));
  fs.writeFileSync(files.reportMd, formatReportMd(result.report));
  return files;
}
