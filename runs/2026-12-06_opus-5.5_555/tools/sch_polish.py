#!/usr/bin/env python3
"""sch_polish.py (v2) - plan the post-build schematic text polish, check it, emit the client script.

Why (evidence in logs 040-045 and review/build-v2/probe-label-state*.json):
  * the builder writes every wire with a NET name and the client draws every one
    of them: 72 names on one A4 sheet, most of them repeating a power flag;
  * hiding a wire name does not survive a reload in lceda-pro 4.1.126: the
    canvas API writes valueVisible:false to disk, a fresh session shows it
    again (positions DO survive a reload);
  * so the fix is structural, not cosmetic: a wire that does not need a name
    gets none.

Rule (no placement/routing decision is made here; all positions are authored in
design/layout.py: SCH_WIRES label flags, SCH_LABEL_AT, SCH_ATTR):
  * connectivity groups = authored wires joined at shared points, plus flags;
  * every group becomes ONE client wire group (the client does not connect
    separate groups that merely touch, unless they carry the same name);
  * group that touches a power flag -> no wire name at all (the flag names the
    net, exactly as a hand-drawn schematic);
  * group without a flag -> exactly one name (the carrier: the authored
    label:true wire, else the wire that has an SCH_LABEL_AT entry, else the
    first wire), moved to its SCH_LABEL_AT anchor (horizontal text);
  * SCH_ATTR moves / rotates / hides component text rows.
The client half (tools/sch_polish.tmpl.js): SOURCE remove of the wires that
lose their name, SOURCE add (no net) of the flag-side root wire, CANVAS create
(no net, BFS order) of the other wires so each merges into its group, then the
kept names are moved through the canvas attribute API and the page is saved.

Before emitting anything a text-box check runs against part bodies, pin strips,
wires, flags, frames and every other visible text, with the text metrics
measured on the client's own PNG export (build-v2). Exit code 1 if it finds
collisions (use --force to emit anyway).

  python tools/sch_polish.py [--force]
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(RUN, 'design'))
import layout as L  # noqa: E402  (module import only resolves geometry; build() is not run)

SHEET = os.path.join(RUN, 'project', 'sch', 'Schematic1', 'P1.esch2')
GEO = os.path.join(RUN, 'design', 'geometry-v2.json')
OUT_JS = os.path.join(HERE, 'sch_polish.gen.js')
OUT_PLAN = os.path.join(RUN, 'review', 'sch-polish-plan.json')

# Text metrics in sheet units (10 mil), measured on review/build-v2/P1.png:
# default attribute / wire-name font ~5.6 per character, ~7 high; fontSize
# 6.75 rows ~3.8 per character; block subtitles (9) ~0.41*size; block titles
# (14, capitals) ~0.66*size.
def metrics(size):
    if not size:
        return 5.6, 7.0
    if size < 8:
        return 3.8, 5.0
    if size < 12:
        return 0.45 * size, 0.75 * size
    return 0.66 * size, 0.75 * size

# What the client prints for each part's Name row (the row value is null in the
# file: it is inherited from the library device), read off the build-v2 PNG.
DISPLAY_NAME = {
    'J1': 'TYPE-C 6PIN', 'R1': '5.1kΩ', 'R2': '5.1kΩ', 'C1': '10uF', 'U1': 'TP4056-42-ESOP8',
    'R3': '3.9kΩ', 'R4': '1kΩ', 'R5': '1kΩ', 'D1': 'KT-0603R', 'D2': '19-217/GHC-YR1S2/3T',
    'C2': '10uF', 'J2': 'S2B-PH-SM4-TB(LF)(SN)', 'U2': 'DW01A', 'Q1': 'FS8205A', 'R6': '100Ω',
    'C3': 'CC0603KRX7R9BB104', 'R7': '1kΩ', 'SW1': 'SK12D07VG4', 'C4': '10uF',
    'U3': 'LMC555CMX/NOPB', 'C5': 'CC0603KRX7R9BB104', 'R8': '47kΩ', 'R9': '330kΩ', 'C6': '10uF',
    'C7': '0603B103K500NT', 'R10': '47kΩ', 'C8': '22uF', 'R11': '47kΩ',
    'Q2': 'S8050 J3Y(RANGE:200-350)', 'R12': '150Ω', 'D3': 'NCD0805R1',
}


def records(path):
    for ln in open(path, encoding='utf-8'):
        ln = ln.rstrip('\n')
        if '||' not in ln:
            continue
        head, body = ln.split('||', 1)
        body = body.rstrip('|')
        try:
            yield json.loads(head), (json.loads(body) if body else {})
        except json.JSONDecodeError:
            continue


def seg_key(a, b):
    a = (round(a[0], 2), round(a[1], 2)); b = (round(b[0], 2), round(b[1], 2))
    return (a, b) if a <= b else (b, a)


def rot(x, y, deg):
    d = int(deg or 0) % 360
    return {0: (x, y), 90: (-y, x), 180: (-x, -y), 270: (y, -x)}[d]


def text_box(x, y, s, rotation=0, size=None):
    """LEFT_BOTTOM anchored text box; rotation 90 runs upward, glyphs to the left."""
    cw, ch = metrics(size)
    w = cw * len(s)
    r = int(rotation or 0) % 360
    if r == 90:
        return (x - ch, y, x, y + w)
    if r == 270:
        return (x, y - w, x + ch, y)
    return (x, y, x + w, y + ch)


def overlap(a, b, tol=0.5):
    return a[0] + tol < b[2] and b[0] + tol < a[2] and a[1] + tol < b[3] and b[1] + tol < a[3]


def seg_hits_box(s, b, tol=0.5):
    (x1, y1), (x2, y2) = s
    bx1, by1, bx2, by2 = b[0] + tol, b[1] + tol, b[2] - tol, b[3] - tol
    if y1 == y2:
        return by1 < y1 < by2 and min(x1, x2) < bx2 and max(x1, x2) > bx1
    if x1 == x2:
        return bx1 < x1 < bx2 and min(y1, y2) < by2 and max(y1, y2) > by1
    return False


class UF:
    def __init__(self):
        self.p = {}

    def find(self, a):
        self.p.setdefault(a, a)
        while self.p[a] != a:
            self.p[a] = self.p[self.p[a]]
            a = self.p[a]
        return a

    def union(self, a, b):
        self.p[self.find(a)] = self.find(b)


def main(force=False):
    recs = list(records(SHEET))
    wire_ids = {h['id'] for h, b in recs if h.get('type') == 'WIRE'}
    segs = {}
    for h, b in recs:
        if h.get('type') == 'LINE' and b.get('lineGroup') in wire_ids:
            segs.setdefault(b['lineGroup'], set()).add(seg_key((b['startX'], b['startY']), (b['endX'], b['endY'])))
    net_attr = {}
    for h, b in recs:
        if h.get('type') == 'ATTR' and b.get('parentId') in wire_ids and b.get('key') == 'NET':
            net_attr[b['parentId']] = {'id': h['id'], 'value': b.get('value'), 'x': b.get('x'), 'y': b.get('y')}
    by_key = {frozenset(v): k for k, v in segs.items()}

    # ---------------------------------------------------------- authored wires -> client wires
    wires, missing = [], []
    for i, (net, pts, show) in enumerate(L.SCH_WIRES):
        p = [tuple(q) for q in L.resolve(pts, L.sch_pin)]
        key = frozenset(seg_key(a, b) for a, b in zip(p, p[1:]) if a != b)
        wid = by_key.get(key)
        start = pts[0] if isinstance(pts[0], str) else tuple(pts[0])
        wires.append({'i': i, 'net': net, 'pts': p, 'show': bool(show), 'start': start, 'wid': wid,
                      'attr': net_attr.get(wid) if wid else None})
        if not wid:
            missing.append((i, net, p))
    if missing:
        for m in missing:
            print('UNMATCHED wire', m)
        return 2
    already_bare = [w for w in wires if not (w['attr'] and w['attr']['value'])]

    # ---------------------------------------------------------- connectivity groups
    uf = UF()
    for w in wires:
        for a in w['pts']:
            uf.find(a)
        for a, b in zip(w['pts'], w['pts'][1:]):
            uf.union(a, b)
    flag_nets = {}
    for net, at, kind in L.SCH_FLAGS:
        flag_nets.setdefault(uf.find(tuple(at)), set()).add(net)
    groups = {}
    for w in wires:
        groups.setdefault(uf.find(w['pts'][0]), []).append(w)
    flag_nets = {uf.find(k): v for k, v in flag_nets.items()}

    # Each connected group must end up as ONE client wire group: separate wire
    # groups that merely touch are NOT connected in lceda-pro 4.1.126 unless
    # they share a name (logs 049-051: stripping names from touching groups
    # split 29 pins onto $1N.. nets; a canvas create that lands on the group
    # merges into it and restores the net).
    #   flag group : root = a wire on the flag, re-added through the source API
    #                without a name; the other wires are drawn with the canvas
    #                API (no net) in BFS order, each merging into the group.
    #   named group: root = the carrier (keeps its name, untouched); the other
    #                wires are merged into it the same way.
    flag_pts = {tuple(at) for _, at, _ in L.SCH_FLAGS}

    def bfs(first, ws):
        order, pts = [first], set(first['pts'])
        changed = True
        while changed:
            changed = False
            for w in ws:
                if w in order:
                    continue
                if any(p in pts for p in w['pts']):
                    order.append(w); pts |= set(w['pts']); changed = True
        return order

    readd, merges, carriers, problems = [], [], [], []
    for root, ws in groups.items():
        fl = flag_nets.get(root, set())
        nets = {w['net'] for w in ws}
        if len(nets) != 1:
            problems.append(f'group with several nets {sorted(nets)}')
            continue
        if fl:
            if fl != nets:
                problems.append(f'group {sorted(nets)} touches flag {sorted(fl)}')
                continue
            first = next((w for w in ws if any(p in flag_pts for p in w['pts'])), None)
            if not first:
                problems.append(f'flag group {sorted(nets)}: no wire ends on the flag')
                continue
            readd.append(first)
        else:
            keep = [w for w in ws if w['show']] or \
                   [w for w in ws if (w['net'], w['start']) in L.SCH_LABEL_AT] or ws[:1]
            first = keep[0]
            carriers.append(first)
        order = bfs(first, ws)
        if len(order) != len(ws):
            problems.append(f'group {sorted(nets)} is not connected through shared points')
            continue
        merges.extend(order[1:])
    strip = readd + merges
    for p in problems:
        print('PROBLEM', p)
    if problems:
        return 2

    # ---------------------------------------------------------- planned label anchors
    labels = []
    for w in carriers:
        at = L.SCH_LABEL_AT.get((w['net'], w['start']))
        (x1, y1), (x2, y2) = w['pts'][0], w['pts'][1]
        if at:
            x, y = at[0], at[1]
            r = at[2] if len(at) > 2 else 0
            moved = True
        else:  # client default: first-segment midpoint, vertical segments rotated
            x, y = (x1 + x2) / 2, (y1 + y2) / 2
            r = 90 if x1 == x2 else 0
            moved = False
        labels.append({'id': w['attr']['id'], 'wire': w['i'], 'net': w['net'], 'x': x, 'y': y,
                       'rotation': r, 'moved': moved})

    # ---------------------------------------------------------- component rows
    comps = {h['id']: b for h, b in recs if h.get('type') == 'COMPONENT'}
    rows = {}
    for h, b in recs:
        if h.get('type') == 'ATTR' and b.get('parentId') in comps and b.get('key') in ('Designator', 'Name'):
            rows.setdefault(b['parentId'], {})[b['key']] = b
    comp_by_ref = {}
    for cid, r in rows.items():
        d = r.get('Designator', {}).get('value')
        if d:
            comp_by_ref[d] = (comps[cid], r)
    attrs = []
    for ref, spec_rows in L.SCH_ATTR.items():
        for key, spec in spec_rows.items():
            a = {'ref': ref, 'key': key, 'visible': spec is not None}
            if spec:
                a['x'], a['y'] = spec[0], spec[1]
                a['rotation'] = spec[2] if len(spec) > 2 else 0
            attrs.append(a)

    # ---------------------------------------------------------- text-box check
    geo = {p['ref']: p for p in json.load(open(GEO, encoding='utf-8'))['parts']}
    obstacles = []   # (kind, owner, box)
    for ref, (c, _) in comp_by_ref.items():
        g = geo.get(ref)
        if not g:
            continue
        cx, cy, cr = c['x'], c['y'], c.get('rotation') or 0
        bb = g['bbox']
        # build.js --geometry reports the body box mirrored in Y against what the
        # client draws (U1 body 510..650 on the PNG vs 490..630 reported; SW1,
        # D1-D3 alike): use the drawn orientation.
        pts = [rot(bb['x1'], -bb['y2'], cr), rot(bb['x2'], -bb['y1'], cr)]
        obstacles.append(('body', ref, (cx + min(p[0] for p in pts), cy + min(p[1] for p in pts),
                                         cx + max(p[0] for p in pts), cy + max(p[1] for p in pts))))
        for pin in g['pins']:
            tx, ty = rot(pin['at'][0], pin['at'][1], cr)
            d = (pin['rotation'] + 180 + cr) % 360
            ex, ey = rot(pin['length'], 0, d)
            ax, ay, bx, by = cx + tx, cy + ty, cx + tx + ex, cy + ty + ey
            if ay == by:   # horizontal pin: number printed above the line
                box = (min(ax, bx), ay - 1, max(ax, bx), ay + 7)
            else:          # vertical pin: number printed left of the line
                box = (ax - 7, min(ay, by), ax + 1, max(ay, by))
            obstacles.append(('pin', f'{ref}.{pin["num"]}', box))
    for net, (fx, fy), kind in L.SCH_FLAGS:
        if kind == 'down':
            obstacles.append(('flag', net, (fx - 8, fy - 14, fx + 8, fy)))
        else:
            obstacles.append(('flag', net, (fx - 8, fy, fx + 8, fy + 6)))
    seg_list = []
    for h, b in recs:
        if h.get('type') == 'LINE' and b.get('lineGroup') in wire_ids:
            seg_list.append(('wire', b['lineGroup'], ((b['startX'], b['startY']), (b['endX'], b['endY']))))
    for blk, (x1, y1, x2, y2) in L.SCH_FRAMES.items():
        for s in (((x1, y1), (x2, y1)), ((x2, y1), (x2, y2)), ((x2, y2), (x1, y2)), ((x1, y2), (x1, y1))):
            seg_list.append(('frame', f'block {blk}', s))

    texts = []   # (label, owner, box)
    for l in labels:
        texts.append((f'net {l["net"]} (wire {l["wire"]})', ('wire', l['id']),
                      text_box(l['x'], l['y'], l['net'], l['rotation'])))
    for net, (fx, fy), kind in L.SCH_FLAGS:
        if kind != 'down':
            cw, ch = metrics(None)
            texts.append((f'flag {net}', ('flag', net), (fx - cw * len(net) / 2, fy + 7, fx + cw * len(net) / 2, fy + 7 + ch)))
    override = {(a['ref'], a['key']): a for a in attrs}
    for ref, (c, r) in comp_by_ref.items():
        for key in ('Designator', 'Name'):
            b = r.get(key)
            if not b:
                continue
            o = override.get((ref, key))
            vis = o['visible'] if o else bool(b.get('valueVisible'))
            if not vis:
                continue
            x, y, rr = (o['x'], o['y'], o['rotation']) if o and 'x' in o else (b['x'], b['y'], b.get('rotation') or 0)
            s = b.get('value') if key == 'Designator' else (b.get('value') or DISPLAY_NAME.get(ref, ref))
            texts.append((f'{ref}.{key} "{s}"', ('comp', ref), text_box(x, y, s, rr, b.get('fontSize'))))
    for h, b in recs:
        if h.get('type') == 'TEXT' and b.get('value'):
            texts.append((f'text "{b["value"][:24]}"', ('text', h['id']), text_box(b['x'], b['y'], b['value'], b.get('rotation'), b.get('fontSize'))))

    hits = []
    for i, (name, owner, box) in enumerate(texts):
        for kind, who, ob in obstacles:
            if overlap(box, ob):
                hits.append(f'{name} x {kind} {who}')
        for kind, who, s in seg_list:
            if seg_hits_box(s, box):
                hits.append(f'{name} x {kind} {who if kind == "frame" else "segment"} {s}')
        for j in range(i + 1, len(texts)):
            if overlap(box, texts[j][2]):
                hits.append(f'{name} x {texts[j][0]}')
    # only report what the plan is responsible for, plus every pre-existing hit
    # on a visible text (the component rows are part of the plan via SCH_ATTR)
    plan = {'remove': [{'wid': w['wid'], 'net': w['net'], 'wire': w['i']} for w in strip],
            'readd': [{'net': w['net'], 'wire': w['i'], 'line': [list(p) for p in w['pts']]} for w in readd],
            'merges': [{'net': w['net'], 'wire': w['i'], 'flat': [c for p in w['pts'] for c in p]} for w in merges],
            'labels': [l for l in labels if l['moved']],
            'attrs': attrs}
    os.makedirs(os.path.dirname(OUT_PLAN), exist_ok=True)
    json.dump({'plan': plan, 'carriers': labels, 'collisions': hits}, open(OUT_PLAN, 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)
    print(f'wires {len(wires)}: groups {len(groups)} ({sum(1 for r in groups if flag_nets.get(r))} named by a flag), '
          f'remove {len(plan["remove"])} -> re-add bare {len(readd)} + canvas merges {len(merges)} '
          f'(already bare {len(already_bare)}), carriers {len(labels)} (moved {len(plan["labels"])}), '
          f'attribute rows {len(attrs)}')
    print(f'text collisions: {len(hits)}')
    for h in hits:
        print('  ', h)
    if hits and not force:
        print('not emitting the client script (use --force)')
        return 1
    tmpl = open(os.path.join(HERE, 'sch_polish.tmpl.js'), encoding='utf-8').read()
    open(OUT_JS, 'w', encoding='utf-8').write(
        '// GENERATED by tools/sch_polish.py from design/layout.py + the client-written sheet; do not edit.\n'
        f'const PLAN = {json.dumps(plan, ensure_ascii=False)};\n' + tmpl)
    print('wrote', os.path.relpath(OUT_JS, RUN))
    return 0


if __name__ == '__main__':
    sys.exit(main(force='--force' in sys.argv))
