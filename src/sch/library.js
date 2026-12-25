// 本机器件库：<WISHBOARD_HOME>/器件库/C编号.json，一个器件一个文件。这里只读写缓存和从工程里抠器件，不启动客户端。
import fs from 'node:fs';
import path from 'node:path';
import { home } from '../ui/library.js';
import { ensureDir, read, save } from '../util/atomic.js';
import { readZipEntries } from '../import/zip.js';
import { parseEpru, liveRecords, splitHead } from '../import/epru.js';

export function normCode(code) {
  const c = String(code).trim().toUpperCase();
  if (!/^C\d+$/.test(c)) throw Error(`器件编号应是 C 加数字（如 C2286），收到 ${code}；不知道编号用 wish part search <型号>`);
  return c;
}

const partFile = (code) => path.join(home(), '器件库', `${normCode(code)}.json`);

export function cachedPart(code) { return read(partFile(code)); }

export function partOf(code) {
  const part = cachedPart(code);
  if (!part) throw Error(`本机器件库里没有 ${normCode(code)}：先运行 wish part get ${normCode(code)}`);
  return part;
}

export function savePart(part) {
  ensureDir(path.join(home(), '器件库'));
  save(partFile(part.code), part);
}

/** DOCHEAD 里有登录账号的昵称、头像和客户端编号，去掉后再缓存。 */
function scrub(line) {
  const [head, rest] = splitHead(line);
  const body = JSON.parse(rest.replace(/\|$/, ''));
  delete body.user;
  if ('client' in body) body.client = '';
  return `${head}||${JSON.stringify(body)}|`;
}

const meta = (doc) => doc.records.get('META\u0001META')?.body ?? {};

function pinsOf(doc) {
  const attrs = new Map();
  for (const { body } of liveRecords(doc, 'ATTR')) {
    if (!attrs.has(body.parentId)) attrs.set(body.parentId, {});
    attrs.get(body.parentId)[body.key] = body.value;
  }
  const pins = liveRecords(doc, 'PIN').map(({ id, body }) => ({
    num: String(attrs.get(id)?.['Pin Number'] ?? ''), name: String(attrs.get(id)?.['Pin Name'] ?? ''),
    at: [body.x, body.y], part: body.partId
  }));
  return pins.sort((a, b) => a.num.localeCompare(b.num, 'en', { numeric: true }));
}

/** 从客户端导出的 .epro2 里取出这些编号的器件。没有的编号不在结果里。 */
export function extractParts(epro2, codes) {
  const epru = readZipEntries(epro2).find((e) => /\.epru$/i.test(e.name));
  if (!epru) throw Error('导出的工程里没有记录流');
  const text = epru.data().toString('utf8');
  const lines = text.split(/\r?\n/);
  const { docs } = parseEpru(text);
  const byId = new Map(docs.map((d) => [`${d.docType}:${d.uuid}`, d]));
  const textOf = (doc) => {
    const end = docs[doc.index + 1]?.lineIndex ?? lines.length;
    return [scrub(lines[doc.lineIndex]), ...lines.slice(doc.lineIndex + 1, end).filter((l) => l.trim())].join('\n');
  };
  const out = {};
  for (const code of codes) {
    const dev = docs.find((d) => d.docType === 'DEVICE' && meta(d).attributes?.['Supplier Part'] === code);
    if (!dev) continue;
    const a = meta(dev).attributes;
    const sym = byId.get(`SYMBOL:${a.Symbol}`);
    if (!sym) continue;
    const foot = byId.get(`FOOTPRINT:${a.Footprint}`);
    const ref = /^=\{(.+)\}$/.exec(a.Name || '');
    const used = [dev, sym, foot].filter(Boolean);
    out[code] = {
      code, name: a['Manufacturer Part'] || meta(dev).title,
      value: String(a.Value || (ref ? a[ref[1]] : a.Name) || a['Manufacturer Part'] || meta(dev).title),
      prefix: String(a.Designator || 'U?').replace(/\?.*$/, '') || 'U',
      device: dev.uuid, symbol: sym.uuid, footprint: foot?.uuid ?? null,
      package: a['Supplier Footprint'] || (foot ? meta(foot).title : '') || '',
      description: a.Description || a['LCSC Part Name'] || '',
      parts: liveRecords(sym, 'PART').map((r) => r.id),
      docs: used.map((d) => ({ type: d.docType, uuid: d.uuid, text: textOf(d) })),
      pins: pinsOf(sym)
    };
  }
  return out;
}
