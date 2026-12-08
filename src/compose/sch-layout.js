// 原理图框的排版：按功能流向的顺序，从左到右排成行，放不下就换行，行从上往下排。确定性算法，同样的输入得到同样的坐标。
// 页面范围与基线 runs/2026-12-06_opus-5.5_555 一致：x 30～1105，最上一行的顶边 y = 760（官方 A4 图框，Y 轴向上）。
// 用例 01 的六个块按这个算法排出来，与基线的六个框位置相同（只是 C1 换了框）。

export const SHEET = { left: 30, right: 1105, top: 760, gap: 10 };

/**
 * @param {Array<{key, w, h}>} frames 按顺序的框尺寸
 * @returns {Map<key, [x1, y1, x2, y2]>}
 */
export function layoutFrames(frames, sheet = SHEET) {
  const rows = [];
  let row = [];
  let x = sheet.left;
  for (const f of frames) {
    if (row.length && x + f.w > sheet.right + 1e-9) {
      rows.push(row);
      row = [];
      x = sheet.left;
    }
    row.push({ ...f, x });
    x += f.w + sheet.gap;
  }
  if (row.length) rows.push(row);
  const out = new Map();
  let top = sheet.top;
  for (const r of rows) {
    const h = Math.max(...r.map((f) => f.h));
    for (const f of r) out.set(f.key, [f.x, top - f.h, f.x + f.w, top]);
    top -= h + sheet.gap;
  }
  return out;
}

/** 平移原理图模板（place、wires、flags），网络名按 mapNet 换成全局名，位号按 mapRef 换成全局位号。 */
export function translateSch(sch, dx, dy, { mapNet, mapRef }) {
  const place = {};
  for (const [ref, [x, y, r]] of Object.entries(sch.place || {})) place[mapRef(ref)] = [x + dx, y + dy, r || 0];
  const wires = (sch.wires || []).map((w) => {
    const o = { net: mapNet(w.net), points: w.points.map(([x, y]) => [x + dx, y + dy]) };
    if (w.label !== undefined) o.label = w.label;
    return o;
  });
  const flags = (sch.flags || []).map((f) => ({ net: mapNet(f.net), at: [f.at[0] + dx, f.at[1] + dy], kind: f.kind }));
  return { place, wires, flags };
}
