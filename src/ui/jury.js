// 陪审团：另请一个全新对话的 AI，站在用户这边看当前这一步的正式版，只提意见。
// 它看的是临时拷贝，看完就删。采不采纳由用户点；采纳的意见当成用户的要求发给画板的 AI。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { alive, ensureDir, lockedSync, read, save } from '../util/atomic.js';
import { activeProposal, findSnapshot, hasReview, isPlaceDir, readPlacement, readSnapshot, reviewOf } from './place.js';
import { placementKey } from '../exam/run.js';
import { loadReviewState } from '../route/review.js';
import { inspect, progress } from '../stages/progress.js';
import { bytesOf, checkAll, hasBoard, stateOf } from '../sch/workspace.js';
import { readSheet } from '../sch/sheet.js';
import { program, runAI } from './ai-process.js';
import { queue } from './events.js';

const MOST = 5, KEEP = 20, prefix = 'wish-jury-';
const sha = data => createHash('sha256').update(data).digest('hex').slice(0, 16);
const bytes = file => { try { return fs.readFileSync(file); } catch { return Buffer.alloc(0); } };

// ---------------------------------------------------------------- 看的是哪一版
// AI 交了方案还在等用户采用时，用户正要看的是这一版。
const offered = dir => { const p = activeProposal(dir); return p && !p.auto ? p : null; };
/** 用户正在看的版本。key 只跟内容走：第 2 步的摆放原样进第 3 步，方案采用成正式版，仍算同一版。 */
export function versionOf(dir, sheet) {
  if (sheet) { const v = stateOf(dir).当前; return { step: 0, key: 'sch:' + v, label: '原理图 ' + v }; }
  const p = progress(dir), step = p.当前;
  if (hasReview(dir) && (p.已有PCB || step >= 4)) {
    const { current, versions } = loadReviewState(reviewOf(dir)), v = versions[current] || {};
    return { step, key: ['route', current, v.boardHash, v.routesHash].join(':'), label: '布线 ' + current };
  }
  const same = names => names.map(n => bytes(path.join(dir, n + '.json')));
  if (step === 1) return { step, key: 'net:' + sha(Buffer.concat(same(['分组', '电路要点', '网络', '板子']))), label: '第 1 步的整理结果' };
  const wait = offered(dir), rows = wait ? readSnapshot(dir, wait.snapshot).rows : readPlacement(dir).rows;
  return { step, key: 'place:' + sha(Buffer.concat([Buffer.from(placementKey(rows)), ...same(['网络', '板子'])])),
    label: wait ? '摆放 ' + wait.snapshot + '（还没采用）' : '第 ' + step + ' 步的摆放', ...(wait && { wait: wait.seq }) };
}
function named(dir, at) {
  const no = at.key.startsWith('place:') && !at.wait && findSnapshot(dir, readPlacement(dir).rows);
  return no ? { ...at, label: '摆放 ' + no } : at;
}
/** 这一步是不是真的做完了、在等用户确认。没做完的不自动看。 */
function finished(dir, sheet) {
  if (!sheet) return !!offered(dir) || inspect(dir, progress(dir).当前).ok; // 交得上来的方案都查过合法
  const st = stateOf(dir), r = checkAll(bytesOf(dir, st.当前));
  return r.parts > 0 && !r.errors.length && st.当前 !== st.已确认;
}

