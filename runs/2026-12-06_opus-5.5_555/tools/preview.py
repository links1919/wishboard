#!/usr/bin/env python3
"""preview.py — local pre-check + PNG preview for the authored design.json.

Not a substitute for the eprj3 skill's gates or the client's DRC: it mirrors
their published semantics (docs/checks.md, lib/drc.js) so geometry mistakes are
caught before a slow client build.

  python preview.py sch <design.json> <geometry.json> <out.png>
  python preview.py pcb <design.json> <geometry.json> <out.png> [--raw resolved*.json ...]

Schematic units: 10 mil; PCB units: mil; both Y-up. Rotations are CCW.
"""
import json, math, sys, hashlib
from PIL import Image, ImageDraw, ImageFont

EPS = 1e-6


def rot(x, y, deg):
    d = int(round(deg)) % 360
    if d == 0: return x, y
    if d == 90: return -y, x
    if d == 180: return -x, -y
    if d == 270: return y, -x
    c, s = math.cos(math.radians(d)), math.sin(math.radians(d))
    return x * c - y * s, x * s + y * c


def net_color(net):
    if net == 'GND': return (40, 40, 40)
    h = int(hashlib.md5(net.encode()).hexdigest()[:6], 16)
    r, g, b = (h >> 16) & 255, (h >> 8) & 255, h & 255
    m = max(r, g, b) or 1
    return (int(r * 200 / m), int(g * 200 / m), int(b * 200 / m))


def font(size):
    for f in ('arial.ttf', 'DejaVuSans.ttf'):
        try:
            return ImageFont.truetype(f, size)
        except Exception:
            pass
    return ImageFont.load_default()


def is_nc(n):
    return n is None or str(n).upper() in ('NC', 'DNC', 'N/C')

# --------------------------------------------------------------- schematic

