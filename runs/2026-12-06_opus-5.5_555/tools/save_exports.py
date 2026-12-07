#!/usr/bin/env python3
"""save_exports.py - decode the base64 files returned by tools/export.js and check them.

  python tools/save_exports.py <log of `eda.js run --file tools/export.js`> <out dir>

Writes every returned file under <out dir> (name as given by the client, plus the
extension when the client left it out) and prints what is inside: Gerber zip
members, BOM rows and pick-and-place rows (xlsx read with openpyxl if installed).
Exit 1 when a file is missing or empty.
"""
import base64, io, json, os, re, sys, zipfile


def load(log):
    lines = open(log, encoding='utf-8', errors='replace').read().splitlines()
    body = [ln for ln in lines if not ln.startswith(('$ ', '# '))]
    text = '\n'.join(body)
    return json.loads(text[text.index('{'):text.rindex('}') + 1])


def gerber_summary(z):
    """Board size from the outline layer, and hits per drill tool (slots = G85)."""
    names = z.namelist()
    gko = [n for n in names if n.upper().endswith('.GKO')]
    if gko:
        g = z.read(gko[0]).decode('utf-8', 'replace')
        unit = 1e5 if '4 integers and 5 decimals' in g else None
        pts = [(int(a), int(b)) for a, b in re.findall(r'X(-?\d+)Y(-?\d+)', g)]
        if pts and unit:
            xs = [p[0] / unit for p in pts]; ys = [p[1] / unit for p in pts]
            print(f'    outline ({gko[0]}): {max(xs) - min(xs):.3f} x {max(ys) - min(ys):.3f} mm')
        else:
            print(f'    outline ({gko[0]}): coordinate format not recognised, size not computed')
    for n in names:
        if not n.upper().endswith('.DRL'):
            continue
        d = z.read(n).decode('utf-8', 'replace')
        sizes, hits, tool = {}, {}, None
        for ln in d.splitlines():
            m = re.match(r'^T(\d+)C([\d.]+)', ln)
            if m:
                sizes['T' + m.group(1)] = float(m.group(2)); continue
            m = re.match(r'^T(\d+)$', ln)
            if m:
                tool = 'T' + m.group(1); continue
            if ln.startswith('X') and tool:
                hits[tool] = hits.get(tool, 0) + 1
        desc = ', '.join(f'{hits[t]} x {sizes.get(t)} mm' for t in sorted(hits))
        print(f'    drill {n}: {desc}; slots (G85): {d.count("G85")}')


def xlsx_rows(data):
    try:
        import openpyxl
    except ImportError:
        return None
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    ws = wb.worksheets[0]
    return [[c for c in r] for r in ws.iter_rows(values_only=True)]


def main(log, out_dir):
    res = load(log)
    if not res.get('ok'):
        print('run failed:', res.get('error'))
        return 1
    v = res['value']
    os.makedirs(out_dir, exist_ok=True)
    bad = 0
    for key, ext in (('gerber', '.zip'), ('bom', '.xlsx'), ('pnp', '.xlsx')):
        f = v.get(key)
        if not f or 'b64' not in f:
            print(f'{key}: NOT EXPORTED -> {f}')
            bad += 1
            continue
        data = base64.b64decode(f['b64'])
        name = f.get('name') or key
        if not os.path.splitext(name)[1]:
            name += ext
        path = os.path.join(out_dir, name)
        open(path, 'wb').write(data)
        print(f'{key}: {name} ({len(data)} bytes)')
        if not data:
            bad += 1
            continue
        if data[:2] == b'PK' and key == 'gerber':
            z = zipfile.ZipFile(io.BytesIO(data))
            for zi in z.infolist():
                print(f'    {zi.filename:48s} {zi.file_size:8d}')
            gerber_summary(z)
        elif data[:2] == b'PK':
            rows = xlsx_rows(data)
            if rows is None:
                print('    (openpyxl not installed: rows not listed)')
            else:
                for r in rows:
                    print('    ' + ' | '.join('' if c is None else str(c) for c in r))
        else:
            print('    first bytes:', data[:16])
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1], sys.argv[2]))
