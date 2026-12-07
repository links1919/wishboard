#!/usr/bin/env python3
"""bom_md.py - grouped BOM table (markdown) from design.json + the client-resolved
library entries (lib/resolved-*.json), so every line is traceable to an LCSC id.

  python bom_md.py <design.json> <resolved-1.json> [...] > bom.md
"""
import json, sys, re
from collections import OrderedDict

design = json.load(open(sys.argv[1], encoding='utf-8'))
lib = {}
for path in sys.argv[2:]:
    d = json.load(open(path, encoding='utf-8'))
    items = d if isinstance(d, list) else d.get('value', d)
    if isinstance(items, dict):
        items = items.get('parts') or items.get('items') or list(items.values())
    for it in items:
        if isinstance(it, dict) and it.get('supplierId'):
            lib[it['supplierId']] = it

VALUE = {  # engineering value of the passive parts (from the manufacturer part number)
    'C23186': '5.1kΩ 1%', 'C23018': '3.9kΩ 1%', 'C21190': '1kΩ 1%', 'C22775': '100Ω 1%',
    'C25819': '47kΩ 1%', 'C23137': '330kΩ 1%', 'C22808': '150Ω 1%',
    'C15850': '10µF 25V X5R', 'C14663': '100nF 50V X7R', 'C57112': '10nF 50V X7R', 'C45783': '22µF 25V X5R',
}
groups = OrderedDict()
for p in design['parts']:
    key = p.get('lcsc') or p.get('ic')
    groups.setdefault(key, []).append(p['id'])


def natural(ref):
    m = re.match(r'([A-Z]+)(\d+)', ref)
    return (m.group(1), int(m.group(2))) if m else (ref, 0)


print('| # | 位号 | 数量 | 型号 / 值 | 封装 | LCSC |')
print('|---|---|---|---|---|---|')
for i, (lcsc, refs) in enumerate(sorted(groups.items(), key=lambda kv: natural(kv[1][0])), 1):
    e = lib.get(lcsc, {})
    name = e.get('name') or ''
    val = VALUE.get(lcsc)
    label = f'{val} ({name})' if val else name
    print(f"| {i} | {', '.join(sorted(refs, key=natural))} | {len(refs)} | {label} | {e.get('footprintName', '')} | {lcsc} |")
print(f"\n共 {len(groups)} 种物料，{sum(len(r) for r in groups.values())} 个器件。")