def sch(design, geo, out):
    W, H = 1170, 825
    S = design.get('sch', {})
    place = S.get('place', {})
    wires = S.get('wires', [])
    flags = S.get('flags', [])
    frames = S.get('frames', {})
    xs, ys = [W], [H]
    for w in wires:
        for p in w['points']:
            xs.append(p[0]); ys.append(p[1])
    W, H = max(xs) + 40, max(ys) + 40
    k = 1.6
    img = Image.new('RGB', (int(W * k), int(H * k)), 'white')
    d = ImageDraw.Draw(img)
    f8, f10, f12 = font(10), font(12), font(15)
    P = lambda x, y: (x * k, (H - y) * k)
    problems = []
    # frames
    blocks = design.get('blocks', [])
    for key, r in frames.items():
        x1, y1, x2, y2 = r
        d.rectangle([P(x1, y2), P(x2, y1)], outline=(120, 120, 200), width=2)
        t = blocks[int(key) - 1]['title'] if int(key) - 1 < len(blocks) else key
        d.text(P(x1 + 6, y2 - 4), t, fill=(60, 60, 160), font=f12)
    parts = {p['ref']: p for p in geo['parts']}
    dnets = {p['id']: p['pins'] for p in design['parts']}
    pins_abs = []
    bodies = {}
    for ref, (px, py, pr) in place.items():
        g = parts[ref]
        b = g['bbox']
        cs = [rot(b['x1'], b['y1'], pr), rot(b['x2'], b['y2'], pr)]
        bx1, bx2 = sorted([cs[0][0], cs[1][0]]); by1, by2 = sorted([cs[0][1], cs[1][1]])
        bodies[ref] = (px + bx1, py + by1, px + bx2, py + by2)
        d.rectangle([P(px + bx1, py + by2), P(px + bx2, py + by1)], outline=(0, 0, 0), width=1, fill=(255, 250, 225))
        d.text(P(px + bx1, py + by2 + 12), ref, fill=(150, 0, 0), font=f10)
        for pin in g['pins']:
            ax, ay = rot(pin['at'][0], pin['at'][1], pr)
            ax, ay = round(px + ax, 3), round(py + ay, 3)
            # pin line goes inward (opposite the pin's outward direction)
            ox, oy = rot(1, 0, pin['rotation'] + pr)
            L = pin.get('length', 10) or 10
            d.line([P(ax, ay), P(ax - ox * L, ay - oy * L)], fill=(0, 0, 0), width=1)
            pins_abs.append({'ref': ref, 'num': pin['num'], 'net': dnets[ref].get(str(pin['num'])), 'x': ax, 'y': ay})
            lbl = str(pin['num'])
            d.text(P(ax - ox * L * 0.6 + (2 if ox >= 0 else -14), ay + 9), lbl, fill=(90, 90, 90), font=f8)
    # wires
    ends = []
    segs = []
    for w in wires:
        pts = w['points']
        c = net_color(w['net'])
        for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
            d.line([P(x1, y1), P(x2, y2)], fill=c, width=2)
            segs.append((w['net'], x1, y1, x2, y2))
            if x1 != x2 and y1 != y2:
                problems.append(f"wire {w['net']} non-orthogonal {x1},{y1}-{x2},{y2}")
        ends += [(w['net'], pts[0]), (w['net'], pts[-1])] + [(w['net'], p) for p in pts[1:-1]]
        if w.get('label', True):
            (x1, y1), (x2, y2) = pts[0], pts[1]
            d.text(P((x1 + x2) / 2 - 8, (y1 + y2) / 2 + 9), w['net'], fill=c, font=f8)
    # flags
    for fl in flags:
        x, y = fl['at']
        c = net_color(fl['net'])
        if fl.get('kind', 'up') == 'up':
            d.line([P(x, y), P(x, y + 10)], fill=c, width=2)
            d.line([P(x - 8, y + 10), P(x + 8, y + 10)], fill=c, width=3)
            d.text(P(x - 14, y + 24), fl['net'], fill=c, font=f8)
        else:
            d.line([P(x, y), P(x, y - 6)], fill=c, width=2)
            for i, hw in enumerate((9, 6, 3)):
                d.line([P(x - hw, y - 6 - 3 * i), P(x + hw, y - 6 - 3 * i)], fill=c, width=2)
            if fl['net'] != 'GND':
                d.text(P(x - 14, y - 16), fl['net'], fill=c, font=f8)
    # checks: pins on wire endpoints, foreign contacts, wire through bodies
    def on_seg(x, y, s):
        _, x1, y1, x2, y2 = s
        if x1 == x2: return abs(x - x1) < EPS and min(y1, y2) - EPS <= y <= max(y1, y2) + EPS
        if y1 == y2: return abs(y - y1) < EPS and min(x1, x2) - EPS <= x <= max(x1, x2) + EPS
        return False
    vertex = {}
    for net, p in ends:
        vertex.setdefault((round(p[0], 3), round(p[1], 3)), set()).add(net)
    for pn in pins_abs:
        key = (pn['x'], pn['y'])
        if is_nc(pn['net']):
            d.line([P(pn['x'] - 4, pn['y'] - 4), P(pn['x'] + 4, pn['y'] + 4)], fill=(0, 0, 255), width=2)
            d.line([P(pn['x'] - 4, pn['y'] + 4), P(pn['x'] + 4, pn['y'] - 4)], fill=(0, 0, 255), width=2)
            for s in segs:
                if on_seg(pn['x'], pn['y'], s):
                    problems.append(f"NC pin {pn['ref']}.{pn['num']} touches wire {s[0]}")
            continue
        if pn['net'] not in vertex.get(key, set()):
            same_pin = any(q is not pn and (q['x'], q['y']) == key and q['net'] == pn['net'] for q in pins_abs)
            if not same_pin:
                problems.append(f"pin {pn['ref']}.{pn['num']} ({pn['net']}) at {key} not on a wire end of its net")
                d.ellipse([P(pn['x'] - 5, pn['y'] + 5), P(pn['x'] + 5, pn['y'] - 5)], outline=(255, 0, 0), width=2)
        for s in segs:
            if s[0] != pn['net'] and on_seg(pn['x'], pn['y'], s):
                problems.append(f"pin {pn['ref']}.{pn['num']} ({pn['net']}) touches wire {s[0]}")
    for i, a in enumerate(segs):
        for b in segs[i + 1:]:
            if a[0] == b[0]: continue
            for (x, y) in ((a[1], a[2]), (a[3], a[4])):
                if on_seg(x, y, b): problems.append(f"wire {a[0]} end {x},{y} touches wire {b[0]}")
            for (x, y) in ((b[1], b[2]), (b[3], b[4])):
                if on_seg(x, y, a): problems.append(f"wire {b[0]} end {x},{y} touches wire {a[0]}")
            # plain crossing (allowed electrically, flagged for readability)
            if (a[1] == a[3]) != (b[1] == b[3]):
                v, h = (a, b) if a[1] == a[3] else (b, a)
                x, y = v[1], h[2]
                if min(h[1], h[3]) < x < max(h[1], h[3]) and min(v[2], v[4]) < y < max(v[2], v[4]):
                    problems.append(f"crossing {v[0]} x {h[0]} at {x},{y}")
                    d.ellipse([P(x - 4, y + 4), P(x + 4, y - 4)], outline=(255, 120, 0), width=2)
    for net, x1, y1, x2, y2 in segs:
        for ref, (bx1, by1, bx2, by2) in bodies.items():
            # strictly inside the body box (touching edges is fine for pin stubs)
            if x1 == x2:
                if bx1 + 0.5 < x1 < bx2 - 0.5 and min(y1, y2) < by2 - 0.5 and max(y1, y2) > by1 + 0.5:
                    problems.append(f"wire {net} crosses body {ref}")
            else:
                if by1 + 0.5 < y1 < by2 - 0.5 and min(x1, x2) < bx2 - 0.5 and max(x1, x2) > bx1 + 0.5:
                    problems.append(f"wire {net} crosses body {ref}")
    refs = list(bodies)
    for i, a in enumerate(refs):
        for b in refs[i + 1:]:
            A, B = bodies[a], bodies[b]
            if A[0] < B[2] and B[0] < A[2] and A[1] < B[3] and B[1] < A[3]:
                problems.append(f"bodies overlap {a} / {b}")
    img.save(out)
    return problems

