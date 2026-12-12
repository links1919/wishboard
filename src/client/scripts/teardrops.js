// teardrops.js —— 在客户端里画泪滴铜皮（任务 04）。多边形由 src/client/teardrops.js 离线算好，这里只负责照着画。
// 运行：`eda.js run --pcb`，本文件是一个 async 函数体。
// args = { fills: [{ net, layer, points: [[x, y], …] }], replace: true, save: true }
//   replace：先删掉上一次画的泪滴（按 FILL 的网络和顶点识别不了，所以只删“带网络的 FILL”——WishBoard 构建的工程里只有泪滴是带网络的 FILL）
// 客户端 API 没有泪滴功能（4.1.126），见 src/client/teardrops.js 的说明。
const err = (e) => String((e && e.message) || e);
const A = (typeof __args === 'object' && __args) || {};
const out = { created: [], errors: [], deleted: 0 };
if (A.replace !== false) {
  try {
    const old = ((await eda.pcb_PrimitiveFill.getAll()) || []).filter((f) => { try { return !!f.getState_Net(); } catch (e) { return false; } });
    if (old.length) { await eda.pcb_PrimitiveFill.delete(old.map((f) => f.getState_PrimitiveId())); out.deleted = old.length; }
  } catch (e) { out.errors.push(`删除旧泪滴：${err(e)}`); }
}
// pcb_PrimitiveFill.create(layer, polygon, net)：路径必须闭合（终点 = 起点），否则 4.1.126 抛
// “Cannot read properties of undefined (reading 'primitiveId')”（任务 04 实测，日志见 RUN.md）
for (const f of A.fills || []) {
  const path = [f.points[0][0], f.points[0][1], 'L'];
  for (const p of f.points.slice(1)) path.push(p[0], p[1]);
  path.push(f.points[0][0], f.points[0][1]);
  try {
    const poly = eda.pcb_MathPolygon.createPolygon(path);
    const prim = await eda.pcb_PrimitiveFill.create(f.layer, poly, f.net);
    let net = null; let layer = null;
    try { net = prim.getState_Net(); layer = prim.getState_Layer(); } catch (e) { /* 可选 */ }
    out.created.push({ id: prim && prim.getState_PrimitiveId(), net, layer, at: f.at });
  } catch (e) { out.errors.push(`${f.net} (${f.at}) 第 ${f.layer} 层：${err(e)}`); }
}
if (A.save !== false) { try { out.saved = await eda.pcb_Document.save(); } catch (e) { out.errors.push(`保存：${err(e)}`); } }
return out;
