// wish verify：指标反算、各关卡的结论、不带 --project 与带基线工程副本两种情况、通过时 state 进入 done。
// 需要官方 Skill 的用例在找不到时自动跳过，并写明原因。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './helpers.js';
import { deriveMetrics, collectProviders } from '../src/verify/derive.js';
import { runVerify, topFixes } from '../src/verify/index.js';
import { findSkill, skillCandidates, normalize } from '../src/verify/official.js';
import { toMarkdown, writeReports } from '../src/verify/report.js';
import { classifyValidateErrors, parseRecordLine } from '../src/verify/false-positives.js';
import { runCheck } from '../src/pipeline/runner.js';
import { loadState, saveState, recordResult } from '../src/pipeline/state.js';
import { spawnSync } from 'node:child_process';
import { STEPS } from '../src/pipeline/steps.js';
import { workWith, baseSpec } from './spec-helpers.js';

const BASE = path.join(REPO_ROOT, 'test', 'fixtures', '555-baseline');
const DESIGN = path.join(BASE, 'design.json');
const GEOMETRY = path.join(BASE, 'geometry-v2.json');
const SPEC01 = path.join(REPO_ROOT, 'cases', '01-555-breathing-typec', 'golden', 'spec.json');
const PROJECT = path.join(REPO_ROOT, 'runs', '2026-12-06_opus-5.5_555', 'project');
const MINI = path.join(REPO_ROOT, 'test', 'fixtures', 'verify-mini', 'design.json');
const MINI_GEO = path.join(REPO_ROOT, 'test', 'fixtures', 'verify-mini', 'geometry.json');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const spawnWish = (args) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'wish.js'), ...args], { encoding: 'utf8', cwd: REPO_ROOT }).stdout;
const gate = (r, id) => r.gates.find((g) => g.id === id);
const noSkill = { candidates: [{ dir: path.join(os.tmpdir(), 'wish-no-such-skill'), from: '测试用的空目录' }] };

function hashTree(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else h.update(e.name).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

test('指标反算：基线的 555 周期与 TP4056 充电电流（识别规则），均在用例 01 的范围内', () => {
  const r = deriveMetrics(readJson(DESIGN), readJson(SPEC01));
  const by = Object.fromEntries(r.items.map((m) => [m.key, m]));
  assert.equal(by.period.status, 'pass');
  assert.ok(Math.abs(by.period.value - 4.8995) < 1e-3);
  assert.match(by.period.how, /R8 47k、R9 330k、C6 10uF → ne555\.astable/);
  assert.equal(by.charge_current.status, 'pass');
  assert.ok(Math.abs(by.charge_current.value - 0.30769) < 1e-4);
  assert.match(by.charge_current.how, /R3 3\.9k/);
});

test('指标反算：器件值改了就不达标；meta.wishboard.metrics 绑定优先；识别不唯一时不猜', () => {
  const d = readJson(DESIGN);
  d.parts.find((p) => p.id === 'R3').value = '2k';
  const bad = deriveMetrics(d, readJson(SPEC01)).items.find((m) => m.key === 'charge_current');
  assert.equal(bad.status, 'fail');
  assert.ok(Math.abs(bad.value - 0.6) < 1e-9);

  const m = readJson(DESIGN);
  m.meta.wishboard = { metrics: { period: { fn: 'ne555.astable', args: { ra: 'R8', rb: 'R9', c: '22uF' } } } };
  const p = deriveMetrics(m, readJson(SPEC01)).items.find((x) => x.key === 'period');
  assert.match(p.how, /^meta\.wishboard\.metrics\.period：R8 47k、R9 330k、c = 22uF/);
  assert.equal(p.status, 'fail', '22 µF 时周期约 10.8 s');

  const two = readJson(DESIGN);
  two.parts.push({ ...two.parts.find((x) => x.id === 'U3'), id: 'U9' });
  const amb = deriveMetrics(two, readJson(SPEC01)).items.find((x) => x.key === 'period');
  assert.equal(amb.status, 'unchecked');
  assert.match(amb.reason, /有 2 处都能算出 period/);

  const broken = readJson(DESIGN);
  broken.parts.find((x) => x.id === 'R9').pins = { 1: 'TMR_DIS', 2: 'X' };
  assert.match(collectProviders(broken).notes[0], /RB（TMR_DIS–TMR_CAP） 没找到/);
});

test('verify 不带 --project：官方检查跳过；规格达标通过；布局有 must 级不通过，总结论不通过，列出前 5 项', () => {
  const r = runVerify({ spec: SPEC01, design: DESIGN, geometry: GEOMETRY });
  assert.equal(r.schema, 'wishboard-verify/1');
  assert.deepEqual(r.gates.map((g) => [g.id, g.verdict]), [['pipeline', 'skip'], ['spec', 'pass'], ['layout', 'fail'], ['official', 'skip']]);
  assert.match(gate(r, 'official').summary, /没有提供工程/);
  assert.match(gate(r, 'layout').summary, /质量分（通过率）12\/35（34\.3 %）；must 级不通过 4 条、无法判断 1 条（都算不通过）；should 级不通过 14 条、无法判断 2 条（不卡关，只计入通过率）/);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.top.length, 5);
  assert.ok(r.top.every((t) => t.gate === 'layout'));
  // must 级“无法判断”算不通过，修改建议写明 meta.layout 里补什么（基线 J2 插口朝向未知，贴上板边）
  const j2 = gate(r, 'layout').items.find((i) => i.code === 'WL-MECH-001');
  assert.equal(j2.level, 'error');
  assert.equal(j2.unknown, true);
  assert.match(j2.text, /（must，无法判断）：J2（对外/);
  assert.match(j2.fix, /meta\.layout\.connectors 里为 J2 加一条声明：\{"ref":"J2","role":"user-facing","edge":"top","facing":"\+Y"\}/);
  assert.deepEqual(gate(r, 'layout').must.unknown, ['WL-MECH-001']);
  assert.equal(r.official_skill, null);
  const md = toMarkdown(r);
  assert.match(md, /总结论：\*\*不通过\*\*/);
  assert.match(md, /✓ 呼吸周期（period）：实际 4\.9 s，要求 3 s～6 s，达标/);
  assert.match(md, /官方 Skill：未使用/);
});