# --------------------------------------------------------------------- PCB

def load_raw(paths):
    raw = {}
    for p in paths:
        for d in json.load(open(p, encoding='utf-8')):
            if d.get('error'): continue
            raw[d['key']] = d
    return raw


def pcb(design, geo, out, raw):
    B = design['board']; BW, BH = B['width'], B['height']
    pc = design['pcb']
    place = pc['place']
    rules = dict(clearance=10, trackWidth=8, edgeClearance=12)
    rules.update(pc.get('rules', {}))
    lcsc = {p['id']: p.get('lcsc') for p in design['parts']}
    dnets = {p['id']: p['pins'] for p in design['parts']}
    pads, bodies = [], {}
    for fp in geo['footprints']:
        ref = fp['ref']
        if ref not in place: continue
        X, Y, R = place[ref]
        rp = raw.get(lcsc.get(ref) or '', {})
        rpads = {str(q.get('padNumber')): q for q in ((rp.get('footprint') or {}).get('pads') or [])}
        b = fp['bbox']
        cs = [rot(b['x1'], b['y1'], R), rot(b['x2'], b['y2'], R), rot(b['x1'], b['y2'], R), rot(b['x2'], b['y1'], R)]
        bodies[ref] = (X + min(c[0] for c in cs), Y + min(c[1] for c in cs), X + max(c[0] for c in cs), Y + max(c[1] for c in cs))
        for i, p in enumerate(fp['pads']):
            ox, oy = rot(p['at'][0], p['at'][1], R)
            w, h = (p['width'], p['height']) if R % 180 == 0 else (p['height'], p['width'])
            rq = rpads.get(str(p['num']))
            multi = bool(rq) and len(rq.get('layerIds', [1])) > 2
            pnet = dnets[ref].get(str(p['num']))
            pads.append(dict(ref=ref, num=str(p['num']), net=None if is_nc(pnet) else pnet,
                             x=X + ox, y=Y + oy, w=w, h=h, layer=12 if multi else 1))
    tracks = []
    for t in pc.get('tracks', []):
        pts = t['points']
        for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
            tracks.append(dict(net=t['net'], layer=t['layer'], w=t['width'], x1=x1, y1=y1, x2=x2, y2=y2))
    vias = [dict(net=v['net'], x=v['at'][0], y=v['at'][1], w=v['diameter'], hole=v['drill']) for v in pc.get('vias', [])]
    findings = []

    def prect(p):
        return (p['x'] - p['w'] / 2, p['y'] - p['h'] / 2, p['x'] + p['w'] / 2, p['y'] + p['h'] / 2)

    def rect_gap(a, b):
        dx = max(0, max(a[0] - b[2], b[0] - a[2])); dy = max(0, max(a[1] - b[3], b[1] - a[3]))
        return math.hypot(dx, dy)

    def pseg(px, py, t):
        x1, y1, x2, y2 = t['x1'], t['y1'], t['x2'], t['y2']
        dx, dy = x2 - x1, y2 - y1
        L = dx * dx + dy * dy
        u = 0 if L == 0 else max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / L))
        return math.hypot(px - (x1 + u * dx), py - (y1 + u * dy))

    def seg_inter(a, b):
        def orient(ax, ay, bx, by, cx, cy):
            v = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
            return 0 if abs(v) < 1e-9 else (1 if v > 0 else -1)
        def onseg(ax, ay, bx, by, cx, cy):
            return min(ax, bx) - 1e-9 <= cx <= max(ax, bx) + 1e-9 and min(ay, by) - 1e-9 <= cy <= max(ay, by) + 1e-9
        p1, p2, p3, p4 = (a['x1'], a['y1']), (a['x2'], a['y2']), (b['x1'], b['y1']), (b['x2'], b['y2'])
        o1, o2 = orient(*p1, *p2, *p3), orient(*p1, *p2, *p4)
        o3, o4 = orient(*p3, *p4, *p1), orient(*p3, *p4, *p2)
        if o1 != o2 and o3 != o4: return True
        if o1 == 0 and onseg(*p1, *p2, *p3): return True
        if o2 == 0 and onseg(*p1, *p2, *p4): return True
        if o3 == 0 and onseg(*p3, *p4, *p1): return True
        if o4 == 0 and onseg(*p3, *p4, *p2): return True
        return False

    def seg_rect(t, r):
        for (x, y) in ((t['x1'], t['y1']), (t['x2'], t['y2'])):
            if r[0] - 1e-9 <= x <= r[2] + 1e-9 and r[1] - 1e-9 <= y <= r[3] + 1e-9: return True
        edges = [(r[0], r[1], r[2], r[1]), (r[2], r[1], r[2], r[3]), (r[2], r[3], r[0], r[3]), (r[0], r[3], r[0], r[1])]
        return any(seg_inter(t, dict(x1=e[0], y1=e[1], x2=e[2], y2=e[3])) for e in edges)

    def track_gap(t, o):
        if o['kind'] == 'track':
            u = o['t']
            if seg_inter(t, u): g = 0
            else:
                g = min(pseg(t['x1'], t['y1'], u), pseg(t['x2'], t['y2'], u), pseg(u['x1'], u['y1'], t), pseg(u['x2'], u['y2'], t))
            return g - (t['w'] + u['w']) / 2
        if o['kind'] == 'via':
            v = o['v']; return pseg(v['x'], v['y'], t) - (t['w'] + v['w']) / 2
        r = o['rect']
        if seg_rect(t, r): return -t['w'] / 2
        corners = [(r[0], r[1]), (r[0], r[3]), (r[2], r[1]), (r[2], r[3])]
        pt = lambda x, y: rect_gap((x, y, x, y), r)
        return min(pt(t['x1'], t['y1']), pt(t['x2'], t['y2']), *[pseg(cx, cy, t) for cx, cy in corners]) - t['w'] / 2

    copper = []
    for t in tracks:
        copper.append(dict(kind='track', net=t['net'], layer=t['layer'], t=t,
                           rect=(min(t['x1'], t['x2']) - t['w'] / 2, min(t['y1'], t['y2']) - t['w'] / 2,
                                 max(t['x1'], t['x2']) + t['w'] / 2, max(t['y1'], t['y2']) + t['w'] / 2)))
    for p in pads:
        copper.append(dict(kind='pad', net=p['net'], layer=p['layer'], ref=p['ref'], num=p['num'], rect=prect(p)))
    for v in vias:
        copper.append(dict(kind='via', net=v['net'], layer=12, v=v, rect=(v['x'] - v['w'] / 2, v['y'] - v['w'] / 2, v['x'] + v['w'] / 2, v['y'] + v['w'] / 2)))
    same_layer = lambda a, b: a['layer'] == b['layer'] or a['layer'] == 12 or b['layer'] == 12
    cl = rules['clearance']
    for i, a in enumerate(copper):
        for b in copper[i + 1:]:
            if (not a['net'] and not b['net']) or (a['net'] and a['net'] == b['net']): continue
            if not same_layer(a, b): continue
            if a['kind'] == 'pad' and b['kind'] == 'pad' and a['ref'] == b['ref']: continue
            if rect_gap(a['rect'], b['rect']) >= cl - 0.001: continue
            if a['kind'] == 'track': g = track_gap(a['t'], b)
            elif b['kind'] == 'track': g = track_gap(b['t'], a)
            elif a['kind'] == 'via' and b['kind'] == 'via':
                g = math.hypot(a['v']['x'] - b['v']['x'], a['v']['y'] - b['v']['y']) - (a['v']['w'] + b['v']['w']) / 2
            elif a['kind'] == 'via': g = rect_gap((a['v']['x'],) * 1 + (a['v']['y'], a['v']['x'], a['v']['y']), b['rect']) - a['v']['w'] / 2
            elif b['kind'] == 'via': g = rect_gap((b['v']['x'], b['v']['y'], b['v']['x'], b['v']['y']), a['rect']) - b['v']['w'] / 2
            else: g = rect_gap(a['rect'], b['rect'])
            g = max(0, g)
            if g < cl - 0.001:
                la = f"pad {a['ref']}.{a['num']}" if a['kind'] == 'pad' else a['kind']
                lb = f"pad {b['ref']}.{b['num']}" if b['kind'] == 'pad' else b['kind']
                mx, my = (a['rect'][0] + a['rect'][2]) / 2, (a['rect'][1] + a['rect'][3]) / 2
                findings.append(('D001', f"{la} ({a['net']}) {g:.1f} mil from {lb} ({b['net']}) near [{mx:.0f},{my:.0f}] L{a['layer']}/{b['layer']}"))
    for t in tracks:
        if t['w'] < rules['trackWidth']: findings.append(('D002', f"track {t['net']} width {t['w']}"))
    # D003 edge
    for c in copper:
        r = c['rect']
        if c['kind'] == 'track':
            gap = min(r[0], BW - r[2], r[1], BH - r[3])
        elif c['kind'] == 'via':
            gap = min(r[0], BW - r[2], r[1], BH - r[3])
        else:
            gap = min(r[0], BW - r[2], r[1], BH - r[3])
        if gap < rules['edgeClearance'] - 0.001:
            nm = f"pad {c['ref']}.{c['num']}" if c['kind'] == 'pad' else c['kind']
            findings.append(('D003', f"{nm} ({c['net']}) {gap:.1f} mil from edge"))
    # D013/D014
    refs = sorted(bodies)
    for i, a in enumerate(refs):
        A = bodies[a]
        if A[0] < 0 or A[1] < 0 or A[2] > BW or A[3] > BH:
            findings.append(('D014', f"{a} body {tuple(round(v, 1) for v in A)} outside board"))
        for b in refs[i + 1:]:
            Bb = bodies[b]
            if A[0] < Bb[2] and Bb[0] < A[2] and A[1] < Bb[3] and Bb[1] < A[3]:
                findings.append(('D013', f"bodies {a}/{b} overlap"))
    # D004 connectivity
    nets = {}
    for p in pads:
        if p['net']: nets.setdefault(p['net'], {'pads': [], 'tracks': [], 'vias': []})['pads'].append(p)
    for t in tracks: nets.setdefault(t['net'], {'pads': [], 'tracks': [], 'vias': []})['tracks'].append(t)
    for v in vias: nets.setdefault(v['net'], {'pads': [], 'tracks': [], 'vias': []})['vias'].append(v)
    rats = []
    for net, g in nets.items():
        items = [('p', x) for x in g['pads']] + [('t', x) for x in g['tracks']] + [('v', x) for x in g['vias']]
        par = list(range(len(items)))
        def find(i):
            while par[i] != i:
                par[i] = par[par[i]]; i = par[i]
            return i
        def lay(it):
            k, x = it
            return 12 if k == 'v' else x['layer']
        def conn(a, b):
            la, lb = lay(a), lay(b)
            if not (la == lb or la == 12 or lb == 12): return False
            (ka, xa), (kb, xb) = a, b
            if ka == 't' and kb == 't': return seg_inter(xa, xb)
            if 't' in (ka, kb):
                t = xa if ka == 't' else xb; o = xb if ka == 't' else xa; ko = kb if ka == 't' else ka
                if ko == 'p':
                    r = prect(o)
                    return any(r[0] - 1e-9 <= x <= r[2] + 1e-9 and r[1] - 1e-9 <= y <= r[3] + 1e-9 for x, y in ((t['x1'], t['y1']), (t['x2'], t['y2'])))
                return pseg(o['x'], o['y'], t) < 0.001
            if ka == 'p' and kb == 'p': return False
            if 'p' in (ka, kb):
                p = xa if ka == 'p' else xb; v = xb if ka == 'p' else xa
                r = prect(p)
                return r[0] <= v['x'] <= r[2] and r[1] <= v['y'] <= r[3]
            return math.hypot(xa['x'] - xb['x'], xa['y'] - xb['y']) < 0.001
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                if conn(items[i], items[j]): par[find(i)] = find(j)
        groups = {}
        for i, (k, x) in enumerate(items):
            if k == 'p': groups.setdefault(find(i), []).append(x)
        if len(g['pads']) >= 2 and len(groups) > 1:
            gl = list(groups.values())
            findings.append(('D004', f"net {net}: {len(g['pads'])} pads in {len(gl)} groups: " + ' | '.join(','.join(f"{p['ref']}.{p['num']}" for p in grp) for grp in gl)))
            for a, b in zip(gl, gl[1:]):
                best = min(((pa, pb) for pa in a for pb in b), key=lambda q: math.hypot(q[0]['x'] - q[1]['x'], q[0]['y'] - q[1]['y']))
                rats.append((net, best[0]['x'], best[0]['y'], best[1]['x'], best[1]['y']))
    # render
    k = 0.75; M = 30
    img = Image.new('RGB', (int(BW * k + 2 * M), int(BH * k + 2 * M)), (20, 40, 20))
    d = ImageDraw.Draw(img, 'RGBA')
    P = lambda x, y: (M + x * k, M + (BH - y) * k)
    d.rectangle([P(0, BH), P(BW, 0)], outline=(230, 230, 0), width=2, fill=(0, 70, 0))
    for ref, (x1, y1, x2, y2) in bodies.items():
        d.rectangle([P(x1, y2), P(x2, y1)], outline=(200, 200, 200, 160), width=1)
    for t in tracks:
        c = (230, 60, 60, 190) if t['layer'] == 1 else (70, 110, 255, 170)
        d.line([P(t['x1'], t['y1']), P(t['x2'], t['y2'])], fill=c, width=max(1, int(t['w'] * k)))
    for p in pads:
        x1, y1, x2, y2 = prect(p)
        c = (210, 160, 40, 255) if p['layer'] == 12 else (200, 80, 80, 255)
        d.rectangle([P(x1, y2), P(x2, y1)], fill=c)
    for v in vias:
        r = v['w'] / 2
        d.ellipse([P(v['x'] - r, v['y'] + r), P(v['x'] + r, v['y'] - r)], fill=(200, 200, 200, 255))
        r = v['hole'] / 2
        d.ellipse([P(v['x'] - r, v['y'] + r), P(v['x'] + r, v['y'] - r)], fill=(20, 20, 20, 255))
    for net, x1, y1, x2, y2 in rats:
        d.line([P(x1, y1), P(x2, y2)], fill=(255, 255, 255, 200), width=1)
    f = font(13); fs = font(9)
    for ref, (x1, y1, x2, y2) in bodies.items():
        d.text(P(x1 + 2, y2 - 2), ref, fill=(255, 255, 255), font=f)
    for p in pads:
        if p['net']:
            d.text(P(p['x'] - 6, p['y'] + 4), p['num'], fill=(255, 255, 210), font=fs)
    img.save(out)
    return findings


def main():
    mode, dpath, gpath, out = sys.argv[1:5]
    rawp = []
    if '--raw' in sys.argv:
        rawp = sys.argv[sys.argv.index('--raw') + 1:]
    design = json.load(open(dpath, encoding='utf-8'))
    geo = json.load(open(gpath, encoding='utf-8'))
    if mode == 'sch':
        probs = sch(design, geo, out)
        print(f"schematic problems: {len(probs)}")
        for p in probs: print('  -', p)
    else:
        f = pcb(design, geo, out, load_raw(rawp))
        print(f"pcb findings: {len(f)}")
        for code, m in f: print(f"  {code} {m}")


if __name__ == '__main__':
    main()
