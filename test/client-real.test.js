// 真实客户端测试（任务 04）：用用例 01 L1 的设计（test/fixtures/client/l1/），在临时目录里真的跑第 8 步和第 10 步。
// 找不到客户端（没有官方 Skill、doctor 连不上、版本太旧，或设了 WISH_NO_CLIENT=1）时自动跳过，并写明原因。
// 要几分钟（构建约 2 分钟，铺铜、DRC、回读、导出各约半分钟）；命令日志留在临时目录的 logs/，路径打印在测试输出里。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { clientUnavailable, connect } from '../src/client/index.js';
import { runBuild, runExport } from '../src/client/stage.js';

const FIX = path.join(REPO_ROOT, 'test', 'fixtures', 'client', 'l1');
const why = clientUnavailable();

test('真实客户端：L1 设计的第 8 步（构建、几何比较、泪滴、铺铜、两种 DRC、截图、回读）和第 10 步（导出、四项核对）',
  { skip: why ? `跳过：${why}` : false, timeout: 30 * 60 * 1000 }, async (t) => {
    const w = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-real-'));
    // 测试结束后删掉工作目录（以前每跑一次在系统临时目录里留一个 wish-real-*）；失败时想看命令日志，设 WISH_KEEP_WORK=1 保留
    t.after(() => { if (process.env.WISH_KEEP_WORK !== '1') fs.rmSync(w, { recursive: true, force: true }); });
    for (const f of ['design.json', 'geometry.json']) fs.copyFileSync(path.join(FIX, f), path.join(w, f));
    t.diagnostic(`工作目录：${w}（命令日志在 logs/；测试结束后删除，WISH_KEEP_WORK=1 保留）`);
    const client = connect({ logDir: path.join(w, 'logs'), full: true });
    if (!client.ok) { t.skip(`跳过：客户端不可用（${client.reason}）`); return; }
    t.diagnostic(`客户端 ${client.version}，官方 Skill ${client.skill.version}`);
    const b = await runBuild({ work: w, client });
    for (const n of b.notes) t.diagnostic(n);
    assert.equal(b.ok, true, JSON.stringify(b.issues, null, 1));
    const rep = (f) => JSON.parse(fs.readFileSync(path.join(w, 'reports', f), 'utf8'));
    assert.equal(rep('geometry-compare.json').ok, true);
    assert.deepEqual(rep('holes.json').missing, []);
    assert.equal(rep('pcb-drc.json').count, 0);
    assert.equal(rep('pour.json').connected.GND, true);
    assert.equal(rep('sch-drc.json').ok, true);
    assert.ok(fs.existsSync(path.join(w, 'reports', 'img', 'pcb.png')));
    const e = await runExport({ work: w, client });
    for (const n of e.notes) t.diagnostic(n);
    assert.equal(e.ok, true, JSON.stringify(e.issues, null, 1));
    assert.deepEqual(rep('export.json').checks.map((c) => [c.id, c.ok]), [['outline', true], ['drill', true], ['bom', true], ['pnp', true]]);
  });
