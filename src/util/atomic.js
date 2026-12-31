import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!fs.lstatSync(dir).isDirectory()) throw Error('不能使用目录链接');
}

export function plain(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1)) throw Error('仅接受独立普通文件');
  return !!st;
}

export function read(file, fallback = null) {
  return plain(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : fallback;
}

export function save(file, data) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
  // Windows 上别的程序（看板、杀毒软件）正读着这个文件时换不进去，等它读完，最多约两秒。
  for (let left = 120; ; left--) {
    try { return fs.renameSync(tmp, file); } catch (e) {
      if (!left || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 16);
    }
  }
}

// 沿用考场的排他创建、检查 PID 回收中断残锁。等待消息时不持锁。
export async function locked(file, fn) {
  const lock = file + '.lock';
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) throw Error('无效锁文件');
      let owner;
      try { owner = read(lock); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (owner ? !alive(owner.pid) : Date.now() - st.mtimeMs > 1000) {
        if (fs.lstatSync(lock, { throwIfNoEntry: false })?.ino === st.ino) fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw Error('记录正忙，请稍后重试');
      await sleep(16);
    }
  }
  try { return await fn(); } finally { fs.unlinkSync(lock); }
}

// 同步版：给只做几次小文件读写的同步代码用（摆放快照、记录），规则与 locked 相同。
export function lockedSync(file, fn) {
  const lock = file + '.lock';
  const deadline = Date.now() + 10000;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const st = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) throw Error('无效锁文件');
      let owner;
      try { owner = read(lock); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (owner ? !alive(owner.pid) : Date.now() - st.mtimeMs > 1000) {
        if (fs.lstatSync(lock, { throwIfNoEntry: false })?.ino === st.ino) fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw Error('记录正忙，请稍后重试');
      Atomics.wait(nap, 0, 0, 16);
    }
  }
  try { return fn(); } finally { fs.unlinkSync(lock); }
}