// ---------------------------------------------------------------- 临时拷贝
const boardJson = ['器件', '网络', '原始网络', '板子', '分组', '模块', '电路要点', '原理图位置', '进度', 'placement', '沿用走线', 'route-plan', 'design', 'geometry', '终审报告'].map(n => n + '.json');
/** 只拷看这一版用得着的文件：不带草稿、旧版本、看板记录和令牌。文字里写着的原目录换成拷贝的位置，照着抄命令也碰不到真板子。 */
export function copyBoard(dir, sheet) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix)), to = path.join(root, 'board');
  const spell = d => [d.replaceAll('\\', '\\\\'), d, d.replaceAll('\\', '/')]; // JSON 里、平常、斜杠三种写法
  const real = [...new Set([path.resolve(dir), fs.realpathSync(dir)])].flatMap(spell), mine = spell(to);
  const put = (...rel) => {
    const from = path.join(dir, ...rel), target = path.join(to, ...rel);
    if (!fs.lstatSync(from, { throwIfNoEntry: false })?.isFile()) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let data = fs.readFileSync(from);
    if (/\.(md|json)$/.test(from) && data.includes(path.basename(path.resolve(dir))))
      data = real.reduce((s, d, i) => s.replaceAll(d, mine[i % 3]), data.toString('utf8'));
    fs.writeFileSync(target, data);
  };
  try {
    fs.mkdirSync(to);
    for (const name of [...fs.readdirSync(dir).filter(n => n.endsWith('.md')), ...boardJson, 'original.epro2']) put(name);
    const wait = !sheet && offered(dir);
    if (wait) save(path.join(to, 'placement.json'), readSnapshot(dir, wait.snapshot).rows);
    // 原工程多半在另一块真板子的目录里，也指到拷贝里的那份。
    const state = path.join(to, '进度.json'), p = read(state);
    if (p?.原工程) save(state, { ...p, 原工程: { ...p.原工程, path: path.join(to, 'original.epro2') } });
    const st = stateOf(dir);
    if (st) {
      put('sch', '状态.json');
      for (const v of new Set([st.当前, st.已确认])) if (/^v\d+$/.test(v)) put('sch', v + '.epro2');
    }
    if (!sheet && hasReview(dir)) {
      const review = reviewOf(dir), { current, baseVersion } = loadReviewState(review);
      for (const name of fs.readdirSync(review)) if (name.endsWith('.json') && name !== 'manual.json') put('review', name);
      for (const v of new Set([current, baseVersion || 'v0'])) if (/^\w+$/.test(v) && fs.existsSync(path.join(review, v)))
        for (const name of fs.readdirSync(path.join(review, v))) if (name.endsWith('.json')) put('review', v, name);
    }
    return { root, dir: to };
  } catch (e) { discard(root); throw e; }
}
// 子进程刚结束时文件可能还占着，隔一会儿再试。删不掉就留给系统清理，不影响意见。
function discard(root) {
  if (root && path.basename(root).startsWith(prefix)) fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
}

