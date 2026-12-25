// 新建空工程：一页带 A4 图框的空原理图 + 一块空板。另外提供最小的电源、地符号。
// 符号都是自己画的，不取自器件库，也不带任何个人信息。文件坐标 y 向下，1 单位 = 10 mil。
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { findSkill } from '../verify/official.js';
import { writeZip } from '../client/zip.js';

const PART = 'pid8a0e77bacb214e';
const nulls = { color: null, fillColor: null, fontFamily: null, fontSize: null, strikeout: null, underline: null, italic: null, fontWeight: null };
const record = (type, ticket, id, body) => `${JSON.stringify({ type, ticket, id })}||${JSON.stringify(body)}|`;
const docHead = (docType, uuid) => `${JSON.stringify({ type: 'DOCHEAD', ticket: 1 })}||${JSON.stringify({ docType, client: '0000000000000000', uuid, updateTime: 1, version: '1', editVersion: '4.1.126', user: {} })}|`;

/** 按顺序编号写一个文档。rows：[类型, id, 内容]。 */
const docText = (docType, uuid, rows) => [docHead(docType, uuid), ...rows.map(([type, id, body], i) => record(type, i + 2, id, body))].join('\n') + '\n';
const symbolAttr = (key, value, parentId, more = {}) => ({ partId: PART, groupId: '', locked: false, zIndex: 1, parentId, key, value, keyVisible: false, valueVisible: false,
  x: null, y: null, rotation: 0, ...nulls, align: 'LEFT_BOTTOM', ...more });

export function powerDocs(kind) {
  const down = kind === 'down', symbol = down ? '776973680000000a' : '776973680000000b', device = down ? '776973680000000c' : '776973680000000d';
  const title = down ? 'Ground-GND' : 'Power-VCC', net = down ? 'GND' : 'VCC';
  const bars = down ? [[-10, 10, 10, 10], [-7, 13, 7, 13], [-4, 16, 4, 16], [-1, 19, 1, 19]] : [[-5, -10, 5, -10], [0, -10, 0, -5]];
  const rows = [['CANVAS', 'CANVAS', { originX: 0, originY: 0 }],
    ['PART', PART, { BBOX: down ? [-10, 0, 10, -19] : [-5, 10, 5, 0], title: '' }],
    ['ATTR', 'e1', symbolAttr('Symbol', title, '', { x: 0, y: 30 })],
    ['ATTR', 'e2', symbolAttr('Global Net Name', '', '', { valueVisible: !down, x: 0, y: down ? 25 : -15, align: 'CENTER_MIDDLE', zIndex: 2 })],
    ['ATTR', 'e3', symbolAttr('Name', '', '', { x: 0, y: down ? 25 : -15, align: 'CENTER_MIDDLE', zIndex: 3 })],
    ['PIN', 'e4', { partId: PART, groupId: '', locked: false, zIndex: 4, display: true, x: 0, y: 0, length: down ? 10 : 5, rotation: down ? 270 : 90, color: null, pinShape: 'NONE' }],
    ['ATTR', 'e5', symbolAttr('Pin Name', 'Pin1', 'e4', { zIndex: 5 })], ['ATTR', 'e6', symbolAttr('Pin Number', '1', 'e4', { zIndex: 6 })],
    ['ATTR', 'e7', symbolAttr('Pin Type', 'IN', 'e4', { zIndex: 7 })],
    ...bars.map(([a, b, c, d], i) => ['POLY', `e${i + 8}`, { partId: PART, groupId: '', locked: false, zIndex: i + 8, points: [{ x: a, y: b }, { x: c, y: d }], closed: false,
      strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null, startShape: null, endShape: null }]),
    ['META', 'META', { title, description: '', tags: [], docType: 18, source: '' }]];
  return { device, symbol, docs: [{ type: 'SYMBOL', uuid: symbol, text: docText('SYMBOL', symbol, rows) },
    { type: 'DEVICE', uuid: device, text: docText('DEVICE', device, [['META', 'META', { title, description: '', tags: [], source: '', images: [''], attributes: { Name: net, Symbol: symbol, 'Global Net Name': net, Footprint: '', Description: '' } }]]) }] };
}

