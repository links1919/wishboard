// 生成考场格式的 器件.json / 网络.json / 板子.json，坐标 mil，y 向上。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../test/fixtures/adc-module');
const P = 19.685;               // 0.5 mm 脚距
const R = 133.858;              // 焊盘中心到芯片中心 3.4 mm
const pin = {};                 // 引脚号 -> 网络

// ---- 芯片引脚（底边 1-12 左→右，右边 13-24 下→上，顶边 25-36 右→左，左边 37-48 上→下）----
Object.assign(pin, {
  1: 'GND', 2: 'GND', 3: '$2N45', 4: 'GND', 5: 'NC', 6: '$2N57', 7: '$2N58', 8: 'GND', 9: 'NC', 10: '$2N46', 11: 'NC', 12: '$2N49',
  13: 'GND', 14: 'NC', 15: 'NC', 16: 'MCLK', 17: 'A3V3', 18: 'GND', 19: '$2N42', 20: '$2N43', 21: 'NC', 22: '$2N30', 23: 'NC', 24: 'NC',
  25: 'NC', 26: '$2N61', 27: '$2N63', 28: '$2N62', 29: '$2N50', 30: 'GND', 31: 'LO_SDA', 32: 'A3V3', 33: 'LO_SCL', 34: '$2N52', 35: '$2N53', 36: 'NC',
  37: 'NC', 38: 'NC', 39: 'GND', 40: 'NC', 41: 'NC', 42: 'A3V3', 43: 'NC', 44: '$2N55', 45: 'A3V3', 46: '$2N56', 47: 'NC', 48: 'NC',
  49: 'GND'
});
const r3 = v => Math.round(v * 1000) / 1000;
const qfnPads = [];
for (let n = 1; n <= 48; n++) {
  const k = (n - 1) % 12, off = -5.5 * P + k * P, side = Math.floor((n - 1) / 12);
  const at = [[off, -R], [R, off], [-off, R], [-R, -off]][side];
  const [w, h] = side % 2 ? [31.496, 11.024] : [11.024, 31.496];
  qfnPads.push({ num: String(n), at: at.map(r3), width: w, height: h, layer: 1, net: pin[n], 类型: '贴片' });
}
qfnPads.push({ num: '49', at: [0, 0], width: 204.724, height: 204.724, layer: 1, net: 'GND', 类型: '贴片' });

const box = (x, y) => ({ x1: -x, y1: -y, x2: x, y2: y });
const two = (ref, name, value, fp, n1, n2) => {
  const f = {
    '0603': { at: 31.496, w: 35.433, h: 37.402, body: [31.496, 15.748], occ: [51.181, 20.669] },
    '0805': { at: 39.37, w: 55.512, h: 53.15, body: [39.37, 24.606], occ: [67.126, 26.575] },
    '1206': { at: 59.055, w: 45.276, h: 70.866, body: [62.992, 31.496], occ: [84.646, 37.402] }
  }[fp];
  return {
    位号: ref, 名称: `${name}_${fp}`, 值: value, 封装: `${ref[0]}${fp}`, 功能: `${value}${ref[0] === 'C' ? '电容' : '电阻'}，连接 ${n1}、${n2}`,
    本体来源: '层 48（元件外形）', 本体框: box(...f.body), 本体尺寸: [f.body[0] * 2, f.body[1] * 2], 占位框: box(...f.occ),
    焊盘: [
      { num: '1', at: [-f.at, 0], width: f.w, height: f.h, layer: 1, net: n1, 类型: '贴片' },
      { num: '2', at: [f.at, 0], width: f.w, height: f.h, layer: 1, net: n2, 类型: '贴片' }
    ]
  };
};
const header = (ref, nets) => {
  const n = nets.length, half = n * 50;
  return {
    位号: ref, 名称: `HDR-M_2.54_1x${n}P`, 值: '', 封装: `HDR-TH_${n}P-P2.54-V-M`, 功能: '排针（代表板上其他模块）',
    本体来源: '层 48（元件外形）', 本体框: box(half, 49.213), 本体尺寸: [half * 2, 98.425], 占位框: box(half, 49.213),
    焊盘: nets.map((net, i) => ({ num: String(i + 1), at: [-half + 50 + i * 100, 0], width: 66.929, height: 66.929, layer: 12, net,
      ...(i ? { shape: 'ELLIPSE' } : {}), hole: 43.308, 类型: '直插' }))
  };
};

