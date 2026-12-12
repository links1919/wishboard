// 第 8 步 build、第 10 步 export 的流程（src/client/stage.js），用录制好的客户端输出（test/fixtures/client/l1/）做假客户端：
// 不需要客户端。另测 done 的判定（文件哈希没变才算完成）和找不到客户端时停下。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { runBuild, runExport } from '../src/client/stage.js';
import { CLIENT_MISSING_TEXT } from '../src/client/index.js';
import { holesFromReadback, holesVsGeometry } from '../src/client/readback.js';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState, saveState, verifiedHashes } from '../src/pipeline/state.js';
import { STEPS } from '../src/pipeline/steps.js';
import { workWith, baseSpec } from './spec-helpers.js';

const FIX = path.join(REPO_ROOT, 'test', 'fixtures', 'client', 'l1');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const raw = (name) => readJson(path.join(FIX, 'raw', `${name}.json`));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wish-stage-'));

/** 工作目录：L1 的 design.json、geometry.json（第 4～7 步的产物）。 */
function work() {
  const w = tmp();
  fs.copyFileSync(path.join(FIX, 'design.json'), path.join(w, 'design.json'));
  fs.copyFileSync(path.join(FIX, 'geometry.json'), path.join(w, 'geometry.json'));
  return w;
}

