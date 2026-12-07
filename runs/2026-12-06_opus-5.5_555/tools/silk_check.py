#!/usr/bin/env python3
"""silk_check.py - check (and plan) the top-silkscreen designators of the PCB.

The client places the designator texts during the schematic->PCB import and they
follow their footprint when build.js moves it; with rotation null they also take
the footprint's rotation (upside-down for 180 deg parts). This script:
  * reads the designator ATTR records (id, x, y, rotation) from project/pcb/PCB1.epcb2,
  * applies design/layout.py PCB_SILK overrides: ref -> (x, y[, rotation]),
  * checks every text box against pads (+5 mil), vias, the board edge (10 mil)
    and the other designators, and reports how far each text sits from its part,
  * writes tools/silk_fix.gen.js (client script) when there is nothing left to fix.

Text metrics (fontSize 45, stroke 6), measured on review/build-v5/pcb.png:
~25 mil advance per character, ~33 mil high including the stroke; LEFT_BOTTOM anchor.

  python tools/silk_check.py [--force]     # plan: check PCB_SILK, write silk_fix.gen.js
  python tools/silk_check.py --from-file   # verify: check the texts as saved in PCB1.epcb2
"""
import json, math, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(RUN, 'design'))
import layout as L  # noqa: E402

PCB = os.path.join(RUN, 'project', 'pcb', 'PCB1.epcb2')
GEO = os.path.join(RUN, 'design', 'geometry-v2.json')
OUT_JS = os.path.join(HERE, 'silk_fix.gen.js')
CW, CH = 25.0, 33.0


def rot(x, y, deg):
    a = math.radians(deg or 0)
    return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)


def text_box(x, y, s, r):
    # glyphs measured ~5 mil above / ~6 mil left of the anchor in places: pad the box
    w, h = CW * len(s), CH
    pts = [rot(dx, dy, r) for dx, dy in ((-4, -2), (w + 3, -2), (w + 3, h + 6), (-4, h + 6))]
    return (x + min(p[0] for p in pts), y + min(p[1] for p in pts), x + max(p[0] for p in pts), y + max(p[1] for p in pts))


def overlap(a, b, gap=0.0):
    return a[0] - gap < b[2] and b[0] - gap < a[2] and a[1] - gap < b[3] and b[1] - gap < a[3]


