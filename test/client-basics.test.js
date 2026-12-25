// 客户端模块里不依赖录制数据的部分（任务 04）：命令日志、zip、版本比较、找不到客户端时的停止提示、线段串成折线、钻孔写回块文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRunLog, jsonFromOutput, quoteArg, nextNumber } from '../src/client/runlog.js';
import { readZip, writeZip } from '../src/client/zip.js';
import { versionAtLeast, clientUnavailable, CLIENT_MISSING_TEXT, connect, sendParts } from '../src/client/index.js';
import { chainSegments } from '../src/client/readback.js';
import { editBlockText, planBlockHoles } from '../src/blocks/holes.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wish-client-'));

test('命令日志：编号递增，记命令行、工作目录、开始结束时间、退出码、完整输出；index.md 每条一行；note 也占编号', () => {
  const dir = path.join(tmp(), 'logs');
  let t = Date.parse('2026-12-11T10:00:00');
  const clock = () => new Date((t += 1500));
  const spawn = (cmd, args) => (args.includes('bad')
    ? { status: 3, stdout: 'partial', stderr: 'boom\n' }
    : { status: 0, stdout: '{"ok":true,"value":{"a":"}{"}}\n', stderr: '' });
  const log = createRunLog(dir, { spawn, clock });
  const a = log.run('doctor', process.execPath, ['eda.js', 'doctor'], { cwd: '/skill dir' });
  const b = log.run('build/x y', process.execPath, ['build.js', 'bad', 'with space'], { cwd: '/skill' });
  const n = log.note('client-missing', '找不到客户端');
  assert.deepEqual([a.n, b.n, n.n], ['001', '002', '003']);
  assert.equal(a.exit, 0);
  assert.equal(b.exit, 3);
  const fa = fs.readFileSync(a.file, 'utf8');
  assert.match(fa, /^\$ node eda\.js doctor\n# cwd: \/skill dir\n# start: 2026-12-11 10:00:01\n/);
  assert.match(fa, /# exit: 0 {2}end: 2026-12-11 10:00:03 {2}elapsed: 1\.5 s\n$/);
  const fb = fs.readFileSync(b.file, 'utf8');
  assert.match(fb, /'with space'/);
  assert.match(fb, /partial\n# stderr:\nboom\n# exit: 3/);
  assert.ok(path.basename(b.file).startsWith('002-build-x-y'));
  const idx = fs.readFileSync(path.join(dir, 'index.md'), 'utf8').trim().split('\n');
  assert.equal(idx.length, 2 + 2 + 3);
  assert.match(idx.at(-2), /^\| 002 \| build-x-y \| 3 \|/);
  assert.equal(nextNumber(dir), 4);
  assert.deepEqual(jsonFromOutput(fa), { ok: true, value: { a: '}{' } }, '字符串里的括号不影响配对');
  assert.equal(jsonFromOutput('no json here'), null);
  assert.equal(quoteArg('C:\\a b\\c'), "'C:/a b/c'");
});

test('zip：写出的存储式 zip 能读回；也能读 deflate 压缩的条目（客户端导出的 Gerber 包是 deflate）', () => {
  const entries = [['a.txt', Buffer.from('hello')], ['dir/b.GKO', '%FSLAX45Y45*%\n']];
  const back = readZip(writeZip(entries));
  assert.deepEqual([...back].map(([k, v]) => [k, v.toString()]), entries.map(([k, v]) => [k, String(v)]));
  // 手工拼一个 deflate 条目：把存储式条目的数据换成 deflateRaw 的结果，方法改成 8
  const raw = Buffer.from('X'.repeat(500));
  const def = zlib.deflateRawSync(raw);
  const one = writeZip([['z.txt', def]]);
  one.writeUInt16LE(8, 8); // 本地文件头：压缩方法
  const cd = one.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  one.writeUInt16LE(8, cd + 10); // 中央目录：压缩方法
  one.writeUInt32LE(raw.length, cd + 24); // 中央目录：原始大小
  assert.equal(readZip(one).get('z.txt').toString(), raw.toString());
});

test('客户端版本比较与找不到客户端时的统一提示', () => {
  assert.equal(versionAtLeast('4.1.126.e878aa07', '4.1.126'), true);
  assert.equal(versionAtLeast('4.2.0', '4.1.126'), true);
  assert.equal(versionAtLeast('4.1.125', '4.1.126'), false);
  assert.equal(versionAtLeast('', '4.1.126'), false);
  assert.equal(CLIENT_MISSING_TEXT, '需要嘉立创EDA专业版 ≥ 4.1.126。离线部分（第 1～7、9 步）已经完成，可以停在这里。');
  assert.match(clientUnavailable({ WISH_NO_CLIENT: '1' }), /^需要嘉立创EDA专业版 ≥ 4\.1\.126。.*WISH_NO_CLIENT=1/);
  const missing = clientUnavailable({ WISH_EPRJ3_DIR: path.join(tmp(), 'none') }, { home: tmp() });
  assert.match(missing, /^需要嘉立创EDA专业版 ≥ 4\.1\.126。/);
  const c = connect({ logDir: path.join(tmp(), 'logs'), env: { WISH_NO_CLIENT: '1' } });
  assert.equal(c.ok, false);
  assert.equal(c.message, CLIENT_MISSING_TEXT);
});

test('回读：同网络、同层、同线宽、首尾相接的线段串成折线；T 形接头处断开；不同线宽分开', () => {
  const L = (net, from, to, width = 10, layer = 1) => ({ net, layer, width, from, to });
  const tracks = chainSegments([
    L('A', [0, 0], [10, 0]), L('A', [20, 10], [10, 0]), L('A', [20, 10], [40, 10]), // 一条折线（第二段方向反着）
    L('B', [0, 50], [10, 50]), L('B', [10, 50], [20, 50]), L('B', [10, 50], [10, 60]), // T 形：三段各自成线
    L('A', [100, 0], [110, 0], 20), // 线宽不同
    L('A', [5, 5], [5, 5]) // 零长度丢掉
  ]);
  const a = tracks.filter((t) => t.net === 'A' && t.width === 10);
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].points.map((p) => p.join(',')).sort(), ['0,0', '10,0', '20,10', '40,10'].sort());
  assert.equal(tracks.filter((t) => t.net === 'B').length, 3);
  assert.equal(tracks.filter((t) => t.width === 20).length, 1);
});

// 块文件（缩短版）：和 blocks/ 里的写法一样，一个焊盘一行，CRLF 换行。测试不依赖仓库里块文件的当前内容（写回以后它们已经带钻孔）。
const blockText = (id, ref, pads, throughHole) => [
  '{',
  `  "id": "${id}",`,
  '  "pcb": {',
  ...(throughHole ? [`    "throughHole": ${JSON.stringify(throughHole)},`] : []),
  `    "place": { "${ref}": [0, 0, 0] }`,
  '  },',
  '  "geometry": {',
  '    "footprints": [',
  '      {',
  `        "ref": "${ref}",`,
  '        "pads": [',
  pads.map((p) => `          { "num": "${p}", "net": "N${p}", "at": [0, 0], "width": 39.37, "height": 66.929, "layer": 1 }`).join(',\r\n'),
  '        ]',
  '      }',
  '    ]',
  '  }',
  '}',
  ''
].join('\r\n');

test('wish block holes：把回读的钻孔写进块文件对应焊盘那一行，补 pcb.throughHole；只改这几行，结果仍是合法 JSON', () => {
  const dir = tmp();
  const lib = { blocks: new Map() };
  for (const [id, ref, pads, th] of [['usb-demo', 'J1', ['A5', '1', '2'], null], ['sw-demo', 'SW1', ['1', '2'], ['SW1']]]) {
    const file = path.join(dir, `${id}.json`);
    fs.writeFileSync(file, blockText(id, ref, pads, th));
    lib.blocks.set(id, { file, block: JSON.parse(fs.readFileSync(file, 'utf8')) });
  }
  const holes = { missing: [
    { ref: 'J1', num: '1', block: 'usb-demo', local: 'J1', hole: { type: 'SLOT', width: 19.686, length: 47.244 } },
    { ref: 'J1', num: '2', block: 'usb-demo', local: 'J1', hole: { type: 'SLOT', width: 19.686, length: 47.244 } },
    { ref: 'SW1', num: '1', block: 'sw-demo', local: 'SW1', hole: { type: 'ROUND', width: 36, length: 36 } },
    { ref: 'H1', num: '1', block: null, local: null, hole: { type: 'ROUND', width: 106.3 } }
  ] };
  const plan = planBlockHoles(holes, lib);
  assert.equal(plan.skipped.length, 1, 'H1 不属于功能块');
  const usb = plan.blocks.find((b) => b.id === 'usb-demo');
  assert.deepEqual(usb.throughHole.add, ['J1.1', 'J1.2'], 'J1 只有一部分焊盘是通孔：逐个焊盘声明');
  const sw = plan.blocks.find((b) => b.id === 'sw-demo');
  assert.deepEqual(sw.throughHole.add, [], 'SW1 整颗已声明');
  const before = fs.readFileSync(usb.file, 'utf8');
  const { text, problems } = editBlockText(before, usb);
  assert.deepEqual(problems, []);
  const j = JSON.parse(text);
  const pads = j.geometry.footprints.find((f) => f.ref === 'J1').pads;
  assert.deepEqual(pads.find((p) => p.num === '1').hole, { type: 'SLOT', width: 19.686, length: 47.244 });
  assert.equal(pads.find((p) => p.num === '1').layer, 12);
  assert.equal(pads.find((p) => p.num === 'A5').layer, 1);
  assert.deepEqual(j.pcb.throughHole, ['J1.1', 'J1.2']);
  const old = new Set(before.split('\n'));
  const changed = text.split('\n').filter((l) => !old.has(l)); // 新出现的行：J1.1、J1.2 两个焊盘和 throughHole 一行
  assert.equal(text.split('\n').length, before.split('\n').length + 1, '只插入 throughHole 一行');
  assert.equal(changed.length, 3, changed.join('\n'));
  assert.equal(text.includes('\r\n'), before.includes('\r\n'), '保持原来的换行符');
  // 再写一次：已经是通孔的焊盘不再改，throughHole 不重复
  const again = planBlockHoles(holes, { blocks: new Map([['usb-demo', { file: usb.file, block: j }], ['sw-demo', lib.blocks.get('sw-demo')]]) });
  assert.deepEqual(again.blocks.find((b) => b.id === 'usb-demo').throughHole.add, []);
  assert.equal(editBlockText(text, again.blocks.find((b) => b.id === 'usb-demo')).text, text, '第二次写回不改文件');
});

test('大工程分段送进客户端：每段都接得上，拼回来一个字节不差', async () => {
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256)), sent = [];
  const run = code => new Function(code)();
  const code = sendParts(bytes, '板子.epro2', (i, program) => { sent.push(i); assert.equal(run(program), i); }, 1000);
  assert.ok(sent.length > 5);
  const file = run(code + '\nreturn f;');
  assert.equal(file.name, '板子.epro2');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
  assert.equal(Object.keys(globalThis).some(k => k.startsWith('wishboard_')), false, '用完就清掉');
  assert.throws(() => sendParts(bytes, 'x', (i, program) => { if (i !== 1) run(program); }, 1000), /前一段没有留下/);
  for (const k of Object.keys(globalThis)) if (k.startsWith('wishboard_')) delete globalThis[k];
});
