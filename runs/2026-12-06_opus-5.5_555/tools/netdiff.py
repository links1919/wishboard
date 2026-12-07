#!/usr/bin/env python3
"""netdiff.py A.json B.json - compare two client netlist exports (eda.js netlist) pin by pin."""
import json, sys


def pinmap(path):
    d = json.load(open(path, encoding='utf-8'))
    m = {}
    for net, pins in d['nets'].items():
        for p in pins:
            m[p if isinstance(p, str) else f"{p.get('ref')}.{p.get('pin')}"] = net
    return m


a, b = pinmap(sys.argv[1]), pinmap(sys.argv[2])
diff = [(k, a.get(k), b.get(k)) for k in sorted(set(a) | set(b)) if a.get(k) != b.get(k)]
print(f'pins: {len(a)} vs {len(b)}; nets: {len(set(a.values()))} vs {len(set(b.values()))}; differences: {len(diff)}')
for x in diff:
    print('  ', x)
sys.exit(1 if diff else 0)
