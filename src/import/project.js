// 打开 .epro2 工程：zip → project2.json + .epru 记录流 → 文档列表。
// 按扩展名找 .epru（zip 里的文件名可能是 GBK，也可能是 UTF-8，不依赖文件名内容）。只读。
import fs from 'node:fs';
import { readZipEntries } from './zip.js';
import { parseEpru } from './epru.js';

export class ImportError extends Error {
  constructor(message, code = 'IMP-E00') {
    super(message);
    this.name = 'ImportError';
    this.code = code;
  }
}

/**
 * @param {Buffer|string} source 文件路径或 .epro2 的字节
 * @returns {{title: string, editorVersion: string|null, docs: object[], parseErrors: string[], files: Array<{name, size}>, epruName: string}}
 */
export function openProject(source, maxOutputLength) {
  const buf = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
  let entries;
  try { entries = readZipEntries(buf, { maxOutputLength }); } catch (e) { throw new ImportError(`不是有效的 .epro2（zip 读取失败）：${e.message}`, 'IMP-E01'); }
  const epru = entries.filter((e) => /\.epru$/i.test(e.name));
  if (epru.length === 0) throw new ImportError('.epro2 里没有 .epru 记录流文件', 'IMP-E02');
  if (epru.length > 1) throw new ImportError(`.epro2 里有 ${epru.length} 个 .epru 文件，暂只支持一个：${epru.map((e) => e.name).join('、')}`, 'IMP-E03');
  let meta = {};
  const pj = entries.find((e) => /(^|\/)project2\.json$/i.test(e.name));
  if (pj) { try { meta = JSON.parse(pj.data().toString('utf8')); } catch { meta = {}; } }
  const { docs, errors } = parseEpru(epru[0].data().toString('utf8'));
  return {
    title: String(meta.title || ''), editorVersion: meta.editorVersion || null,
    docs, parseErrors: errors,
    files: entries.map((e) => ({ name: e.name, size: e.size })), epruName: epru[0].name
  };
}
