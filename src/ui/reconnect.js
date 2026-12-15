import { routeDesign } from '../route/router.js';
import { trackFingerprint } from '../route/provenance.js';

process.once('message', ({ design, geometry, only }) => {
  try {
    const before = new Set(design.pcb.tracks.map(trackFingerprint));
    const result = routeDesign(design, geometry, { only, fanout: true });
    const worse = result.report.localReroute?.compare?.worseItems || [];
    const added = result.design.pcb.tracks.flatMap((t, i) => before.has(trackFingerprint(t)) ? [] : ['t' + (i + 1)]);
    const note = '新增 ' + added.length + ' 根线' + (worse.length ? '；变差：' + worse.map(w => w.label).join('、') + '，可撤销' : '');
    process.send({ design: result.design, added, note });
  } catch (e) { process.send({ error: e.message }); }
});
