// 最小的 zip 读取（零依赖，只用 Node 自带的 zlib）：读中央目录，支持 stored（0）和 deflate（8）两种压缩方式。
// 与 src/client/zip.js 的区别：.epro2 里的文件名是 GBK（嘉立创EDA专业版在 Windows 上打包，没有置 UTF-8 标志位），
// 所以这里按 flag bit 11 判断名字用 UTF-8 还是 GBK 解码，并同时给出原始字节；调用方按扩展名找文件，不依赖文件名内容。
// 不支持加密、分卷和 zip64。
import zlib from 'node:zlib';

const gbk = new TextDecoder('gbk');
const utf8 = new TextDecoder('utf-8');

/**
 * @param {Buffer} buf
 * @param {{directories?: boolean, maxOutputLength?: number}} [options] 默认跳过目录项；另存工程时保留。
 * @returns {Array<{name: string, rawName: Buffer, utf8: boolean, method: number, size: number, data: () => Buffer}>}
 *   按中央目录顺序。data() 在需要时才解压。
 */
export function readZipEntries(buf, { directories = false, maxOutputLength } = {}) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip 文件（找不到中央目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < count; k += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`zip 中央目录第 ${k + 1} 项格式不对`);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen);
    const name = (flags & 0x800 ? utf8 : gbk).decode(rawName);
    p += 46 + nameLen + extraLen + commentLen;
    if (!directories && name.endsWith('/')) continue;
    if (flags & 1) throw new Error(`zip 里 ${name} 是加密的，不支持`);
    if (method !== 0 && method !== 8) throw new Error(`zip 里 ${name} 用了不支持的压缩方式 ${method}（只支持 stored 和 deflate）`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`zip 里 ${name} 的本地头格式不对`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.push({
      name, utf8: !!(flags & 0x800), rawName: Buffer.from(rawName), method, size: usize,
      data: () => {
        const raw = buf.subarray(start, start + csize);
        return method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength });
      }
    });
  }
  return out;
}

/** 文件名 → 内容的映射（重名时后者覆盖前者）。 */
export function readZipMap(buf) {
  const m = new Map();
  for (const e of readZipEntries(buf)) m.set(e.name, e.data());
  return m;
}