// ---------------------------------------------------------------- 问什么
const stepName = step => step ? '第 ' + step + ' 步' : '原理图';
const fate = i => i.state === 'taken' ? '用户采纳了' + (i.said ? '，改成：' + i.said : '') : i.state === 'dropped' ? '用户说不用' : '还没决定';
/** 给陪审团的话。dir 是拷贝的位置。 */
export function brief(dir, at, rounds = []) {
  const wish = 'node bin/wish.js ', q = (...name) => '"' + path.join(dir, ...name) + '"', st = stateOf(dir), sch = st && q('sch', st.当前 + '.epro2');
  const sheet = st ? [wish + 'sch view ' + sch + ' --out ' + q('原理图') + ' 画出原理图，打开看', wish + 'sch show ' + sch + ' --ref U1 看某个器件的引脚'] : [];
  const place = [wish + 'place check --place ' + q() + ' 画出 摆放.png，并报飞线长度和交叉数。打开看，加 --zoom @C3:F4 放大一块',
    'placement.json 是各器件的位置（mil，原点在板子左下角），器件.json 有外框和焊盘，网络.json 是谁连着谁。拷贝随便改：改完再跑一次 place check，就能比出改前改后'];
  const route = [wish + 'route review show --dir ' + q('review') + ' 画出整板布线图，按它报的位置打开看，加 --zoom "@B2:D3" 放大一块'];
  const look = [...at.key.startsWith('route:') ? route : at.step > 1 ? place : [], ...sheet, ...(at.step === 1 ? ['分组.md、电路要点.md 是 AI 整理的结果'] : [])];
  const past = rounds.flatMap(r => r.items.map(i => '- ' + stepName(r.step) + '「' + i.title + '」' + fate(i))).slice(-25);
  return ['你是陪审团：站在用户这一边，替他看另一个 AI 刚画完的板子。用户不懂硬件，看着图不知道该提什么意见。你来挑毛病，采不采纳由他定。你只提意见。',
    '工作目录是 WishBoard 仓库，板子的临时拷贝在 ' + dir + '，事后由看板收走，你不用清理。只在拷贝里读写、试改、写脚本，不要去找或改别处的板子，不要用 wish ui，不要打开嘉立创客户端，不要读取或输出任何密钥。',
    '先读拷贝里的 笔记.md（用户说过的要求，后面的覆盖前面的）、交接.md（画板的 AI 写的约束和余地，有才看）、检查结果.txt。这次看' + stepName(at.step) + '，' + at.label + '。看图和数据的办法：',
    ...look.map(s => '- ' + s),
    '三个角度都认真想一遍再写：',
    '1. 用起来。把成品拿在手里过一遍它的一天：从哪面看、怎么拿怎么放、插电、操作、看结果，以后更新程序和维修。每个要插线、要用手碰、要用眼看的东西逐个问：为什么放在这里？够得着吗？线和手会不会挡住或碰到别的？方向对吗？同类的顺不顺手、齐不齐？',
    '2. 电路和走线。从图上找最乱、最长、互相交叉最多的几组线，再问根子在哪：位置、朝向、正反面，还是引脚的接法。画板的 AI 自己没去动的地方，尤其值得重新想。能改的就在拷贝里真改一版，用数字比较。再看供电路径、去耦、时钟和怕干扰的部分。',
    '3. 生产和焊接。能不能贴、能不能焊、坏了能不能修：谁和谁挨得过近（自己算最小间距，检查说合法只是底线）、离板边多远、高的挡不挡矮的、有没有要另外手焊或难买的。',
    '只说值得改的，最重要的放前面，最多 ' + MOST + ' 条，没有就不提，别凑数。每条都要核实过：量过、算过，或在拷贝里试过。用户明确要求过的做法不算毛病。要改原理图的也可以提，写明代价。控制在十来分钟，别重跑整板布线。',
    ...(past.length ? ['以前说过的意见。采纳的和说不用的别再提（采纳了却没改对的可以提，标题里说明）；还没决定的，现在仍然成立就再提一次：', ...past] : []),
    '标题、为什么、代价给不懂硬件的人看，要短：用大白话，不写英文缩写、网络名、位号和内部编号，用“插电源的口”“最大的那颗芯片”这样的叫法。“怎么改”也是给他看的，一句话说清挪去哪边、换什么，不写坐标。坐标、角度、引脚对应和试改得到的数字写进“细节”，画板的 AI 照着做。“器件”里逐个写位号，用户点开意见时会在图上标出来，别漏。',
    '最后只回一段 JSON，前后不要别的字，没有意见时“意见”给空数组：',
    '{"意见":[{"标题":"一句话说清要改什么，25 字以内","为什么":"对用户有什么影响，一句话","器件":["涉及的位号"],"网络":[],"怎么改":"一句话，40 字以内","细节":"给画板 AI 的位号、坐标和数字","代价":"比如：只挪一个件；或：要先改原理图，再重新布线","要改原理图":false,"把握":"查实了 或 估计"}]}'].join('\n');
}

