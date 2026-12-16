// 手写的最小嘉立创 EDA 专业版工程（.epro2），给导入器的测试用。不含任何用户数据。
//
// 电路：J1（2 针排针，通孔）、R1（顶层）、C1（顶层，原理图里旋转 90°）、R2（背面，PCB 角度 90°）；
//   VCC：J1.1 R1.1 C1.1；GND：J1.2 C1.2 R2.2（原理图用 GND 电源符号）；SIG：R1.2 R2.1（两个标签 SIG / SIGNAL 靠一根没有名字的导线连通 = 两个别名）。
// PCB 板框 1500×1000 mil、圆角 100 mil，PCB 里 J1 的位号是 P1（原理图 J1，靠 Unique ID 对应），一个无网络的 3 mm 大孔（安装孔）。
// 刻意做进去的格式细节：
//   - 墓碑：NET OLD 先写后删（同 id 两条，最后一条是墓碑）、一条被删除的 LINE；
//   - 同 id 覆盖：R1 的 COMPONENT 先写在 x=500，后面又写了一条 x=600，以后者为准；
//   - SIG 网络的走线是 3 条首尾相接、乱序的 LINE，需要串成 1 条折线；
//   - zip 里文件名是 GBK 字节（没有 UTF-8 标志位）、.epru 用 deflate 压缩、project2.json 用 stored。
// 用法：buildFixture({ breakNetlist: true }) → Buffer（.epro2 字节）；breakNetlist 把 PCB 里 R2.1 的网络改成 VCC，制造原理图与 PCB 的差别。
import zlib from 'node:zlib';