const parts = [
  { 位号: 'U1', 名称: 'ADC_QFN48', 值: 'ADC_QFN48', 封装: 'QFN-48_L7.0-W7.0-P0.50-EP5.2', 功能: '音频 ADC',
    本体来源: '层 48（元件外形）', 本体框: box(137.795, 137.795), 本体尺寸: [275.59, 275.59], 占位框: box(149.606, 149.606), 焊盘: qfnPads },
  // pin 3：经 R30 从 A5V_QSD 滤波的模拟电源，三颗并联电容
  two('C83', 'CAP', '22uF', '1206', '$2N45', 'GND'),
  two('C84', 'CAP', '10uF', '1206', '$2N45', 'GND'),
  two('C85', 'CAP', '100nF', '0603', '$2N45', 'GND'),
  two('R30', 'RES', '10R', '0603', 'A5V_QSD', '$2N45'),
  // pin 10：经 R31 滤波的第二路电源
  two('C88', 'CAP', '100nF', '0603', '$2N46', 'GND'),
  two('C86', 'CAP', '4.7uF', '0805', '$2N46', 'GND'),
  two('R31', 'RES', '10R', '0603', '$2N46', 'A5V_QSD'),
  // pin 12：VCOM
  two('C87', 'CAP', '10uF', '1206', '$2N49', 'GND'),
  // pin 6/7：模拟输入串阻，向下出
  two('R22', 'RES', '100R', '0603', '$2N57', '$1N145'),
  two('R21', 'RES', '100R', '0603', '$2N58', '$1N146'),
  // pin 19/20：内部稳压输出
  two('C95', 'CAP', '100nF', '0603', '$2N42', 'GND'),
  two('C94', 'CAP', '4.7uF', '0805', '$2N42', 'GND'),
  two('C96', 'CAP', '100nF', '0603', '$2N43', 'GND'),
  // pin 22：PDN 上拉
  two('R34', 'RES', '10k', '0603', '$2N30', 'A3V3'),
  // 顶边：上拉、去耦
  two('R33', 'RES', '10k', '0603', '$2N50', 'A3V3'),
  two('C90', 'CAP', '100nF', '0603', 'A3V3', 'GND'),
  two('C89', 'CAP', '100nF', '0603', '$2N52', 'GND'),
  two('R32', 'RES', '10k', '0603', '$2N53', 'A3V3'),
  // 左边：模拟输入串阻，向左出
  two('R13', 'RES', '100R', '0603', '$2N55', '$1N143'),
  two('R14', 'RES', '100R', '0603', '$2N56', '$1N144'),
  // 外接口：代表板上其他模块
  header('J1', ['A5V_QSD', '$1N143', '$1N144', 'GND']),
  header('J2', ['$1N145', '$1N146', 'A5V_QSD', 'GND']),
  header('J3', ['GND', 'A3V3', 'MCLK', 'NC']),
  header('J4', ['GND', 'A3V3', 'LO_SCL', 'LO_SDA', '$2N62', '$2N63', '$2N61', 'NC'])
];

const kind = n => n === 'GND' ? '地' : ['A3V3', 'A5V_QSD'].includes(n) ? '电源' : '信号';
const nets = new Map();
for (const p of parts) for (const q of p.焊盘) {
  if (!q.net || q.net === 'NC') continue;
  if (!nets.has(q.net)) nets.set(q.net, { 网络: q.net, 类型: kind(q.net), 引脚: [] });
  nets.get(q.net).引脚.push(`${p.位号}.${q.num}`);
}
const holes = [[102.362, 102.362], [2653.543, 102.362], [102.362, 1472.441], [2653.543, 1472.441]];
const board = {
  名称: 'ADC 模块测试板', 方式: 'C', 单位: 'mil', width: 2755.906, height: 1574.803, layers: 2, 圆角: 118.11,
  安装孔: holes.map((at, i) => ({ ref: `H10${i + 1}`, at, r: 118.11, drill: 118.11, pad: 157.48 })),
  孔参数: { edge: 102.362, drill: 118.11, pad: 157.48 }, 建议板边距离: 40,
  规则: { clearance: 5.984, trackWidth: 10, edgeClearance: 12, minDrill: 11.811, minRing: 4, minAngle: 45 }
};
fs.mkdirSync(OUT, { recursive: true });
const w = (n, v) => fs.writeFileSync(path.join(OUT, n + '.json'), JSON.stringify(v, null, 2) + '\n');
w('器件', parts); w('网络', [...nets.values()]); w('板子', board);
const rails = new Set(['$2N45', '$2N46', '$2N42', '$2N43', '$2N49', '$2N52']);
w('网络-确认电源', [...nets.values()].map(n => rails.has(n.网络) ? { ...n, 类型: '电源' } : n));
// 主件位置：整板规划这一步由人/AI 定，这里固定芯片在中间、四个接口在四周（约 650 mil 外，代表相邻模块）。
// 考场框架固定按 70×40 mm 板计算，这里板子尺寸和安装孔同 51 板。
const hosts = {
  U1: { x: 1380, y: 790, rot: 0 },
  J1: { x: 730, y: 790, rot: 90 },   // 左
  J2: { x: 1380, y: 150, rot: 0 },   // 下
  J3: { x: 2030, y: 790, rot: 90 },  // 右
  J4: { x: 1380, y: 1425, rot: 0 }   // 上
};
w('起点', parts.map(p => ({ ref: p.位号, ...(hosts[p.位号] ? { ...hosts[p.位号], side: 'top' } : { x: null, y: null, rot: null, side: null }) })));
console.log(parts.length, '件，', nets.size, '个网络');