// ---------------------------------------------------------------- 听懂它的回答
const text = (value, max) => {
  const s = [...(Array.isArray(value) ? value.join('；') : ['string', 'number'].includes(typeof value) ? String(value) : '').replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim()];
  return s.length > max ? s.slice(0, max - 1).join('') + '…' : s.join('');
};
const loose = raw => {
  for (const s of [raw, raw.replace(/,\s*([\]}])/g, '$1').replace(/[\r\n\t]+/g, ' ')]) try { return JSON.parse(s); } catch { /* 换一种读法 */ }
};
// 从 at 处的括号起，取到配对的那一个。
function balanced(s, at) {
  let depth = 0, quoted = false;
  for (let i = at; i < s.length; i++) {
    if (quoted) { if (s[i] === '\\') i++; else if (s[i] === '"') quoted = false; }
    else if (s[i] === '"') quoted = true;
    else if ('{['.includes(s[i])) depth++;
    else if ('}]'.includes(s[i]) && !--depth) return s.slice(at, i + 1);
  }
  return '';
}
// 先找完整的一份；整份坏了或后半截断了，就把单条完整的捞出来。什么都没有返回 null。
function rawOpinions(s) {
  if (s.trim() === '[]') return [];
  const singles = [];
  for (let i = 0; i < s.length; i++) {
    if (!'{['.includes(s[i])) continue;
    const raw = balanced(s, i), data = raw && loose(raw), list = Array.isArray(data) ? data : data?.意见;
    if (Array.isArray(list) && (list.some(o => o?.标题) || list !== data && !list.length)) return list;
    if (data?.标题) { singles.push(data); i += raw.length - 1; }
  }
  return singles.length ? singles : null;
}
// 写成数组、一句话、对象都认，“LED1–LED8”展开，“C6（供电）”只取位号，不认识的去掉。
const words = v => v && typeof v === 'object' ? Object.values(v).flatMap(words) : String(v ?? '').split(/[、,，;；]+/).map(s => s.trim());
function known(value, all) {
  const out = new Set();
  const take = one => {
    const [, head, from, end] = /^([A-Za-z_]+)(\d+)\s*[-–—~～至到]\s*[A-Za-z_]*(\d+)$/.exec(one) || [];
    if (all.has(one)) out.add(one);
    else if (head && end - from < 400) for (let n = Number(from); n <= end; n++) { if (all.has(head + n)) out.add(head + n); }
    else return false;
    return true;
  };
  for (const s of words(value)) if (!take(s)) s.split(/[^\w]+/).forEach(take);
  return [...out];
}
// 忘了写“器件”就从改法里找，“@C3:F4”是图上的格子，不是位号。
const partsOf = (o, refs) => [o.器件, [o.怎么改, o.细节].map(s => text(s, 2000).replace(/@\w+(:\w+)?/g, ' '))].map(v => known(v, refs)).find(r => r.length) || [];
/** 返回意见数组，空数组是没有意见；看不懂返回 null。 */
export function opinions(answer, { refs = new Set(), nets = new Set() } = {}) {
  const list = rawOpinions(String(answer ?? ''));
  const items = list?.filter(o => text(o?.标题, 80) && text(o.怎么改 || o.细节 || o.为什么, 10)).slice(0, MOST).map((o, i) => ({ no: i + 1,
    title: text(o.标题, 80), why: text(o.为什么, 300), refs: partsOf(o, refs), nets: known(o.网络, nets), how: text(o.怎么改, 500), detail: text(o.细节, 800), cost: text(o.代价, 160),
    sheet: o.要改原理图 === true || /^(是|要|true)/.test(o.要改原理图), sure: /查实|核实/.test(o.把握) && !/[没未]/.test(o.把握), state: '' }));
  return !items || list.length && !items.length ? null : items;
}
function names(dir, sheet) {
  if (sheet) {
    const data = bytesOf(dir, stateOf(dir).当前), pages = readSheet(data).pages.map(page => readSheet(data, { page }));
    return { refs: new Set(pages.flatMap(p => p.parts.map(x => x.ref))), nets: new Set(pages.flatMap(p => Object.keys(p.nets))) };
  }
  if (isPlaceDir(dir)) return { refs: new Set(read(path.join(dir, '器件.json')).map(p => p.位号)), nets: new Set(read(path.join(dir, '网络.json')).map(n => n.网络)) };
  const { parts } = read(path.join(dir, 'design.json'), { parts: [] }); // 带着布线导入的板没有摆放文件
  return { refs: new Set(parts.map(p => p.id)), nets: new Set(parts.flatMap(p => Object.values(p.pins || {}))) };
}

