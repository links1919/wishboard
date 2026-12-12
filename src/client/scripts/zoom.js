// 客户端脚本（eda.js run --pcb 执行）：PCB 局部放大截图（泪滴、连接器朝向、安装孔等给人看的证据）。
// 参数 __args：{ regions: [{ name, x1, y1, x2, y2 }] }，坐标 mil（Y 向上，和 design.json 一致）。
// 返回：{ shots: [{ name, b64, view } | { name, error }], how }。
// 客户端 4.1.126 实测（任务 04）：
//   pcb_Document.navigateToRegion 只平移、不缩放；dmt_EditorControl.zoomToRegion 每次都显示整块板；
//   dmt_EditorControl.zoomTo(x, y, 倍率, 标签页) 有效：以 (x, y) mil 为中心，倍率越大越近，
//   返回当前可见区域 {left, right, top, bottom}（单位 10 mil）。
// 做法：先用倍率 1 取一次可见区域的宽高，再按区域大小换算倍率（可见宽度和倍率成反比）。
const args = (typeof __args !== 'undefined' && __args) || (typeof __CLI__ !== 'undefined' && __CLI__.args) || {};
const out = { shots: [], how: null };
const ec = eda.dmt_EditorControl;
const pcbList = await pcbsOf();
const zoomTab = await ec.openDocument(pcbList[0].uuid);
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
await wait(1200);
const toB64 = async (img) => {
  const buf = new Uint8Array(await img.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(s);
};
if (typeof ec.zoomTo !== 'function') throw new Error('客户端没有 dmt_EditorControl.zoomTo');
out.how = 'dmt_EditorControl.zoomTo';
for (const r of args.regions || []) {
  try {
    const cx = (r.x1 + r.x2) / 2;
    const cy = (r.y1 + r.y2) / 2;
    const w = Math.max(20, Math.abs(r.x2 - r.x1));
    const h = Math.max(20, Math.abs(r.y2 - r.y1));
    const v1 = await ec.zoomTo(cx, cy, 1, zoomTab);
    if (!v1 || !(v1.right > v1.left)) throw new Error('zoomTo 没有返回可见区域：' + JSON.stringify(v1));
    const visW = (v1.right - v1.left) * 10;
    const visH = Math.abs(v1.top - v1.bottom) * 10;
    const scale = Math.min(visW / w, visH / h);
    const view = await ec.zoomTo(cx, cy, scale, zoomTab);
    await wait(900);
    const img = await ec.getCurrentRenderedAreaImage(zoomTab);
    if (!img) throw new Error('getCurrentRenderedAreaImage 没有返回图片');
    out.shots.push({ name: r.name, view, b64: await toB64(img) });
  } catch (e) {
    out.shots.push({ name: r.name, error: String((e && e.message) || e) });
  }
}
return out;