// A4 图框：边框和分区由客户端按 Width、Height 这些参数画，这里不带标题栏。
const FRAME = { symbol: '776973680000000e', device: '776973680000000f' };
const frameSettings = { Border: '1', Width: '1170', Height: '825', 'Region Start': '1', 'X Region Count': '6', 'Y Region Count': '4', 'Blade Width': '10',
  'Title Block Position': '3', 'Title Block': '0', 'Page Size': 'A4', Company: '', Drawed: '', Reviewed: '', Version: '' };
function frameDocs() {
  const title = 'Drawing-Symbol_A4';
  return docText('SYMBOL', FRAME.symbol, [['CANVAS', 'CANVAS', { originX: 0, originY: 0 }], ['PART', PART, { BBOX: [0, 825, 1170, 0], title: '' }],
    ['ATTR', 'e1', symbolAttr('Symbol', title, '')], ['META', 'META', { title, description: '', tags: [], docType: 20, source: '' }]]) +
    docText('DEVICE', FRAME.device, [['META', 'META', { title, description: '', tags: [], source: '', images: [''],
      attributes: { ...frameSettings, Name: '', Symbol: FRAME.symbol, Footprint: '', Description: '' } }]]);
}

/**
 * @param {{name: string, width?: number, height?: number}} o 板子的宽高单位 mil，默认 70×40 mm
 * @returns {Buffer} .epro2。没装官方 easyeda-eprj3 时不带 PCB，后面开始画板时会补上。
 */
export function blankProject({ name, width = 2756, height = 1575 } = {}) {
  if (typeof name !== 'string' || !name.trim() || /[\\/:*?"<>|\x00-\x1f]/.test(name)) throw Error('工程名不能为空，也不能含 \\ / : * ? " < > |');
  if (!(width > 0 && height > 0)) throw Error('板子宽高要大于 0');
  const id = what => createHash('sha256').update(`${what}:${name}`).digest('hex').slice(0, 16);
  const board = id('board'), sch = id('sch'), page = id('page'), frame = 'e1';
  const attr = (key, value) => ({ groupId: '', locked: false, zIndex: 1, parentId: frame, key, value, keyVisible: null, valueVisible: null, x: null, y: null, rotation: null, ...nulls, align: null });
  const settings = Object.entries({ Symbol: FRAME.symbol, Device: FRAME.device, ...frameSettings });
  let text = frameDocs() +
    docText('BOARD', board, [['META', 'META', { title: name, zIndex: 1 }]]) +
    docText('SCH', sch, [['META', 'META', { title: '原理图', board, zIndex: null }]]) +
    docText('SCH_PAGE', page, [['META', 'META', { title: 'P1', schematic: sch, zIndex: 1 }], ['CANVAS', 'CANVAS', { originX: 0, originY: 0 }],
      ['COMPONENT', frame, { groupId: '', locked: false, zIndex: 0, partId: PART, x: 0, y: 0, rotation: 0, isMirror: false, attrs: {} }],
      ...settings.map(([k, v], i) => ['ATTR', `e${i + 2}`, attr(k, v)])]);
  const skill = findSkill();
  if (!skill.notFound) {
    const { buildPcbPreamble } = createRequire(import.meta.url)(path.join(skill.dir, 'scripts/lib/pcb-preamble.js'));
    text += buildPcbPreamble({ uuid: id('pcb'), title: 'PCB', board, client: '0000000000000000', ms: 1,
      outline: [0, 0, 'L', width, 0, width, height, 0, height, 0, 0] }).map(l => l.trimEnd()).join('\n') + '\n';
  }
  const project = { title: name, cbb_project: false, editorVersion: '4.1.126', introduction: '', description: '', custom_tags: '[]' };
  return writeZip([['project2.json', JSON.stringify(project), true], [`${name}.epru`, text, true]]);
}
