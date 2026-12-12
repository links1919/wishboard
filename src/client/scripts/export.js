// export.js —— 导出生产文件（任务 04，由基线 tools/export.js 改写）：Gerber（含钻孔）、BOM、坐标文件。
// 运行：`eda.js run --pcb`，本文件是一个 async 函数体。args = { base: '文件名前缀', csv: true }。
// 文件以 base64 返回，由 src/client/export.js 写到工作目录的 outputs/（不用客户端写盘，避免写到客户端工程目录以外）。
// 导出用编辑器“一键导出”的默认设置；不保存工程，不改 PCB。
const A = (typeof __args === 'object' && __args) || {};
const base = String(A.base || 'board').replace(/[\\/:*?"<>|]+/g, '_');
const err = (e) => String((e && e.message) || e);
const toB64 = async (file) => {
  if (!file) return null;
  let bytes;
  if (file.arrayBuffer) bytes = new Uint8Array(await file.arrayBuffer());
  else {
    const url = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    return { name: file.name, b64: url.split(',')[1] || '' };
  }
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { name: file.name, size: bytes.length, b64: btoa(s) };
};
const out = {};
const tryGet = async (key, fn) => {
  try { out[key] = await toB64(await fn()); } catch (e) { out[key] = { error: err(e) }; }
};
await tryGet('gerber', () => eda.pcb_ManufactureData.getGerberFile(`Gerber_${base}`));
await tryGet('bom', () => eda.pcb_ManufactureData.getBomFile(`BOM_${base}`, 'xlsx'));
await tryGet('pnp', () => eda.pcb_ManufactureData.getPickAndPlaceFile(`PickAndPlace_${base}`, 'xlsx', 'mm'));
if (A.csv !== false) {
  await tryGet('bomCsv', () => eda.pcb_ManufactureData.getBomFile(`BOM_${base}`, 'csv'));
  await tryGet('pnpCsv', () => eda.pcb_ManufactureData.getPickAndPlaceFile(`PickAndPlace_${base}`, 'csv', 'mm'));
}
return out;