// ---------------------------------------------------------------- zip 写入（deflate / stored，名字用原始字节）
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** entries: [{ nameBytes: Buffer, data: Buffer, method: 0|8, utf8?: boolean }] */
export function writeZipRaw(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const comp = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const flags = e.utf8 ? 0x800 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(e.method, 8);
    lh.writeUInt32LE(crc32(e.data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(e.nameBytes.length, 26);
    locals.push(lh, e.nameBytes, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(e.method, 10);
    ch.writeUInt32LE(crc32(e.data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(e.nameBytes.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, e.nameBytes);
    offset += 30 + e.nameBytes.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// GBK 字节：「工程.epru」= B9A4 B3CC + ".epru"；「图片.webp」= CDBC C6AC + ".webp"
export const GBK_EPRU_NAME = Buffer.concat([Buffer.from([0xb9, 0xa4, 0xb3, 0xcc]), Buffer.from('.epru')]);
export const GBK_IMAGE_NAME = Buffer.concat([Buffer.from([0xcd, 0xbc, 0xc6, 0xac]), Buffer.from('.webp')]);

// ---------------------------------------------------------------- 记录流
const rec = (type, id, body, ticket = 1) => `${JSON.stringify({ type, ticket, id })}||${body === null ? '' : JSON.stringify(body)}|`;
const head = (docType, uuid) => `{"type":"DOCHEAD","ticket":1}||${JSON.stringify({ docType, uuid })}|`;
const attrs = (parent, obj, tag) => Object.entries(obj).map(([key, value], i) => rec('ATTR', `${tag}_${i}`, { parentId: parent, key, value }));

function footprintDoc(uuid, title, pads, bodyPoly) {
  const L = [head('FOOTPRINT', uuid), rec('META', 'META', { title })];
  pads.forEach((p, i) => L.push(rec('PAD', `${uuid}_p${i + 1}`, p)));
  L.push(rec('POLY', `${uuid}_body`, { layerId: 48, path: bodyPoly }));
  return L;
}
const smd = (num, x) => ({ num, centerX: x, centerY: 0, defaultPad: { padType: 'RECT', width: 35, height: 45 }, padAngle: 0, layerId: 1, plated: true });
const tht = (num, y) => ({ num, centerX: 0, centerY: y, defaultPad: { padType: 'ELLIPSE', width: 60, height: 60 }, padAngle: 0, hole: { holeType: 'ROUND', width: 32, height: 32 }, layerId: 12, plated: true });
const box = (x1, y1, x2, y2) => [x1, y1, 'L', x2, y1, x2, y2, x1, y2, x1, y1];

function symbolDoc(uuid, title, pins) {
  const L = [head('SYMBOL', uuid), rec('META', 'META', { title }), rec('PART', 'part1', {})];
  pins.forEach((p, i) => {
    L.push(rec('PIN', `${uuid}_pin${i + 1}`, { partId: 'part1', x: p.x, y: p.y }));
    L.push(rec('ATTR', `${uuid}_pn${i + 1}`, { parentId: `${uuid}_pin${i + 1}`, key: 'Pin Number', value: p.number }));
    L.push(rec('ATTR', `${uuid}_pm${i + 1}`, { parentId: `${uuid}_pin${i + 1}`, key: 'Pin Name', value: p.name }));
  });
  return L;
}
const deviceDoc = (uuid, title, attributes) => [head('DEVICE', uuid), rec('META', 'META', { title, attributes })];

function schematicDoc() {
  const L = [head('SCH_PAGE', 'page1')];
  const comp = (id, x, y, rotation, a) => {
    L.push(rec('COMPONENT', id, { partId: 'part1', x, y, rotation, isMirror: false }));
    L.push(...attrs(id, a, `${id}a`));
  };
  comp('s_j1', 100, -100, 0, { Designator: 'J1', Device: 'dev-hdr', 'Unique ID': 'gge0001' });
  comp('s_r1', 300, -100, 0, { Designator: 'R1', Device: 'dev-r', Value: '10k', 'Unique ID': 'gge0002' });
  comp('s_c1', 500, -100, 90, { Designator: 'C1', Device: 'dev-c', Value: '100nF', 'Unique ID': 'gge0003' });
  comp('s_r2', 700, -100, 0, { Designator: 'R2', Device: 'dev-r', Value: '1k', 'Unique ID': 'gge0004' });
  // GND 电源符号（没有位号）：J1.2、C1.2、R2.2 各一个
  for (const [id, x, y] of [['g1', 130, -100], ['g2', 500, -130], ['g3', 730, -100]]) {
    L.push(rec('COMPONENT', id, { partId: 'part1', x, y, rotation: 0, isMirror: false }));
    L.push(rec('ATTR', `${id}a`, { parentId: id, key: 'Device', value: 'dev-gnd' }));
  }
  // 导线：每个需要标签的引脚一根短导线，标签 = ATTR NET（parentId 指向 WIRE）
  const wire = (id, a, b, label) => {
    L.push(rec('WIRE', id, {}));
    L.push(rec('LINE', `${id}_l`, { lineGroup: id, startX: a[0], startY: a[1], endX: b[0], endY: b[1] }));
    if (label) L.push(rec('ATTR', `${id}_n`, { parentId: id, key: 'NET', value: label }));
  };
  wire('w1', [70, -100], [50, -100], 'VCC'); // J1.1
  wire('w2', [270, -100], [250, -100], 'VCC'); // R1.1
  wire('w3', [330, -100], [350, -100], 'SIG'); // R1.2
  wire('w4', [500, -70], [500, -50], 'VCC'); // C1.1（旋转 90° 后在上面）
  wire('w5', [670, -100], [650, -100], 'SIGNAL'); // R2.1
  // 没有名字的连线：把 SIG 和 SIGNAL 两根短导线连起来（三段，同一根 WIRE）
  L.push(rec('WIRE', 'w6', {}));
  L.push(rec('LINE', 'w6_a', { lineGroup: 'w6', startX: 350, startY: -100, endX: 350, endY: -200 }));
  L.push(rec('LINE', 'w6_b', { lineGroup: 'w6', startX: 350, startY: -200, endX: 650, endY: -200 }));
  L.push(rec('LINE', 'w6_c', { lineGroup: 'w6', startX: 650, startY: -200, endX: 650, endY: -100 }));
  return L;
}

function pcbDoc({ breakNetlist }) {
  const L = [head('PCB', 'pcb1')];
  const comp = (id, x, y, angle, layerId, uid) => {
    L.push(rec('COMPONENT', id, { x, y, angle, layerId, attrs: { 'Unique ID': uid } }));
  };
  const cattr = (id, designator, footprint, device) => L.push(...attrs(id, { Designator: designator, Footprint: footprint, Device: device }, `${id}a`));
  comp('pc_j1', 200, -500, 0, 1, 'gge0001'); cattr('pc_j1', 'P1', 'fp-hdr', 'dev-hdr');
  comp('pc_r1', 500, -300, 0, 1, 'gge0002'); // 先写在 x=500 …
  comp('pc_r1', 600, -300, 0, 1, 'gge0002'); cattr('pc_r1', 'R1', 'fp-r', 'dev-r'); // … 后一条覆盖：x=600
  comp('pc_c1', 900, -300, 90, 1, 'gge0003'); cattr('pc_c1', 'C1', 'fp-r', 'dev-c');
  comp('pc_r2', 900, -700, 90, 2, 'gge0004'); cattr('pc_r2', 'R2', 'fp-r', 'dev-r'); // 背面
  // PAD_NET
  const pn = (c, num, net) => L.push(rec('PAD_NET', JSON.stringify(['PAD_NET', c, num, `${c}_${num}`]), { padNet: net }));
  pn('pc_j1', '1', 'VCC'); pn('pc_j1', '2', 'GND');
  pn('pc_r1', '1', 'VCC'); pn('pc_r1', '2', 'SIG');
  pn('pc_c1', '1', 'VCC'); pn('pc_c1', '2', 'GND');
  pn('pc_r2', '1', breakNetlist ? 'VCC' : 'SIG'); pn('pc_r2', '2', 'GND');
  for (const n of ['VCC', 'GND', 'SIG']) L.push(rec('NET', JSON.stringify(['NET', n]), {}));
  L.push(rec('NET', JSON.stringify(['NET', 'OLD']), {}));
  L.push(rec('NET', JSON.stringify(['NET', 'OLD']), null)); // 墓碑
  // 走线（R1 在 x=600：焊盘 1 在 565，焊盘 2 在 635；C1 旋转 90° 后焊盘 1 在 (900,−265)？见测试里的手算）
  const line = (id, net, layer, width, a, b) => L.push(rec('LINE', id, { netName: net, layerId: layer, width, startX: a[0], startY: a[1], endX: b[0], endY: b[1] }));
  // VCC：J1.1 (200,−500) → (400,−500) → (400,−300) → R1.1 (565,−300)
  line('t_v1', 'VCC', 1, 12, [200, -500], [400, -500]);
  line('t_v2', 'VCC', 1, 12, [400, -500], [400, -300]);
  line('t_v3', 'VCC', 1, 12, [400, -300], [565, -300]);
  line('t_old', 'VCC', 1, 12, [400, -300], [400, -100]);
  L.push(rec('LINE', 't_old', null)); // 被删除的线
  // SIG：顶层 R1.2 (635,−300) → (750,−300) → (800,−350) → (800,−735)（三条首尾相接、乱序写的线，要串成一条折线），
  //       过孔 (800,−735) 换到底层，底层 (800,−735) → R2.1 (900,−735)（背面焊盘）
  line('t_s3', 'SIG', 1, 10, [800, -350], [800, -735]);
  line('t_s1', 'SIG', 1, 10, [635, -300], [750, -300]);
  line('t_s2', 'SIG', 1, 10, [750, -300], [800, -350]);
  line('t_s4', 'SIG', 2, 10, [800, -735], [900, -735]);
  L.push(rec('VIA', 'v_sig', { netName: 'SIG', centerX: 800, centerY: -735, holeDiameter: 12, viaDiameter: 24, locked: false, viaType: 'NORMAL' }));
  L.push(rec('VIA', 'v_mh', { netName: '', centerX: 100, centerY: -900, holeDiameter: 118.11, viaDiameter: 157.48, locked: true, viaType: 'NORMAL' }));
  L.push(rec('POLY', 'outline', { layerId: 11, polyType: 'BOARD_OUTLINE', width: 0.2, path: ['R', 0, 0, 1500, 1000, 0, 100] }));
  L.push(rec('POUR', 'pour1', { netName: 'GND', layerId: 1, name: 'POUR1', path: [['R', -50, 50, 1600, 1100, 0, 0]], pourType: { pourType: 'SOLID', fineness: 8 }, keepIsland: false }));
  L.push(rec('REGION', 'region1', { layerId: 12, prohibitType: ['COPPER'], path: [1000, -200, 'L', 1200, -200, 1200, -400, 1000, -400, 1000, -200] }));
  L.push(rec('TEARDROP', 'td1', { netName: 'SIG', layerId: 1, path: [635, -300, 'L', 660, -310, 660, -290, 635, -300], refs: ['t_s1', 'pc_r1_2'] }));
  L.push(rec('STRING', 'str1', { text: 'MINI', layerId: 3, x: 50, y: -50 }));
  return L;
}

/** 生成 .epro2 字节。 */
function boardDocs(id, title) {
  const doc = (type, uuid, meta) => [head(type, uuid), rec('META', 'META', meta)];
  return [
    ...doc('BOARD', id, { title }), ...doc('SCH', `s${id}`, { board: id }),
    ...doc('SCH_PAGE', `page${id}`, { schematic: `s${id}` }), ...schematicDoc().slice(1),
    rec('ATTR', 'w3_n', { parentId: 'w3', key: 'NET', value: '' }),
    rec('ATTR', 'w5_n', { parentId: 'w5', key: 'NET', value: '' }),
    ...doc('PCB', `pcb${id}`, { board: id }), ...pcbDoc({}).slice(1)
  ].map(line => line.replaceAll('R1', `R${id}`));
}

export function buildFixture({ breakNetlist = false, blank = false, multi = false } = {}) {
  const lines = [
    ...footprintDoc('fp-hdr', 'HDR-1x2', [tht('1', 0), tht('2', -100)], box(-40, 40, 40, -140)),
    ...footprintDoc('fp-r', 'R0603', [smd('1', -35), smd('2', 35)], box(-60, 30, 60, -30)),
    ...symbolDoc('sym-hdr', 'HDR', [{ x: -30, y: 0, number: '1', name: 'A' }, { x: 30, y: 0, number: '2', name: 'B' }]),
    ...symbolDoc('sym-2pin', 'TWO-PIN', [{ x: -30, y: 0, number: '1', name: '1' }, { x: 30, y: 0, number: '2', name: '2' }]),
    ...symbolDoc('sym-gnd', 'GND', [{ x: 0, y: 0, number: '1', name: 'GND' }]),
    ...deviceDoc('dev-hdr', 'HDR-1x2', { Symbol: 'sym-hdr', Footprint: 'fp-hdr', 'Supplier Part': 'C000001' }),
    ...deviceDoc('dev-r', 'R0603', { Symbol: 'sym-2pin', Footprint: 'fp-r', 'Supplier Part': 'C000002' }),
    ...deviceDoc('dev-c', 'C0603', { Symbol: 'sym-2pin', Footprint: 'fp-r', 'Supplier Part': 'C000003' }),
    ...deviceDoc('dev-gnd', 'Ground-GND', { Symbol: 'sym-gnd', 'Global Net Name': 'GND' }),
    ...(multi ? [...boardDocs('3', '甲板'), ...boardDocs('4', '乙板')]
      : [...schematicDoc(), ...(blank ? [] : pcbDoc({ breakNetlist }))])
  ];
  const epru = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  const project = Buffer.from(JSON.stringify({ title: '迷你测试工程', editorVersion: '4.1.126' }), 'utf8');
  return writeZipRaw([
    { nameBytes: Buffer.from('project2.json'), data: project, method: 0, utf8: true },
    { nameBytes: GBK_EPRU_NAME, data: epru, method: 8 },
    { nameBytes: GBK_IMAGE_NAME, data: Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0]), method: 0 }
  ]);
}

/**
 * 只有原理图的合成工程：覆盖两种“网表推断”。
 *   R1.1 标签 T2/P1.0、R2.1 标签 P1.0                  → 斜杠别名：默认合并成一个网络
 *   R3.1 标签 VCC + 一个“Power-5V 符号改名为 VCC”的电源符号、R4.1 接一个没改名的 Power-5V 符号 → VCC 是 +5V 的叫法，合并
 *   R5.1 接 Power-VCC 符号改名 3.3V、R6.1 接 Power-VCC 符号改名 VCC+5V → 符号上的具体名字就是网络名，互不合并（反例）
 * 电源符号：COMPONENT 没有位号，Global Net Name / Name 两个 ATTR 是实例上的改名，器件库里的 Global Net Name 是默认名。
 */
export function buildNetlistFixture() {
  const L = [
    ...symbolDoc('sym-2pin', 'TWO-PIN', [{ x: -30, y: 0, number: '1', name: '1' }, { x: 30, y: 0, number: '2', name: '2' }]),
    ...symbolDoc('sym-pwr', 'PWR', [{ x: 0, y: 0, number: '1', name: 'PWR' }]),
    ...deviceDoc('dev-r', 'R0603', { Symbol: 'sym-2pin', 'Supplier Part': 'C000002' }),
    ...deviceDoc('dev-5v', 'Power-5V', { Symbol: 'sym-pwr', 'Global Net Name': '+5V', Name: '+5V' }),
    ...deviceDoc('dev-vcc', 'Power-VCC', { Symbol: 'sym-pwr', 'Global Net Name': 'VCC', Name: 'VCC' }),
    head('SCH_PAGE', 'page1')
  ];
  const part = (id, ref, x) => {
    L.push(rec('COMPONENT', id, { partId: 'part1', x, y: -100, rotation: 0, isMirror: false }));
    L.push(...attrs(id, { Designator: ref, Device: 'dev-r', 'Unique ID': `gge${ref}` }, `${id}a`));
  };
  // 电源符号：引脚在符号原点；rename 是实例上的改名
  const flag = (id, device, x, rename) => {
    L.push(rec('COMPONENT', id, { partId: 'part1', x, y: -100, rotation: 0, isMirror: false }));
    L.push(...attrs(id, { Device: device, ...(rename ? { 'Global Net Name': rename, Name: rename } : {}) }, `${id}a`));
  };
  const wire = (id, x1, x2, label) => {
    L.push(rec('WIRE', id, {}));
    L.push(rec('LINE', `${id}_l`, { lineGroup: id, startX: x1, startY: -100, endX: x2, endY: -100 }));
    if (label) L.push(rec('ATTR', `${id}_n`, { parentId: id, key: 'NET', value: label }));
  };
  // 每个电阻的 1 脚在 x − 30，往左接一根 20 mil 的短导线
  [['R1', 100], ['R2', 300], ['R3', 500], ['R4', 700], ['R5', 900], ['R6', 1100]].forEach(([ref, x]) => part(`s_${ref.toLowerCase()}`, ref, x));
  wire('w1', 70, 50, 'T2/P1.0');
  wire('w2', 270, 250, 'P1.0');
  wire('w3', 470, 450, 'VCC'); flag('f3', 'dev-5v', 450, 'VCC');
  wire('w4', 670, 650); flag('f4', 'dev-5v', 650, null);
  wire('w5', 870, 850); flag('f5', 'dev-vcc', 850, '3.3V');
  wire('w6', 1070, 1050); flag('f6', 'dev-vcc', 1050, 'VCC+5V');
  const project = Buffer.from(JSON.stringify({ title: '网表推断测试工程', editorVersion: '4.1.126' }), 'utf8');
  return writeZipRaw([
    { nameBytes: Buffer.from('project2.json'), data: project, method: 0, utf8: true },
    { nameBytes: GBK_EPRU_NAME, data: Buffer.from(`${L.join('\n')}\n`, 'utf8'), method: 8 }
  ]);
}

/** 手算的期望值（板坐标已平移到原点在板框左下角：y + 1000）。 */
export const EXPECT = {
  board: { width: 1500, height: 1000, cornerRadius: 100 },
  // R2 背面、PCB 角度 90°：焊盘局部 (±35, 0) → 沿 x 镜像 → 按 −90° 旋转 → 板上 (900, −735) 和 (900, −665) → 平移后 (900, 265)、(900, 335)
  r2Pads: { 1: [900, 265], 2: [900, 335] },
  r1Place: [600, 700, 0],
  sigTrack: [[635, 700], [750, 700], [800, 650], [800, 265]]
};

// 直接运行本文件：在同目录写出 mini.epro2（命令行帮助里的例子用它；测试里有一条断言它与生成器的结果一致）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  fs.writeFileSync(path.join(path.dirname(here), 'mini.epro2'), buildFixture());
  console.log(`已写出 ${path.join(path.dirname(here), 'mini.epro2')}`);
}
