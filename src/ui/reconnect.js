import { routeDesign } from '../route/router.js';
import { trackFingerprint } from '../route/provenance.js';

process.once('message', ({ design, geometry, only, widths, landings, groups }) => {
  try {
    const before = new Set(design.pcb.tracks.map(trackFingerprint));
    // 哪怕是工具布的线也只接断口，不拆整网或挤动相邻网络。
    const result = routeDesign(design, geometry, {
      only, nets: only, keepToolTracks: true, fanout: groups.length > 0, hotspots: false,
      repair: { widths: new Map(widths), landings: new Map(landings), groups }
    });
    const worse = result.report.localReroute?.compare?.worseItems || [];
    const added = result.design.pcb.tracks.flatMap((t, i) => before.has(trackFingerprint(t)) ? [] : ['t' + (i + 1)]);
    const note = '新增 ' + added.length + ' 根线' + (worse.length ? '；变差：' + worse.map(w => w.label).join('、') + '，可撤销' : '');
    process.send({ design: result.design, added, note });
  } catch (e) { process.send({ error: e.message }); }
});