test('布局关卡（最终关卡）：没有 geometry 不通过；should 级不通过和无法判断不卡关，只计入通过率', () => {
  const no = runVerify({ design: MINI });
  const l = gate(no, 'layout');
  assert.equal(l.verdict, 'fail');
  assert.equal(l.items[0].code, 'NO-GEOMETRY');
  assert.equal(l.items[0].fix, '缺少 geometry.json，先运行 compose，或用官方 `build.js --geometry` 导出');
  assert.match(l.summary, /^缺少 geometry\.json；质量分（通过率）/);
  const yes = runVerify({ design: MINI, geometry: MINI_GEO });
  const l2 = gate(yes, 'layout');
  assert.equal(l2.verdict, 'pass', JSON.stringify(l2.items.filter((i) => i.level === 'error')));
  assert.deepEqual([l2.must.fail, l2.must.unknown], [[], []]);
  assert.ok(l2.should.fail.length > 0 && l2.should.unknown.length > 0, 'mini 设计有 should 级不通过和无法判断，但不卡关');
  assert.ok(l2.items.every((i) => i.level === 'warning'));
  assert.match(l2.summary, /^质量分（通过率）\d+\/\d+（[\d.]+ %）/);
});

test('单独运行 lint-pcb 不受影响：没有 geometry 时如实报告“无法判断”，不算不通过', async () => {
  const { runLint } = await import('../src/lint/index.js');
  const { loadRules, DEFAULT_RULES } = await import('../src/lint/load.js');
  const rep = runLint({ design: readJson(MINI), geometry: null, rulesDoc: loadRules(DEFAULT_RULES) });
  assert.ok(rep.results.some((x) => x.severity === 'must' && x.status === 'unknown'));
  assert.ok(!rep.results.some((x) => x.severity === 'must' && x.status === 'fail'));
});

