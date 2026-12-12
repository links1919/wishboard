// 运行记录驱动：从 wish init 起，按 wish status 的当前步骤放入 golden 文件、运行 wish next / wish check，
// 每条命令经 src/client/runlog.js 记到 <work>/logs/。用法：node tools/rundrive.mjs <repo> <work> <level> [--until step]
import fs from 'node:fs';
import { sanitizeRun } from './sanitize-run.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [repo, work, level] = process.argv.slice(2);
const untilAt = process.argv.indexOf('--until');
const until = untilAt > 0 ? process.argv[untilAt + 1] : null;
const { createRunLog } = await import(pathToFileURL(path.join(repo, 'src/client/runlog.js')).href);
const { STEPS, filesOf, actorOf } = await import(pathToFileURL(path.join(repo, 'src/pipeline/steps.js')).href);
const caseDir = path.join(repo, 'cases', '01-555-breathing-typec');
const log = createRunLog(path.join(work, 'logs'));
const rel = (p) => path.relative(repo, p).split(path.sep).join('/');
const wish = (tag, args) => {
  const r = log.run(tag, process.execPath, ['bin/wish.js', ...args], { cwd: repo });
  console.log(`#${r.n} ${tag} exit=${r.exit} ${r.elapsed}s`);
  return r;
};
const t0 = Date.now();
if (!fs.existsSync(path.join(work, 'state.json'))) wish('wish-init', ['init', '--work', work, '--wish-file', path.join(caseDir, 'wish.txt'), '--level', level]);
const fails = {};
for (let guard = 0; guard < 30; guard += 1) {
  const st = JSON.parse(wish('wish-status', ['status', '--work', work, '--json']).stdout);
  if (!st.current) { console.log('DONE', st.done); break; }
  const step = STEPS.find((s) => s.id === st.current);
  if (until && step.id === until) { console.log('UNTIL', until); break; }
  wish(`wish-next-${step.id}`, ['next', '--work', work]);
  if (actorOf(step, level) !== 'tool' && step.id !== 'confirm') {
    const placed = [];
    for (const f of filesOf(step, level)) {
      const src = path.join(caseDir, 'golden', f);
      if (!fs.existsSync(src)) { console.log('NO GOLDEN', f); process.exit(3); }
      fs.copyFileSync(src, path.join(work, f));
      placed.push(`${rel(src)} → <work>/${f}`);
    }
    log.note(`golden-${step.id}`, `第 ${step.n} 步 ${step.id} 由模型产出；本运行记录用用例 01 的 golden 文件代替：\n${placed.join('\n')}`);
  }
  const args = ['check', '--work', work];
  if (step.id === 'confirm') args.push('--assume-defaults');
  const r = wish(`wish-check-${step.id}`, args);
  if (r.exit !== 0) {
    fails[step.id] = (fails[step.id] || 0) + 1;
    console.log(r.stdout.split('\n').slice(-30).join('\n'), r.stderr.slice(-2000));
    if (fails[step.id] >= 1) { console.log('STOP at', step.id); break; }
  }
}
wish('wish-status-final', ['status', '--work', work]);
if (JSON.parse(fs.readFileSync(path.join(work, 'state.json'), 'utf8')).done) console.log(sanitizeRun(work));
console.log(`elapsed ${((Date.now() - t0) / 1000).toFixed(0)} s`);
