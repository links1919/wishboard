// 自查：WishBoard 要用的东西这台电脑上有没有，差什么、怎么办。
// 命令 wish doctor 和看板的连接窗口用同一份结果。只看不改，不启动客户端，不记录账号。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AI, findAI, loggedIn } from './ui/ai-process.js';
import { home } from './ui/library.js';
import { connect, DOWNLOAD_URL, MIN_CLIENT_VERSION, ONLINE_TEXT, SILENT_TEXT } from './client/index.js';
import { findClient } from './client/find.js';
import { stockOf } from './client/parts.js';

// 版本太旧时 bin/wish.js 已经拦下，走到这里都够用。
const node = () => ({ id: 'node', need: true, ok: true, text: `Node.js ${process.versions.node}` });
function data() {
  try {
    const dir = home(), probe = path.join(dir, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, ''); fs.unlinkSync(probe);
    return { id: 'data', need: true, ok: true, text: `板子存在 ${dir}` };
  } catch (e) {
    return { id: 'data', need: true, ok: false, text: '放板子的文件夹写不了', fix: `${e.message}。可以用环境变量 WISHBOARD_HOME 换一个文件夹` };
  }
}
async function ai(provider) {
  const { name, url, login } = AI[provider], file = findAI(provider), base = { id: provider, name };
  if (!file) return { ...base, ok: false, text: `没找到 ${name}`, fix: '去安装，装好登录', url };
  const yes = await loggedIn({ file, provider });
  if (yes === false) return { ...base, ok: false, text: login, fix: '登录后重新检查' };
  return { ...base, ok: true, sure: !!yes, text: yes ? `${name} 已登录` : `找到 ${name}，看不出登录了没有，连上就知道` };
}
function client() {
  const base = { id: 'client' }, name = '嘉立创EDA 专业版';
  if (!findClient()) return { ...base, ok: false, text: `没找到${name}`, fix: '去下载安装，按提示激活，运行模式选半离线', url: DOWNLOAD_URL, lost: 'AI 取不到器件，也做不了嘉立创正式检查' };
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'wishboard-doctor-'));
  try {
    const c = connect({ logDir: logs });
    // 版本够用、只是连不上的，说怎么连，不叫人重新下载。
    if ([ONLINE_TEXT, SILENT_TEXT].includes(c.reason)) return { ...base, ok: false, text: `${name}装了，${c.reason === ONLINE_TEXT ? '全在线模式，连不上' : '但没有回应'}`, fix: c.reason.split('。')[1], lost: 'AI 取不到器件，也做不了嘉立创正式检查' };
    if (!c.ok) return { ...base, ok: false, text: `${name}装了，但用不了`, fix: `${c.reason}。要 ${MIN_CLIENT_VERSION} 或更新的版本`, url: DOWNLOAD_URL, lost: 'AI 取不到器件，也做不了嘉立创正式检查' };
    if (c.mode === 'offline') return { ...base, ok: false, text: `${name} ${c.version}，全离线模式`, fix: '点它右上角的齿轮，把运行模式改成半离线', lost: 'AI 取不到新器件' };
    return { ...base, ok: true, text: `${name} ${c.version.split('.').slice(0, 3).join('.')}${c.mode === 'half' ? '，半离线模式' : ''}` };
  } finally { fs.rmSync(logs, { recursive: true, force: true }); }
}
async function net() {
  const got = (await stockOf(['C2286']))?.C2286;
  return got ? { id: 'net', ok: true, text: '能联网查立创库存' } : { id: 'net', ok: false, text: '查不到立创库存', fix: '检查网络。不影响画板，只是选件时看不到有没有货' };
}

/** only：只查 AI 或只查客户端，给连接窗口用。
 * @returns {Promise<{ok: boolean, items: object[]}>} ok 只看能不能打开看板 */
export async function doctor(only) {
  const ais = () => Promise.all([ai('codex'), ai('claude')]);
  if (only) return { ok: true, items: only === 'ai' ? await ais() : [client()] };
  // 查客户端会占住整个进程十几秒，同时跑的话别的检查会被误判成超时，所以放在最后。
  const [found, online] = await Promise.all([ais(), net()]), c = client();
  const items = [node(), data(), ...found, c, online];
  return { ok: items.every((i) => i.ok || !i.need), items };
}