/** 采纳的几条合成给画板 AI 的一条要求。sheet：在原理图页采纳；old：板子已经不是当时看的那一版。 */
export function request(items, { sheet, old, wait } = {}) {
  const redraw = sheet ? [] : items.flatMap((i, k) => i.sheet ? [k + 1] : []), end = s => s.replace(/[。.；;\s]+$/, '') + '。';
  return ['用户采纳了陪审团（站在用户这边看图的另一个 AI）的 ' + items.length + ' 条意见，请照着改，改完照常检查、看图、汇报：',
    ...items.map((i, k) => (k + 1) + '. ' + [i.title, i.said ? '用户要求这样改：' + i.said : i.how && '怎么改：' + i.how, i.detail && (i.said ? '陪审团原来的细节，和用户的话对不上时听用户的：' : '试改的细节供参考：') + i.detail, i.why && '为什么：' + i.why,
      i.refs.length && '涉及：' + i.refs.slice(0, 30).join('、') + (i.refs.length > 30 ? ' 等 ' + i.refs.length + ' 个' : '')].filter(Boolean).map(end).join('')),
    ...(wait ? ['这些话是对你刚交的主动方案 ' + wait + ' 说的，用户还没采用它。以它为底改，再交一版。'] : []),
    ...(old ? ['这些话是对 ' + old + ' 说的，板子后来改过，先核实还成不成立。'] : []),
    ...(redraw.length ? ['第 ' + redraw.join('、') + ' 条要改原理图，不能只改 PCB：先用 sch propose 交一版新原理图，汇报里说清改了什么，请用户到「原理图」页确认带到板子。确认之前，受它影响的摆放和走线先别动，其余的先做。'] : []),
    '改了反而更差或做不到的，别硬改，汇报里说明原因。当前这一步改不了的，说明要退回哪一步，请用户来点。'].join('\n');
}

// ---------------------------------------------------------------- 一块板的陪审团
// 默认和画板用同一个程序、中等思考强度：新开的对话已经够独立，也不会悄悄用掉另一家的额度。
const defaults = { auto: true, provider: '', executable: '', model: '', effort: 'medium' };