/** 假客户端：方法与 src/client/index.js 的 Client 相同，返回录制的输出。o 里可以替换任何一步。 */
function fakeClient(o = {}) {
  let n = 100;
  const log = () => String((n += 1));
  const calls = [];
  const env = (value) => ({ ok: true, value, error: null, log: log() });
  const outputs = path.join(FIX, 'outputs');
  const file = (re) => fs.readFileSync(path.join(outputs, fs.readdirSync(outputs).find((f) => re.test(f))));
  const b64 = (name, buf) => ({ name, size: buf.length, b64: buf.toString('base64') });
  return {
    ok: true, version: '4.1.126.e878aa07', skill: { dir: '（假客户端）', version: '2.2.11' }, calls,
    plan: () => { calls.push('plan'); return o.plan || { ok: true, log: log(), out: 'Plan: lipo-555-breathing — 35 symbols', err: '' }; },
    geometry: () => { calls.push('geometry'); return { ok: true, geometry: o.geometry || raw('geometry-built'), log: log(), err: '' }; },
    build: (design, dir, opt) => {
      calls.push(`build${opt.force ? ' --force' : ''}${opt.allowDrc ? ' --allow-drc' : ''}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'lipo-555-breathing.eprj3'), 'fake');
      fs.mkdirSync(path.dirname(opt.report), { recursive: true });
      fs.writeFileSync(opt.report, JSON.stringify(raw('build')));
      return { ok: true, exit: 0, log: log(), out: 'build finished', err: '' };
    },
    run: (dir, name, args) => {
      calls.push(name);
      if (o[name]) return o[name](args, env, dir);
      if (name === 'readback') return env(readJson(path.join(FIX, 'readback.json')));
      if (name === 'zoom') return env({ how: 'dmt_EditorControl.zoomTo', shots: args.regions.map((r) => ({ name: r.name, b64: Buffer.from('png').toString('base64') })) });
      if (name === 'export') {
        const g = file(/^Gerber_.*\.zip$/);
        return env({ gerber: b64('Gerber.zip', g), bom: b64('BOM.xlsx', Buffer.from('xlsx')), pnp: b64('PnP.xlsx', Buffer.from('xlsx')), bomCsv: b64('BOM.csv', file(/^BOM_.*\.csv$/)), pnpCsv: b64('PnP.csv', file(/^PickAndPlace_.*\.csv$/)) });
      }
      return env(raw(name));
    },
    schDrc: () => { calls.push('sch-drc'); return env(raw('sch-drc')); },
    screenshot: (dir, out, doc) => {
      calls.push(`screenshot-${doc}`);
      const f = path.join(out, doc === 'pcb' ? 'PCB1.png' : 'P1.png');
      fs.writeFileSync(f, 'png');
      return env({ files: [{ file: f }] });
    }
  };
}

test('第 8 步（假客户端）：预检 → 几何比较 → 构建（--allow-drc）→ 泪滴 → 铺铜 → 两种 DRC → 截图 → 回读；报告都写进 reports/', async () => {
  const w = work();
  const c = fakeClient();
  const r = await runBuild({ work: w, client: c });
  assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
  assert.deepEqual(c.calls, ['plan', 'geometry', 'build --allow-drc', 'teardrops', 'pour', 'pcb-drc', 'sch-drc', 'screenshot-sch', 'screenshot-pcb', 'zoom', 'readback']);
  const rep = (f) => readJson(path.join(w, 'reports', f));
  // 局部截图：5 处泪滴 + J1、J2、SW1 + 一个安装孔
  const zooms = fs.readdirSync(path.join(w, 'reports', 'img')).filter((f) => f.startsWith('zoom-'));
  assert.ok(zooms.includes('zoom-J1.png') && zooms.includes('zoom-SW1.png') && zooms.some((f) => /^zoom-H\d+\.png$/.test(f)), zooms.join(' '));
  assert.ok(zooms.some((f) => f.startsWith('zoom-teardrop-')), zooms.join(' '));
  for (const f of ['client.json', 'geometry-built.json', 'geometry-compare.json', 'build.json', 'teardrops.json', 'pour.json', 'pcb-drc.json', 'sch-drc.json', 'readback.json', 'holes.json']) {
    assert.ok(fs.existsSync(path.join(w, 'reports', f)), f);
  }
  assert.equal(rep('client.json').ok, true);
  assert.equal(rep('geometry-compare.json').diffs.length, 0);
  assert.equal(rep('pcb-drc.json').count, 0);
  assert.equal(rep('pour.json').connected.GND, true);
  assert.ok(fs.existsSync(path.join(w, 'reports', 'img', 'pcb.png')));
  assert.ok(fs.existsSync(path.join(w, 'reports', 'img', 'sch-P1.png')));
  assert.ok(r.notes.some((n) => /几何缓存可靠/.test(n)), r.notes.join('\n'));
  assert.ok(r.notes.some((n) => /D004.*铺铜之前的预期结果/.test(n)), '构建报告里 GND 的 D004 记为说明');
  // 重建：工程已存在 → --force，旧截图删掉重拍
  fs.writeFileSync(path.join(w, 'reports', 'img', 'old.png'), 'x');
  const c2 = fakeClient();
  assert.equal((await runBuild({ work: w, client: c2 })).ok, true);
  assert.ok(c2.calls.includes('build --force --allow-drc'));
  assert.equal(fs.existsSync(path.join(w, 'reports', 'img', 'old.png')), false);
});

test('第 8 步不通过：客户端 PCB DRC 有违规（泪滴铜皮离别的网络太近）→ 位置、问题、修改；client.json 记 ok = false', async () => {
  const w = work();
  const viol = raw('pcb-drc-violation');
  const r = await runBuild({ work: w, client: fakeClient({ 'pcb-drc': (a, env) => env(viol) }) });
  assert.equal(r.ok, false);
  const d = r.issues.filter((i) => i.code === 'BLD-D01');
  assert.equal(d.length, 1);
  assert.match(d[0].where, /^\(1434\.6, 889\.9\)，第 1 层，Q1\.8/);
  assert.match(d[0].msg, /Safe Spacing/);
  assert.match(d[0].fix, /泪滴/);
  assert.equal(readJson(path.join(w, 'reports', 'client.json')).ok, false);
});

test('第 8 步：预检不通过就不构建；几何差 > 0.1 mil 时指明功能块；铺铜后 GND 没连通', async () => {
  const w = work();
  const c = fakeClient({ plan: { ok: false, log: '007', out: '', err: 'error: part U9 unknown' } });
  const r = await runBuild({ work: w, client: c });
  assert.equal(r.ok, false);
  assert.deepEqual(c.calls, ['plan']);
  assert.equal(r.issues[0].code, 'BLD-P01');
  assert.match(r.issues[0].where, /日志 #007/);

  const g = raw('geometry-built');
  const fp = g.footprints.find((f) => f.ref === 'U3');
  fp.pads[0].at = [fp.pads[0].at[0] + 0.2, fp.pads[0].at[1]];
  const w2 = work();
  const r2 = await runBuild({ work: w2, client: fakeClient({ geometry: g }) });
  const gi = r2.issues.find((i) => i.code === 'BLD-G01');
  assert.ok(gi, JSON.stringify(r2.issues));
  assert.match(gi.where, /^U3\.\d+（功能块 astable-555-cmos/);
  assert.match(gi.fix, /blocks\/astable-555-cmos\/block\.json/);
  assert.equal(r2.ok, false);

  const pour = raw('pour');
  const w3 = work();
  const r3 = await runBuild({ work: w3, client: fakeClient({ pour: (a, env) => env({ ...pour, ratlines: { total: 2, byNet: { GND: 2 } } }) }) });
  assert.equal(r3.ok, false);
  assert.ok(r3.issues.some((i) => i.code === 'BLD-R01' && /GND/.test(i.msg) && /缝合过孔|扇出/.test(i.fix)));
});

test('找不到客户端：第 8、10 步都停下，给出统一提示（不算失败）', async () => {
  const w = work();
  const missing = { ok: false, reason: 'WISH_NO_CLIENT=1（当作没有客户端）', message: CLIENT_MISSING_TEXT };
  const b = await runBuild({ work: w, client: missing });
  assert.equal(b.stop, CLIENT_MISSING_TEXT);
  assert.match(b.notes[0], /WISH_NO_CLIENT/);
  const e = await runExport({ work: w, client: missing });
  assert.equal(e.stop, CLIENT_MISSING_TEXT);
  assert.equal(fs.existsSync(path.join(w, 'reports')), false, '没有写任何报告');
});

/** 第 8 步之后的工作目录：工程和回读结果都在。 */
async function afterBuild() {
  const w = work();
  fs.mkdirSync(path.join(w, 'project'));
  fs.writeFileSync(path.join(w, 'project', 'lipo-555-breathing.eprj3'), 'fake');
  fs.mkdirSync(path.join(w, 'reports'));
  const rb = readJson(path.join(FIX, 'readback.json'));
  fs.writeFileSync(path.join(w, 'reports', 'readback.json'), JSON.stringify(rb));
  const hv = holesVsGeometry(holesFromReadback(rb), readJson(path.join(w, 'geometry.json')), readJson(path.join(w, 'design.json')));
  fs.writeFileSync(path.join(w, 'reports', 'holes.json'), JSON.stringify(hv));
  return w;
}

test('第 10 步（假客户端）：导出到 outputs/，四项核对都通过，写 reports/export.json', async () => {
  const w = await afterBuild();
  const r = await runExport({ work: w, client: fakeClient() });
  assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
  const out = fs.readdirSync(path.join(w, 'outputs')).sort();
  assert.deepEqual(out.map((f) => f.replace(/_.*\./, '_*.')), ['BOM_*.csv', 'BOM_*.xlsx', 'Gerber_*.zip', 'PickAndPlace_*.csv', 'PickAndPlace_*.xlsx']);
  const rep = readJson(path.join(w, 'reports', 'export.json'));
  assert.deepEqual(rep.checks.map((c) => [c.id, c.ok]), [['outline', true], ['drill', true], ['bom', true], ['pnp', true]]);
});

test('done 的判定：export 通过且文件哈希与 verified 一致才 done；export 期间工程被改动（哈希变了）就不算完成', async () => {
  const setup = async () => {
    const w = await workWith(baseSpec());
    const a = await afterBuild();
    for (const f of ['design.json', 'geometry.json', 'project', 'reports']) fs.cpSync(path.join(a, f), path.join(w, f), { recursive: true });
    const s = loadState(w);
    for (const st of STEPS) if (st.id !== 'export' && s.steps[st.id].status !== 'skipped') s.steps[st.id].status = 'passed';
    s.files = {};
    s.verified = { at: new Date().toISOString(), hashes: verifiedHashes(w) };
    saveState(w, s);
    assert.equal(loadState(w).current, 'export');
    assert.ok(Object.keys(s.verified.hashes).includes('project/'));
    return w;
  };
  const w = await setup();
  const r = await runCheck(w, { extra: { client: fakeClient() } });
  assert.equal(r.ok, true, JSON.stringify(r.result.issues));
  assert.equal(loadState(w).done, true);
  assert.equal(loadState(w).current, null);

  const w2 = await setup();
  const touch = fakeClient();
  const plainRun = touch.run;
  touch.run = (dir, name, args) => { fs.writeFileSync(path.join(dir, 'autosave.bak'), 'x'); return plainRun(dir, name, args); };
  const r2 = await runCheck(w2, { extra: { client: touch } });
  assert.equal(r2.ok, true, '导出核对本身通过');
  assert.equal(loadState(w2).done, false, 'project/ 的哈希与 verified 不一致');

  // 找不到客户端：runCheck 返回 stopped，不记检查结果
  const w3 = await setup();
  const r3 = await runCheck(w3, { extra: { client: { ok: false, reason: '测试' } } });
  assert.equal(r3.stopped, CLIENT_MISSING_TEXT);
  assert.equal(loadState(w3).steps.export.attempts, 0);
});