def main(force=False, from_file=False):
    recs = []
    for ln in open(PCB, encoding='utf-8'):
        if '||' not in ln:
            continue
        h, b = ln.rstrip('\n').split('||', 1)
        b = b.rstrip().rstrip('|')
        try:
            recs.append((json.loads(h), json.loads(b) if b else {}))
        except json.JSONDecodeError:
            continue
    comps = {h['id']: b for h, b in recs if h.get('type') == 'COMPONENT'}
    des = {}
    for h, b in recs:
        if h.get('type') == 'ATTR' and b.get('key') == 'Designator' and b.get('parentId') in comps and b.get('valueVisible'):
            c = comps[b['parentId']]
            des[b['value']] = {'id': h['id'], 'x': b['x'], 'y': b['y'],
                               'rot': b['angle'] if b.get('angle') is not None else (c.get('angle') or 0),
                               'cx': c['x'], 'cy': c['y'], 'cang': c.get('angle') or 0}
    place = L.PCB_PLACE
    geo = json.load(open(GEO, encoding='utf-8'))
    pads, bodies = [], {}
    for fp in geo['footprints']:
        ref = fp['ref']
        if ref not in place:
            continue
        X, Y, R = place[ref]
        b = fp['bbox']
        cs = [rot(b['x1'], b['y1'], R), rot(b['x2'], b['y2'], R), rot(b['x1'], b['y2'], R), rot(b['x2'], b['y1'], R)]
        bodies[ref] = (X + min(c[0] for c in cs), Y + min(c[1] for c in cs), X + max(c[0] for c in cs), Y + max(c[1] for c in cs))
        for p in fp['pads']:
            ox, oy = rot(p['at'][0], p['at'][1], R)
            w, h = (p['width'], p['height']) if R % 180 == 0 else (p['height'], p['width'])
            pads.append((f'{ref}.{p["num"]}', (X + ox - w / 2, Y + oy - h / 2, X + ox + w / 2, Y + oy + h / 2)))
    vias = [((v[1][0] - 12, v[1][1] - 12, v[1][0] + 12, v[1][1] + 12)) for v in L.PCB_VIAS]
    BW, BH = L.BOARD['width'], L.BOARD['height']

    plan, boxes, differ = {}, {}, []
    for ref, d in des.items():
        o = L.PCB_SILK.get(ref) if hasattr(L, 'PCB_SILK') else None
        if o:
            want = (o[0], o[1], o[2] if len(o) > 2 else 0)
            if (round(d['x'], 3), round(d['y'], 3), int(round(d['rot'])) % 360) != want:
                differ.append(f'{ref}: file {(d["x"], d["y"], d["rot"])} != PCB_SILK {want}')
        if o and not from_file:
            x, y, r = o[0], o[1], o[2] if len(o) > 2 else 0
        else:
            x, y, r = d['x'], d['y'], d['rot']
        boxes[ref] = text_box(x, y, ref, r)
        if o:
            plan[ref] = {'id': d['id'], 'x': o[0], 'y': o[1], 'rotation': o[2] if len(o) > 2 else 0}
    hits = []
    refs = sorted(boxes)
    for i, ref in enumerate(refs):
        bx = boxes[ref]
        if bx[0] < 10 or bx[1] < 10 or bx[2] > BW - 10 or bx[3] > BH - 10:
            hits.append(f'{ref}: off the board edge {tuple(round(v) for v in bx)}')
        for name, pr in pads:
            if overlap(bx, pr, 5):
                hits.append(f'{ref}: on pad {name}')
        for vr in vias:
            if overlap(bx, vr, 2):
                hits.append(f'{ref}: on a via at {((vr[0] + vr[2]) / 2, (vr[1] + vr[3]) / 2)}')
        for other in refs[i + 1:]:
            if overlap(bx, boxes[other], 4):
                hits.append(f'{ref}: overlaps designator {other}')
        for other, ob in bodies.items():
            if other != ref and overlap(bx, ob, 0):
                hits.append(f'{ref}: inside the outline box of {other}')
        body = bodies.get(ref)
        if body:
            cx, cy = (bx[0] + bx[2]) / 2, (bx[1] + bx[3]) / 2
            dx = max(0, body[0] - cx, cx - body[2]); dy = max(0, body[1] - cy, cy - body[3])
            dist = math.hypot(dx, dy)
            if dist > 90:
                hits.append(f'{ref}: {dist:.0f} mil from its footprint')
    if from_file:
        upside = [r for r in refs if int(round(des[r]['rot'])) % 360 in (90, 180, 270)]
        print(f'checked the positions IN THE FILE: {len(des)} designators; '
              f'{len(differ)} differ from PCB_SILK; rotated/upside-down: {upside}')
        for m in differ:
            print('  ', m)
    else:
        upside = [r for r in refs if not (L.PCB_SILK.get(r) if hasattr(L, 'PCB_SILK') else None) and int(round(des[r]['rot'])) % 360 in (90, 180, 270)]
        print(f'designators {len(des)}, overridden {len(plan)}; rotated/upside-down (not overridden): {upside}')
    print(f'silk findings: {len(hits)}')
    for h in hits:
        print('  ', h)
    if from_file:
        return 1 if (hits or upside or differ) else 0
    if (hits or upside) and not force:
        return 1
    tmpl = '''
const out = { moved: [] };
const docs = await pcbsOf();
const tab = await eda.dmt_EditorControl.openDocument(docs[0].uuid);
try { out.ready = await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000); } catch (e) { out.readyErr = String(e && e.message || e); }
for (const [ref, p] of Object.entries(PLAN)) {
  const rec = { ref };
  try {
    const m = await eda.pcb_PrimitiveAttribute.modify(p.id, { x: p.x, y: p.y, rotation: p.rotation });
    rec.ok = !!m;
    if (m) rec.got = [m.getState_X(), m.getState_Y(), m.getState_Rotation()];
  } catch (e) { rec.err = String(e && e.message || e); }
  out.moved.push(rec);
}
try { out.saved = await eda.pcb_Document.save(); } catch (e) { out.saveErr = String(e && e.message || e); }
out.summary = `${out.moved.filter((r) => r.ok).length}/${out.moved.length}`;
return out;
'''
    open(OUT_JS, 'w', encoding='utf-8').write(
        '// GENERATED by tools/silk_check.py from design/layout.py PCB_SILK; do not edit.\n'
        f'const PLAN = {json.dumps(plan)};\n' + tmpl)
    print('wrote', os.path.relpath(OUT_JS, RUN))
    return 0


if __name__ == '__main__':
    sys.exit(main(force='--force' in sys.argv, from_file='--from-file' in sys.argv))