/** ai 是同一个服务里的连接（见 live.js），用来知道画板用的是哪个程序、连没连着。 */
export function createJury(dir, { sheet = false, ai, runner = runAI, pick = program } = {}) {
  const file = path.join(dir, 'ui', 'jury.json'), fresh = () => ({ settings: {}, seen: [], rounds: [], ...read(file) });
  let controller, again, book, bookAt;
  // 摆放、布线、原理图三个页面可能是三个服务，都认这一份文件。轮询常来，没变就不重读。
  function load() {
    const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (!book || at !== bookAt) { book = fresh(); bookAt = at; }
    return book;
  }
  function edit(fn) {
    ensureDir(path.dirname(file));
    return lockedSync(file, () => {
      const b = fresh(), out = fn(b);
      save(file, b);
      book = null;
      return out;
    });
  }
  const running = b => b.run && alive(b.run.pid) ? b.run : null;
  // 权限跟着用户给画板 AI 的走，没连过就要先选。
  const access = b => ai?.status().connected && ai.status().access || b.settings.access;

  function choice(b) {
    const set = { ...defaults, ...b.settings }, mine = ai?.using() || { provider: 'codex' }, right = access(b);
    if (!right) throw Error('先点「连接 AI」，选好权限');
    if (set.provider) return { provider: set.provider, executable: set.executable || set.provider === mine.provider && mine.executable || '', model: set.model, effort: set.effort, access: right };
    return { ...mine, effort: set.effort || mine.effort, access: right };
  }
  /** 看一遍。auto 时同一个版本只看一次，不用看返回 null；开始了返回看完的承诺。 */
  function look({ auto = false, sheet: of = sheet } = {}) {
    const at = named(dir, versionOf(dir, of)), option = choice(load()), id = randomUUID();
    const mine = edit(b => {
      if (running(b)) { if (auto) return false; throw Error('陪审团正在看，等它看完，或者先点「停止」'); }
      if (auto && b.seen.includes(at.key)) return false;
      discard(b.run?.copy); // 上次看到一半看板被关掉，留下的拷贝
      b.seen = [...b.seen.filter(k => k !== at.key), at.key].slice(-100);
      b.run = { id, pid: process.pid, ...at, at: Date.now(), detail: '正在准备一份拷贝' };
      return true;
    });
    return mine ? examine(id, at, option, of) : null;
  }
  async function examine(id, at, option, of) {
    const { signal } = controller = new AbortController(), start = Date.now(), round = { id, ...at, at: start };
    const watch = setInterval(() => { try { const { run } = load(); if (run?.id === id && run.stop) controller?.abort(); } catch { /* 文件正被换掉，下次再看 */ } }, 400);
    let copy, wrote = 0;
    try {
      // 画板的 AI 可能正在存盘。拷的过程中变了就重拷，免得半新半旧。
      for (let i = 0; i < 4; i++) {
        discard(copy?.root);
        copy = copyBoard(dir, of);
        const now = versionOf(dir, of);
        if (now.key === at.key && versionOf(copy.dir, of).key === at.key) break;
        Object.assign(round, Object.assign(at, named(dir, now)));
      }
      edit(b => { if (b.run?.id === id) Object.assign(b.run, at, { at: start, copy: copy.root, detail: '正在看图和你的要求' }); });
      const table = names(copy.dir, of); // 先读好：拷贝交出去以后，它想怎么改都行
      const checks = of ? checkAll(bytesOf(copy.dir, stateOf(copy.dir).当前)) : inspect(copy.dir, at.step);
      fs.writeFileSync(path.join(copy.dir, '检查结果.txt'), of ? [...checks.errors.map(e => '错误：' + e.text), ...checks.advice.map(e => '提醒：' + e.text)].join('\n') || '没有错误和提醒'
        : checks.items.map(i => (i.advice ? '建议 ' : i.ok ? '通过 ' : '没过 ') + i.label + (i.detail ? '：' + i.detail : '')).join('\n'));
      await new Promise(setImmediate); // 先回页面一声，再去找程序
      signal.throwIfAborted();
      edit(b => { if (b.run?.id === id) b.run.provider = option.provider; });
      const result = await runner({ ...pick(option), env: { WISHBOARD_JURY: copy.dir } }, copy.dir, brief(copy.dir, at, load().rounds), detail => {
        if (Date.now() - wrote < 800) return;
        wrote = Date.now();
        edit(b => { if (b.run?.id === id) b.run.detail = detail; });
      }, signal);
      signal.throwIfAborted();
      const items = opinions(result.answer, table);
      Object.assign(round, { provider: option.provider, tokens: result.tokens, state: items ? 'done' : 'unclear', items: items || [] });
    } catch (e) {
      Object.assign(round, { items: [], ...(signal.aborted ? { state: 'stopped' } : { state: 'failed', error: /^(AI |找不到 AI)/.test(e.message) ? e.message : '没看成，可以再点一次试试。' }) });
    }
    clearInterval(watch);
    controller = null;
    discard(copy?.root);
    round.elapsed = Date.now() - start;
    try {
      edit(b => {
        if (b.run?.id === id) delete b.run;
        // 停止、失败和没有意见的只留最近一次，有意见的才值得一直留着。
        b.rounds = [...b.rounds.filter(r => r.items.length), round].slice(-KEEP);
      });
    } catch { /* 板目录没了，结果不用存 */ }
    const next = again;
    again = null;
    if (next) settled(next);
    return round;
  }
  /** 画板的 AI 停下来等用户时由 live.js 调用。出什么问题都不能影响画板。 */
  function settled(info) {
    try {
      const b = load(), { step } = versionOf(dir, info.sheet);
      if (!(b.settings.auto ?? defaults.auto) || info.mode !== 'end' && step !== 2 || !finished(dir, info.sheet)) return null;
      if (running(b)) { again = info; return null; } // 还在看上一版，看完接着看这一版
      return look({ auto: true, sheet: info.sheet });
    } catch { return null; }
  }

  // 消息送到没有。还没送到就被用户撤回的返回 null，意见回到没决定的样子。
  const arrived = new Set();
  let lists;
  function delivered({ id, folder }) {
    const key = folder + ':' + id;
    if (arrived.has(key)) return true;
    const status = (lists[folder] ??= queue(path.join(dir, folder)).list()).find(r => r.id === id)?.status;
    if (status === 'withdraw') return null;
    if (status !== 'request') arrived.add(key);
    return status !== 'request';
  }
  function shown({ msg, ...i }) {
    const told = i.state === 'taken' && msg ? delivered(msg) : false;
    return told === null ? { ...i, state: '', said: undefined } : { ...i, told };
  }
  function state() {
    const b = load(), run = running(b), now = {}, connected = !!ai?.status().connected, { access: right, ...settings } = b.settings;
    lists = {};
    const keyFor = step => { try { return now[+!step] ??= versionOf(dir, !step).key; } catch { return null; } };
    return { settings: { ...defaults, ...settings }, ready: !!access(b), connected,
      run: run && { label: run.label, at: run.at, detail: run.detail, provider: run.provider, stopping: !!run.stop },
      lost: !!b.run && !run,
      // 板子页上能看到全部，原理图页只看对原理图说的。
      rounds: b.rounds.filter(r => !sheet || !r.step).map(({ key, items, ...r }) => ({ ...r, old: key !== keyFor(r.step), items: items.map(shown) })).reverse() };
  }

  function chosen(b, { id, items }) {
    const round = b.rounds.find(r => r.id === id);
    if (!round || !Array.isArray(items)) throw Error('这次的意见已经不在了，请刷新');
    lists = {};
    return { round, picks: round.items.filter(i => items.includes(i.no) && shown(i).state !== 'taken') };
  }
  // 意见说的那一版现在怎样了：还在等采用，还是已经换掉。
  function current(round) {
    const at = versionOf(dir, !round.step);
    return at.key === round.key ? { wait: at.wait } : { old: round.label };
  }
  /** 先记成已采纳再发消息，连点两次也只发一条；没发成就退回来。folder 是消息所在的目录。 */
  async function adopt(body, messages, folder) {
    const edits = body.edits ?? {};
    if (typeof edits !== 'object' || Object.values(edits).some(s => typeof s !== 'string' || [...s].length > 500)) throw Error('每条要求不超过 500 字');
    const { round, picks } = edit(b => {
      const found = chosen(b, body);
      if (!found.picks.length) throw Error('这些意见已经采纳过了');
      for (const i of found.picks) {
        const said = edits[i.no]?.replace(/\s+/g, ' ').trim();
        delete i.said; delete i.msg;
        Object.assign(i, { state: 'taken', ...(said && said !== i.how && { said }) });
      }
      return found;
    });
    const mark = fn => edit(b => { for (const i of b.rounds.find(r => r.id === round.id)?.items || []) if (picks.some(p => p.no === i.no)) fn(i); });
    try {
      const step = !sheet && hasBoard(dir) ? progress(dir).当前 : 0, items = round.step ? picks : picks.map(i => ({ ...i, sheet: true }));
      const row = await messages.notify(request(items, { sheet, ...current(round) }),
        { stage: step, jury: { round: round.id, items: picks.map(i => i.no) }, refs: [...new Set(picks.flatMap(i => i.refs))], nets: [...new Set(picks.flatMap(i => i.nets))] });
      mark(i => { i.msg = { id: row.id, folder }; });
      return { row, step, said: '采纳陪审团的意见：' + picks.map(i => i.title + (i.said ? '（改成：' + i.said + '）' : '')).join('；') };
    } catch (e) { mark(i => { i.state = ''; delete i.said; }); throw e; }
  }
  const drop = body => edit(b => { for (const i of chosen(b, body).picks) { i.state = body.undo ? '' : 'dropped'; delete i.msg; delete i.said; } });
  function configure(body) {
    const next = Object.fromEntries(['provider', 'executable', 'model', 'effort', 'access'].map(k => [k, body[k] ?? '']));
    if (typeof body.auto !== 'boolean') throw Error('请选择陪审团什么时候看');
    if (!next.provider) next.executable = next.model = '';
    if (next.provider) pick(next); // 找不到程序、模型名不对，当场说
    else if (!['', 'low', 'medium', 'high', 'xhigh'].includes(next.effort) || !['full', 'limited'].includes(next.access)) throw Error('请检查陪审团的思考强度和权限');
    edit(b => { b.settings = { auto: body.auto, ...next }; });
  }
  return { state, look, adopt, drop, configure, settled, busy: () => !!controller,
    stop() { edit(b => { if (running(b)) b.run.stop = true; }); if (controller && load().run?.pid === process.pid) controller.abort(); },
    close() { again = null; controller?.abort(); } };
}