test('verify：--require-official 时缺工程或找不到官方 Skill 算不通过；否则找不到只记“跳过”', () => {
  const a = runVerify({ design: MINI, geometry: MINI_GEO, requireOfficial: true });
  assert.equal(gate(a, 'official').verdict, 'fail');
  const b = runVerify({ design: MINI, geometry: MINI_GEO, project: PROJECT, skillOptions: noSkill });
  assert.equal(gate(b, 'official').verdict, 'skip');
  assert.equal(gate(b, 'official').summary, '跳过（未找到官方 Skill）');
  assert.match(gate(b, 'official').tried[0], /测试用的空目录.*不存在/);
  assert.equal(b.verdict, 'pass');
  const c = runVerify({ design: MINI, geometry: MINI_GEO, project: PROJECT, skillOptions: noSkill, requireOfficial: true });
  assert.equal(c.verdict, 'fail');
});

test('validate 误报识别：空记录体降为警告并附文件名和行号；记录体不为空但 path 错、其他错误、副本外的文件仍是错误', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-fp-'));
  const pcb = path.join(root, 'project', 'pcb', 'PCB1.epcb2');
  fs.mkdirSync(path.dirname(pcb), { recursive: true });
  fs.writeFileSync(pcb, [
    '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB"}|',
    '{"type":"POUR","ticket":2,"id":"aaa"}|||',
    '{"type":"POUR","ticket":3,"id":"bbb"}||{"netName":"GND","path":"R 0 0 10 10"}|',
    '{"type":"FILL","ticket":4,"id":"ccc"}||{"path":[["R",0,0,10,10,0,0]]}|',
    '{"type":"REGION","ticket":5,"id":"ddd"}|||',
    '{"type":"REGION","ticket":6,"id":"ddd"}||{"path":[]}|'
  ].join('\n'));
  const msg = (type, id, file = pcb) => ({ level: 'error', code: null, msg: `${file}: ${type} ${id} path must be an array of polygon arrays` });
  const outside = path.join(os.tmpdir(), 'elsewhere.epcb2');
  const r = classifyValidateErrors([msg('POUR', 'aaa'), msg('POUR', 'bbb'), msg('REGION', 'ddd'), msg('POUR', 'zzz'), msg('POUR', 'aaa', outside),
    { level: 'error', code: null, msg: `${pcb}: duplicate id aaa` }], { root });
  assert.deepEqual(r.knownFalse.map((k) => [k.type, k.id, k.file, k.lines, k.level]), [['POUR', 'aaa', 'project/pcb/PCB1.epcb2', [2], 'warning']]);
  assert.equal(r.knownFalse[0].msg, '官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 2 行，POUR aaa（project/pcb/PCB1.epcb2）');
  assert.deepEqual(r.errors.map((e) => e.msg.replace(`${pcb}: `, '').replace(`${outside}: `, '')), [
    'POUR bbb path must be an array of polygon arrays',
    'REGION ddd path must be an array of polygon arrays',
    'POUR zzz path must be an array of polygon arrays',
    'POUR aaa path must be an array of polygon arrays',
    'duplicate id aaa'
  ], '记录体不为空但 path 错（bbb）、同 id 另有一条 path 错（ddd）、找不到记录（zzz）、副本外的文件、其他错误：都仍是错误');
  assert.deepEqual(parseRecordLine('{"type":"POUR","ticket":2,"id":"aaa"}|||'), { type: 'POUR', id: 'aaa', body: '' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('查找官方 Skill 的顺序：WISH_EPRJ3_DIR → ~/.claude → ~/.codex → ~/.agents', () => {
  const list = skillCandidates({ env: { WISH_EPRJ3_DIR: '/x/eprj3' }, home: '/home/u' });
  assert.deepEqual(list.map((c) => c.from), ['环境变量 WISH_EPRJ3_DIR', '~/.claude/skills/easyeda-eprj3', '~/.codex/skills/easyeda-eprj3', '~/.agents/skills/easyeda-eprj3']);
  assert.equal(list[3].dir, path.join('/home/u', '.agents', 'skills', 'easyeda-eprj3'));
  assert.equal(skillCandidates({ env: {}, home: '/h' }).length, 3);
});

test('官方结果的归一化：netcheck、drc 和一般格式', () => {
  assert.deepEqual(normalize('validate', { errors: ['a', { code: 'X1', msg: 'b' }], warnings: [] }).errors.map((e) => [e.code, e.msg]), [[null, 'a'], ['X1', 'b']]);
  const n = normalize('netcheck', { match: true, summary: { schematic: { pins: 93 }, pcb: [{ pads: 99 }] }, issues: [] });
  assert.equal(n.summary, '网表一致（93 个引脚 ↔ 99 个焊盘）');
  assert.equal(normalize('netcheck', { match: false, summary: {}, issues: [] }).errors.length, 1);
  const d = normalize('drc', { findings: [{ code: 'D010', level: 'warn', msg: 'm', ref: 'J1' }, { code: 'D001', level: 'error', msg: 'e' }], errors: 1, warnings: 1, score: 70, counts: {} });
  assert.deepEqual([d.errors.length, d.warnings.length, d.warnings[0].code], [1, 1, 'D010']);
});

test('verify 带基线工程副本：官方检查在临时副本上运行，结果与 RUN.md 第 4 节一致，原工程不变', (t) => {
  const skill = findSkill();
  if (skill.notFound) { t.skip(`未找到官方 easyeda-eprj3 Skill（找过：${skill.tried.join('；')}），跳过需要官方脚本的用例`); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-verify-test-'));
  const proj = path.join(tmp, 'project');
  fs.cpSync(PROJECT, proj, { recursive: true });
  const before = hashTree(proj);
  const baseBefore = hashTree(PROJECT);
  const r = runVerify({ spec: SPEC01, design: DESIGN, geometry: GEOMETRY, project: proj });
  const o = gate(r, 'official');
  const ck = Object.fromEntries(o.checks.map((c) => [c.id, c]));
  assert.deepEqual([ck.erc.status, ck.erc.errors.length, ck.erc.warnings.length], ['pass', 0, 0], 'ERC 0 错误 0 警告');
  assert.equal(ck.netcheck.summary, '网表一致（93 个引脚 ↔ 99 个焊盘）');
  assert.deepEqual([ck.drc.errors.length, ck.drc.warnings.length, ck.drc.score], [0, 6, 82], 'DRC 0 错误、6 个警告、82 分');
  assert.ok(ck.drc.warnings.every((w) => w.code === 'D010'));
  assert.equal(ck.intent.status, 'pass');
  // RUN.md 没有记录 validate.js：官方 validate 对基线 PCB 里两条空记录体的 POUR 删除记录报错，识别为已知误报
  assert.equal(ck.validate.status, 'pass');
  assert.deepEqual(ck.validate.errors, []);
  assert.deepEqual(ck.validate.knownFalse.map((k) => [k.type, k.id, k.file, k.lines]),
    [['POUR', 'e75c8cb2bbb8bba5', 'project/pcb/PCB1.epcb2', [2231]], ['POUR', '16d3f5894b693e12', 'project/pcb/PCB1.epcb2', [2233]]]);
  assert.ok(ck.validate.knownFalse.every((k) => k.msg.startsWith('官方 validate 误报：客户端删除记录（空记录体，格式见官方 lib/eprj3.js 第 9 行）：PCB1.epcb2 第 22')));
  assert.ok(ck.validate.knownFalse.every((k) => k.original.startsWith('<副本>/project/')), '报告里不出现临时目录的真实路径');
  assert.equal(o.verdict, 'pass');
  assert.match(o.summary, /validate 通过（已识别的误报 2 条）/);
  assert.equal(o.knownFalse.length, 2);
  assert.ok(!o.items.some((i) => /path must be an array/.test(i.text)), '误报不进“最需要先修的”');
  assert.match(toMarkdown(r), /## 5\. 已识别的误报/);
  assert.equal(r.official_skill.version, skill.version);
  assert.equal(r.top[0].gate, 'layout');
  assert.equal(hashTree(proj), before, '传入的工程没有被改动');
  assert.equal(hashTree(PROJECT), baseBefore, '基线 run 目录没有被改动');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('流水线关卡：前面的步骤没通过时不通过；verify 只出报告，不改 state.json', async () => {
  const work = await workWith(baseSpec());
  const r = runVerify({ work, design: MINI });
  assert.equal(gate(r, 'pipeline').verdict, 'fail');
  assert.match(gate(r, 'pipeline').items[0].text, /第 1 步 spec 还没有通过（pending）/);
  assert.match(gate(r, 'pipeline').items.find((i) => i.text.includes('compose')).fix, /运行 wish next/);
  assert.match(gate(r, 'pipeline').items.find((i) => i.text.includes('build')).text, /第 8 步 build 待客户端（任务 04）/);
  assert.equal(r.top[0].gate, 'pipeline');
  assert.equal(loadState(work).done, false);
});

test('第 9 步 verify 通过：记 verified（文件哈希），done 仍为 false；之后改文件 → status 和 next 都提示重新 verify', async () => {
  const work = await workWith(baseSpec());
  fs.copyFileSync(MINI, path.join(work, 'design.json'));
  fs.copyFileSync(MINI_GEO, path.join(work, 'geometry.json'));
  const s = loadState(work);
  for (const st of STEPS) if (st.n < 9 && s.steps[st.id].status !== 'skipped') s.steps[st.id].status = 'passed';
  s.files = {};
  saveState(work, s);
  assert.equal(loadState(work).current, 'verify');
  const r = await runCheck(work, { extra: { verify: { skillOptions: noSkill } } });
  assert.equal(r.ok, true, JSON.stringify(r.result.issues));
  assert.equal(r.result.report.verdict, 'pass');
  assert.equal(gate(r.result.report, 'pipeline').verdict, 'pass');
  assert.equal(gate(r.result.report, 'spec').verdict, 'pass', 'mini 设计的 555（47k、330k、10uF）周期 4.9 s，在 baseSpec 的 3～6 s 内');
  assert.equal(gate(r.result.report, 'layout').verdict, 'pass');
  let st = loadState(work);
  assert.equal(st.done, false, 'export（任务 04）之前到不了 done');
  assert.deepEqual(Object.keys(st.verified.hashes), ['spec.json', 'design.json', 'geometry.json']);
  assert.ok(!Number.isNaN(Date.parse(st.verified.at)));
  assert.equal(st.current, 'export');
  assert.ok(fs.existsSync(path.join(work, 'reports', 'verify.md')));
  assert.equal(readJson(path.join(work, 'reports', 'verify.json')).verdict, 'pass');

  // 第 10 步 export 通过、文件没改 → done（export 尚未实现，这里直接记录一次通过的结果）
  const done = loadState(work);
  recordResult(work, done, 'export', { ok: true });
  assert.equal(done.done, true);

  // verify 之后改了 geometry.json：清掉 verified，回到第 9 步，status 和 next 都提示
  fs.appendFileSync(path.join(work, 'geometry.json'), ' ');
  const status = spawnWish(['status', '--work', work]);
  assert.match(status, /已校验：否——已校验，但之后文件有改动，需要重新 verify（改动：geometry\.json）/);
  assert.match(status, /完成：否/);
  const card = spawnWish(['next', '--work', work]);
  assert.match(card, /注意：已校验，但之后文件有改动，需要重新 verify（改动：geometry\.json）/);
  st = loadState(work);
  assert.equal(st.verified, undefined);
  assert.equal(st.done, false);
  assert.equal(st.current, 'verify');
  assert.deepEqual(st.verify_stale.files, ['geometry.json']);

  // 重新 verify 通过：提示消失；export 之前又改了文件 → export 通过也不算 done
  assert.equal((await runCheck(work, { extra: { verify: { skillOptions: noSkill } } })).ok, true);
  st = loadState(work);
  assert.equal(st.verify_stale, undefined);
  assert.match(spawnWish(['status', '--work', work]), /已校验：是（/);
  fs.appendFileSync(path.join(work, 'spec.json'), ' ');
  recordResult(work, st, 'export', { ok: true });
  assert.equal(st.done, false, '文件与 verified 记录不一致时 export 通过也不算完成');
});

test('前 5 项的排序：流水线 → 官方错误 → 指标 → 布局 must → 布局 should', () => {
  const g = (id, items, verdict = 'fail') => ({ id, verdict, items });
  const top = topFixes([
    g('layout', [{ level: 'warning', text: 'L-should' }, { level: 'error', text: 'L-must' }]),
    g('spec', [{ level: 'error', text: 'S' }]),
    g('official', [{ level: 'error', text: 'O' }]),
    g('pipeline', [{ level: 'error', text: 'P' }])
  ], 5);
  assert.deepEqual(top.map((t) => t.text), ['P', 'O', 'S', 'L-must', 'L-should']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-rep-'));
  const files = writeReports(runVerify({ design: MINI }), dir);
  assert.ok(fs.existsSync(files.md) && fs.existsSync(files.json));
});
