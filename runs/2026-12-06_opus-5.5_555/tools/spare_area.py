#!/usr/bin/env python3
"""spare_area.py - prove the board area reserved for use case 3 is empty.

  python tools/spare_area.py

Checks each reserved rectangle (mil, PCB coordinates, Y up) against every
track segment (its box grown by half the track width; conservative for any
angle), via, pad and part outline box, and every designator text box. Only the
GND pour may cover the area. Exit 1 if anything is inside.
"""
import json, math, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(RUN, 'design'))
sys.path.insert(0, HERE)
import layout as L                       # noqa: E402
from silk_check import text_box          # noqa: E402

RESERVED = {
    'A right strip': (1600, 20, 1880, 1080),
    'B right middle': (1500, 300, 1880, 715),
}


def rot(x, y, deg):
    a = math.radians(deg or 0)
    return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)


def hit(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def main():
    d = json.load(open(os.path.join(RUN, 'design', 'design.json'), encoding='utf-8'))
    geo = json.load(open(os.path.join(RUN, 'design', 'geometry-v2.json'), encoding='utf-8'))
    things = []
    for t in d['pcb']['tracks']:
        pts, h = t['points'], t['width'] / 2
        for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
            things.append((f'track {t["net"]} L{t["layer"]} ({x1},{y1})-({x2},{y2})',
                           (min(x1, x2) - h, min(y1, y2) - h, max(x1, x2) + h, max(y1, y2) + h)))
    for v in d['pcb']['vias']:
        (x, y), r = v['at'], v['diameter'] / 2
        things.append((f'via {v["net"]} ({x},{y})', (x - r, y - r, x + r, y + r)))
    for fp in geo['footprints']:
        X, Y, R = L.PCB_PLACE[fp['ref']]
        b = fp['bbox']
        cs = [rot(b['x1'], b['y1'], R), rot(b['x2'], b['y2'], R), rot(b['x1'], b['y2'], R), rot(b['x2'], b['y1'], R)]
        things.append((f'outline {fp["ref"]}', (X + min(c[0] for c in cs), Y + min(c[1] for c in cs),
                                                X + max(c[0] for c in cs), Y + max(c[1] for c in cs))))
        for p in fp['pads']:
            ox, oy = rot(p['at'][0], p['at'][1], R)
            w, h = (p['width'], p['height']) if R % 180 == 0 else (p['height'], p['width'])
            things.append((f'pad {fp["ref"]}.{p["num"]}', (X + ox - w / 2, Y + oy - h / 2, X + ox + w / 2, Y + oy + h / 2)))
    for ref, (x, y, *r) in L.PCB_SILK.items():
        things.append((f'designator {ref}', text_box(x, y, ref, r[0] if r else 0)))
    bad = 0
    for name, area in RESERVED.items():
        inside = [n for n, box in things if hit(box, area)]
        w, h = (area[2] - area[0]) * 0.0254, (area[3] - area[1]) * 0.0254
        print(f'{name} x {area[0]}-{area[2]} y {area[1]}-{area[3]} mil ({w:.1f} x {h:.1f} mm): '
              f'{"EMPTY" if not inside else str(len(inside)) + " object(s) inside"}')
        for n in inside:
            print('   ', n)
        bad += len(inside)
    print(f'checked {len(things)} objects (tracks, vias, pads, outlines, designators)')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
