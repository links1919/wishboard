import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoard } from './helpers.js';
import { queue } from '../src/ui/events.js';
import { main } from '../src/cli/main.js';
import { read, save } from '../src/util/atomic.js';
import { formatReviewTry } from '../src/route/review.js';

async function wish(args, code = 0) {
  const out = [];
  const rc = await main(args, { stdout: s => out.push(s), stderr: s => out.push(s) });
  assert.equal(rc, code, out.join('\n'));
  return out.join('\n');
}

test('assist：按板隔离，读取不建目录，新文件优先于旧开关', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-assist-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  for (const flag of ['--dir', '--work', '--place']) {
    const dir = path.join(root, flag.slice(2)), ui = path.join(dir, 'ui');
    fs.mkdirSync(dir);
    const run = action => wish(['assist', action, flag, dir]);
    assert.match(await run('status'), /off/);
    assert.equal(fs.existsSync(ui), false);
    fs.mkdirSync(ui);
    const legacy = path.join(ui, 'ai-arrange.json'), file = path.join(ui, 'assist.json');
    save(legacy, { enabled:false });
    assert.match(await run('status'), /off/);
    save(legacy, { enabled:true });
    assert.match(await run('status'), /on/);
    assert.equal(fs.existsSync(file), false);
    assert.match(await run('off'), /off/);
    assert.equal(read(legacy).enabled, true);
    assert.match(await run('status'), /off/);
    assert.match(await run('on'), /on/);
    assert.equal(read(file).enabled, true);
  }
  await wish(['assist','on','--work',root,'--dir',root], 2);
  await wish(['assist','on'], 2);
  await wish(['assist','maybe','--place',root], 2);
});

test('复查拒绝：关闭不推荐规划，开启仍保留原错误', () => {
  const result = { review: { maxRounds:3, roundsUsed:1 }, rejected:true, from:'v0', goal:'缩短',
    failures:[{ op:'move', errors:[{ text:'间距不足' }] }] };
  const off = formatReviewTry(result);
  assert.match(off, /间距不足/);
  assert.doesNotMatch(off, /--plan|--variants|--sketch|--explain/);
  const on = formatReviewTry(result, true);
  assert.match(on, /--plan/);
  assert.ok(on.includes(off));
});

test('布线 ui wait 跟随工作目录开关，保留问题和热点', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-route-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const ui = path.join(root, 'ui');
  for (const action of ['off','on']) {
    await wish(['assist', action, '--work', root]);
    await queue(ui).send({ board:{ version:'v0', routesHash:'abc' }, issues:[{ text:'改线',
      selection:{ items:[], nets:[], parts:[] }, hotspots:['间距不足'] }] }, Buffer.from('png'));
    const text = await wish(['ui','wait','--work',root,'--timeout','0']);
    assert.match(text, /改线[\s\S]*间距不足/);
    for (const flag of ['--plan','--explain','--sketch','--variants']) assert.equal(text.includes(flag), action === 'on');
  }
});

test('文件 lint：显式给分组，默认不沿用同目录开关，--assist 只改变改法', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-file-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const { design, geometry } = makeBoard({ parts: [400, 408].map((y,i) =>
    ({ id:`R${i+1}`, fp:'R0603', at:[400+160*i,y,0], pins:{ 1:'VCC', 2:'GND' } })) });
  const file = (name,data) => { const p = path.join(root,name); save(p,data); return p; };
  const args = ['lint-pcb',file('design.json',design),'--geometry',file('geometry.json',geometry),
    '--format','json','--only','WL-PART-005','--fail-on','none'];
  const lint = async (...extra) => JSON.parse(await wish([...args,...extra])).results[0];
  assert.equal((await lint()).status, 'unknown');
  args.push('--groups', file('分组.json',{ 分组:[{ 主件:'R1', 小组:[{ 成员:[{ 位号:'R2', 状态:'确定' }] }] }] }));
  await wish(['assist','on','--dir',root]);
  const off = await lint();
  assert.equal(off.status, 'fail');
  assert.doesNotMatch(off.fix, /wish tidy/);
  assert.deepEqual(await lint('--assist'), { ...off, fix:off.fix + '；可用 wish tidy 自动整理' });
});
