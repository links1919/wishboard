#!/usr/bin/env python3
"""layout.py - the hand-authored schematic and PCB geometry for design.json.

Every placement, wire, flag, track and via below is an explicit engineering
choice written by the AI engineer. The script does no placement or routing
search: it only resolves "REF.PIN" tokens to the absolute pin/pad coordinates
(local offset from geometry-v2.json, rotated CCW, plus the placement) so that
wire/track endpoints land exactly on pins, then writes the sch/board/pcb
sections of design.json.

  python layout.py            # rewrite design.json in place
"""
import json, math, os

HERE = os.path.dirname(os.path.abspath(__file__))
DESIGN = os.path.join(HERE, 'design.json')
GEO = os.path.join(HERE, 'geometry-v2.json')


def rot(x, y, deg):
    d = int(round(deg)) % 360
    return {0: (x, y), 90: (-y, x), 180: (-x, -y), 270: (y, -x)}[d]


geo = json.load(open(GEO, encoding='utf-8'))
SYM = {p['ref']: {str(q['num']): q['at'] for q in p['pins']} for p in geo['parts']}
FP = {f['ref']: {str(q['num']): q['at'] for q in f['pads']} for f in geo['footprints']}

# =====================================================================
# SCHEMATIC (sheet units = 10 mil, Y up, A4 1170 x 825)
# =====================================================================
SCH_PLACE = {
    # 1 USB-C INPUT
    'J1': (250, 600, 0), 'R2': (70, 480, 270), 'R1': (120, 480, 270), 'C1': (170, 480, 270),
    # 2 CHARGER
    # LED chains drawn horizontally (VBUS rail at x=360 -> R -> LED -> U1 pin) so the
    # designator sits above and the part name below each body with room to spare
    'U1': (560, 570, 0), 'R5': (400, 480, 0), 'D2': (450, 480, 180), 'R4': (400, 570, 0),
    'D1': (450, 570, 180), 'R3': (640, 510, 270), 'C2': (720, 600, 270),
    # 3 BATTERY + PROTECTION
    'Q1': (920, 660, 0), 'U2': (920, 520, 270), 'R7': (940, 610, 0), 'C3': (940, 440, 0),
    'R6': (880, 440, 0), 'J2': (1060, 500, 0),
    # 4 POWER SWITCH
    'SW1': (130, 250, 0), 'C4': (100, 150, 270),
    # 5 555 ASTABLE
    'U3': (440, 230, 0), 'R8': (580, 300, 270), 'C5': (650, 300, 270), 'R9': (580, 240, 270),
    'C6': (580, 180, 270), 'C7': (500, 170, 270),
    # 6 LED DRIVER
    'R10': (800, 200, 0), 'C8': (840, 160, 270), 'R11': (880, 200, 0), 'Q2': (920, 200, 0),
    'D3': (930, 260, 90), 'R12': (930, 320, 270),
}

# (net, points, show_label); a point is [x, y] or "REF.PIN"
SCH_WIRES = [
    # ---- 1 USB-C: CC pull-downs, VBUS, GND (shell + A12/B12)
    ('CC2', ['J1.B5', [70, 605], 'R2.1'], True),
    ('CC1', ['J1.A5', [120, 595], 'R1.1'], True),
    ('VBUS', ['J1.B9', [170, 585], 'C1.1'], False),
    ('VBUS', ['J1.A9', [160, 615], [160, 650]], False),
    ('GND', ['J1.B12', [195, 575], [195, 555]], False),
    ('GND', ['J1.A12', [195, 625], [195, 680], [305, 680], [305, 630]], False),
    ('GND', ['J1.4', [305, 630], [305, 620], [305, 585], [305, 575], [305, 540]], False),
    ('GND', ['J1.3', [305, 620]], False),
    ('GND', ['J1.2', [305, 585]], False),
    ('GND', ['J1.1', [305, 575]], False),
    ('GND', ['R2.2', [70, 440], [120, 440], [145, 440], [170, 440], 'C1.2'], False),
    ('GND', ['R1.2', [120, 440]], False),
    ('GND', [[145, 440], [145, 425]], False),
    # ---- 2 CHARGER
    ('D2_A', ['R5.2', 'D2.2'], False),
    ('STDBY', ['D2.1', [490, 480], [490, 540], 'U1.6'], False),
    ('D1_A', ['R4.2', 'D1.1'], False),
    ('CHRG', ['D1.2', 'U1.7'], False),
    ('VBUS', ['R5.1', [360, 480], [360, 570], [360, 650], [360, 680]], False),
    ('VBUS', ['R4.1', [360, 570]], False),
    ('VBUS', [[360, 650], [485, 650], [485, 630], [485, 600], 'U1.8'], False),
    ('VBUS', [[485, 630], 'U1.4'], False),
    ('VBAT', ['U1.5', [720, 630], 'C2.1'], False),
    ('VBAT', [[720, 630], [720, 660]], False),
    ('GND', ['U1.9', [680, 595], [680, 570], [680, 470]], False),
    ('GND', ['U1.1', [680, 570]], False),
    ('PROG', ['U1.2', [640, 540], 'R3.1'], False),
    ('GND', ['U1.3', [560, 470], [610, 470], [640, 470], [680, 470], [720, 470], 'C2.2'], False),
    ('GND', ['R3.2', [640, 470]], False),
    ('GND', [[610, 470], [610, 455]], False),
    # ---- 3 BATTERY + PROTECTION (FS8205A: S2 on cell side B-, S1 on P- = GND)
    ('DW_OC', ['U2.3', [910, 570], [860, 570], [860, 645], 'Q1.4'], False),
    ('DW_OD', ['U2.1', [930, 570], [980, 570], [980, 645], 'Q1.5'], False),
    ('DW_VM', ['U2.2', 'R7.1'], False),
    ('GND', ['R7.2', [960, 600]], False),
    ('GND', ['Q1.2', [870, 665], [840, 665], [840, 600]], False),
    ('GND', ['Q1.3', [870, 655], [870, 665]], False),
    ('FET_D', ['Q1.1', [845, 675]], True),
    ('FET_D', ['Q1.8', [995, 675]], True),
    ('BAT_N', ['Q1.7', [970, 665], [1000, 665], [1000, 495], [1000, 470], [1000, 440], 'C3.2'], False),
    ('BAT_N', ['Q1.6', [970, 655], [970, 665]], False),
    ('BAT_N', ['J2.2', [1000, 495]], True),
    ('BAT_N', ['U2.6', [930, 470], [1000, 470]], False),
    ('DW_VCC', ['U2.5', 'C3.1'], False),
    ('DW_VCC', ['R6.2', 'C3.1'], False),
    ('VBAT', ['R6.1', [850, 440], [850, 470]], False),
    ('VBAT', ['J2.1', [1015, 505], [1015, 600]], False),
    # ---- 4 POWER SWITCH
    ('VBAT', ['SW1.3', [150, 190], [200, 190], [200, 260]], False),
    ('VSYS', ['SW1.2', [130, 190], [100, 190], [60, 190], [60, 260]], False),
    ('VSYS', [[100, 190], 'C4.1'], False),
    ('GND', ['C4.2', [100, 120]], False),
    # ---- 5 555 ASTABLE (package-ordered symbol: TRIG/OUT/RESET leave by name)
    ('GND', ['U3.1', [380, 245], [380, 275], [310, 275], [310, 180]], False),
    ('TMR_CAP', ['U3.2', [330, 235]], True),
    ('TMR_OUT', ['U3.3', [330, 225]], True),
    ('VSYS', ['U3.4', [330, 215]], True),
    ('VSYS', ['U3.8', [500, 245], [500, 340], [580, 340], [650, 340], 'C5.1'], False),
    ('VSYS', [[580, 340], 'R8.1'], False),
    ('TMR_DIS', ['R8.2', [580, 270], 'R9.1'], False),
    ('TMR_DIS', ['U3.7', [520, 235], [520, 270], [580, 270]], False),
    ('TMR_CAP', ['R9.2', [580, 210], 'C6.1'], False),
    ('TMR_CAP', ['U3.6', [540, 225], [540, 210], [580, 210]], True),
    ('TMR_CV', ['U3.5', [500, 215], 'C7.1'], False),
    ('GND', ['C7.2', [500, 140]], False),
    ('GND', ['C6.2', [580, 150]], False),
    ('GND', ['C5.2', [650, 270]], False),
    # ---- 6 BREATHING LED DRIVER
    ('TMR_OUT', ['R10.1', [730, 200]], True),
    ('BREATH', ['R10.2', [840, 200], 'R11.1'], False),
    ('BREATH', [[840, 200], 'C8.1'], False),
    ('GND', ['C8.2', [840, 130]], False),
    ('Q2_B', ['R11.2', 'Q2.1'], False),
    ('GND', ['Q2.2', [930, 160]], False),
    ('LED_K', ['Q2.3', 'D3.1'], False),
    ('LED_A', ['D3.2', 'R12.2'], False),
    ('VSYS', ['R12.1', [930, 355]], False),
]

SCH_FLAGS = [
    ('VBUS', (160, 650), 'up'), ('GND', (195, 555), 'down'), ('GND', (305, 540), 'down'),
    ('GND', (145, 425), 'down'),
    ('VBUS', (360, 680), 'up'), ('VBAT', (720, 660), 'up'), ('GND', (610, 455), 'down'),
    ('GND', (960, 600), 'down'), ('GND', (840, 600), 'down'), ('VBAT', (850, 470), 'up'),
    ('VBAT', (1015, 600), 'up'),
    ('VBAT', (200, 260), 'up'), ('VSYS', (60, 260), 'up'), ('GND', (100, 120), 'down'),
    ('GND', (310, 180), 'down'), ('VSYS', (500, 340), 'up'), ('GND', (500, 140), 'down'),
    ('GND', (580, 150), 'down'), ('GND', (650, 270), 'down'),
    ('GND', (840, 130), 'down'), ('GND', (930, 160), 'down'), ('VSYS', (930, 355), 'up'),
]

# Post-build text polish (applied by tools/sch_polish.py -> tools/sch_polish.gen.js).
# Only nets WITHOUT a power flag keep a wire name (one per connected group); the
# anchor of that name (left-bottom of the text, horizontal) is keyed by
# (net, first point of the wire). A labelled stub gets its name at the free
# end, so the text runs back along the stub instead of over the pin numbers.
SCH_LABEL_AT = {
    # 1 USB-C: VBUS from J1.B9 to C1 (the flag sits on the J1.A9 side)
    ('VBUS', 'J1.B9'): (144, 536),
    # 2 charger: LED anodes above their 10-unit links, CHRG/STDBY clear of U1's pin numbers
    ('D1_A', 'R4.2'): (421, 578), ('CHRG', 'D1.2'): (472, 572),
    ('D2_A', 'R5.2'): (421, 488), ('STDBY', 'D2.1'): (461, 505),
    # 3 protection
    ('DW_OC', 'U2.3'): (866, 572), ('DW_OD', 'U2.1'): (948, 572), ('DW_VM', 'U2.2'): (891, 588),
    ('DW_VCC', 'U2.5'): (923, 463),
    ('FET_D', 'Q1.1'): (845, 675), ('FET_D', 'Q1.8'): (995, 675), ('BAT_N', 'J2.2'): (1003, 495),
    # 5 555
    ('TMR_CAP', 'U3.2'): (330, 235), ('TMR_OUT', 'U3.3'): (330, 225), ('VSYS', 'U3.4'): (330, 215),
    ('TMR_DIS', 'U3.7'): (524, 272), ('TMR_CAP', 'U3.6'): (493, 227),
    # 6 LED driver: names left of the vertical LED string
    ('TMR_OUT', 'R10.1'): (730, 200), ('BREATH', 'R10.2'): (822, 203), ('Q2_B', 'R11.2'): (895, 209),
    ('LED_K', 'Q2.3'): (898, 227), ('LED_A', 'D3.2'): (898, 287),
}
# Component text rows: (x, y[, rotation]) moves a row, None hides it. Needed
# where the builder's default rows land on a body or a pin (asymmetric symbols)
# or cross a block frame.
SCH_ATTR = {
    'U1': {'Designator': (520, 654), 'Name': (536, 654)},
    'D1': {'Designator': (447, 582), 'Name': (444.5, 543)},
    'D2': {'Designator': (446, 490), 'Name': (444.5, 452)},
    'U2': {'Designator': (870, 528), 'Name': (870, 518)},
    'Q1': {'Name': (911, 693)},
    'J2': {'Name': (1097, 440, 90)},
    'SW1': {'Designator': (99.5, 274), 'Name': (120, 274)},
    'C5': {'Designator': (662, 314), 'Name': (681, 266, 90)},
    'Q2': {'Designator': (940, 205), 'Name': (940, 196)},
}

SCH_FRAMES = {
    '1': [30, 410, 330, 760], '2': [340, 410, 760, 760], '3': [770, 410, 1105, 760],
    '4': [30, 30, 250, 400], '5': [270, 30, 700, 400], '6': [710, 30, 1105, 400],
}

# =====================================================================
# PCB (mil, Y up, board (0,0)-(W,H), 2 layers; 1 = top, 2 = bottom)
# =====================================================================
BOARD = {'width': 1900, 'height': 1100, 'layers': 2}
PCB_RULES = {'clearance': 10, 'trackWidth': 8, 'edgeClearance': 12, 'minDrill': 12, 'minRing': 4, 'minAngle': 45}
PCB_PLACE = {
    # USB-C input (left edge, receptacle opening facing -X, flush with the edge)
    'J1': (190, 800, 270), 'R1': (360, 819.685, 0), 'R2': (480, 780.315, 0), 'C1': (560, 640, 270),
    # charger (VBUS reaches VCC between the EP and the pin row; CE over the top)
    'U1': (750, 810, 0), 'R3': (725, 610, 270), 'C2': (900, 885.13, 270),
    'R4': (395, 965, 0), 'D1': (520, 965, 180), 'R5': (395, 1035, 0), 'D2': (520, 1035, 180),
    # battery connector (top edge, mating face outward) + DW01A/FS8205A protection
    'J2': (1430, 905.16, 180), 'Q1': (1110, 790, 270), 'U2': (1110, 520, 180), 'R7': (1110, 655, 90),
    'C3': (1225, 420, 90), 'R6': (1330, 392.44, 180),
    # power switch (bottom edge, lever facing -Y) + VSYS bulk cap
    'SW1': (1390.63, 197, 0), 'C4': (1150, 260, 270),
    # 555 astable, U3 rotated so OUT faces the driver (left) and the timing parts sit right
    'U3': (600, 360, 270), 'R9': (800, 360, 270), 'R8': (800, 480, 270), 'C6': (800, 220, 270),
    'C7': (720, 195, 270), 'C5': (705, 500, 180),
    # breathing LED driver (left of U3)
    'R10': (395, 335, 180), 'R11': (270, 335, 180), 'C8': (333, 220, 270), 'Q2': (147.6, 291.64, 90),
    'D3': (147.6, 140, 270), 'R12': (250, 96.69, 180),
}
VIA = {'diameter': 24, 'drill': 12}
T = 1  # top
B = 2  # bottom
PCB_TRACKS = [   # (net, layer, width, points)
    # ---------------- USB-C: CC pull-downs, VBUS ring around the CC resistors, GND to shells
    ('CC1', T, 10, ['J1.A5', 'R1.1']),
    ('CC2', T, 10, ['J1.B5', 'R2.1']),
    ('GND', T, 12, ['R1.2', [420, 819.685]]),
    ('GND', T, 12, ['R2.2', [540, 780.315]]),
    ('VBUS', T, 16, ['J1.B9', [365.34, 859.835], [575, 859.835], [575, 740.155]]),
    ('VBUS', T, 16, ['J1.A9', [560, 740.155], [575, 740.155]]),
    ('VBUS', T, 16, [[560, 740.155], 'C1.1']),
    ('GND', T, 16, ['C1.2', [560, 560]]),
    ('GND', T, 20, ['J1.A12', [272.248, 640]]),      # A12 straight down into shell pad 2
    ('GND', T, 20, ['J1.B12', [272.248, 960]]),      # B12 straight up into shell pad 1
    # ---------------- charger
    ('VBUS', T, 12, [[575, 740.155], [825, 740.155], 'U1.4']),           # VCC, between EP and pin row
    ('VBUS', T, 12, [[575, 859.835], [575, 924.5], 'U1.8']),             # CE
    ('VBUS', T, 10, [[365.34, 859.835], 'R4.1', 'R5.1']),                # LED resistors
    ('D1_A', T, 10, ['R4.2', 'D1.1']),
    ('D2_A', T, 10, ['R5.2', 'D2.2']),
    ('CHRG', T, 10, ['U1.7', [725, 965], 'D1.2']),
    ('STDBY', T, 10, ['U1.6', [775, 1035], 'D2.1']),
    ('PROG', T, 10, ['U1.2', 'R3.1']),
    ('GND', T, 12, ['U1.1', [675, 645]]),
    ('GND', T, 12, ['U1.3', [775, 645]]),
    ('GND', T, 12, ['R3.2', [680, 580.34]]),
    ('GND', T, 16, ['C2.2', [900, 790], [930, 790]]),
    # ---------------- VBAT spine: U1.BAT -> C2 -> J2.1 -> R6 tap -> SW1.3
    ('VBAT', T, 20, ['U1.5', 'C2.1', [1469.37, 924.5], 'J2.1', [1469.37, 392.44], 'SW1.3']),
    ('VBAT', T, 10, [[1469.37, 392.44], 'R6.1']),
    # ---------------- protection
    ('BAT_N', T, 12, ['Q1.6', [1236, 790], 'Q1.7']),          # 12 mil: 11.8 mil to Q1.5/Q1.8
    ('BAT_N', T, 16, [[1236, 790], [1300, 790], 'J2.2']),
    ('BAT_N', T, 16, [[1300, 790], [1300, 460], [1225, 460], [1147.4, 460]]),   # C3.2, U2.6
    ('DW_VCC', T, 10, ['U2.5', [1110, 392.44], 'C3.1', 'R6.2']),
    ('DW_OC', T, 10, ['U2.3', [1072.6, 705], [984, 705], 'Q1.4']),
    ('DW_OD', T, 10, ['U2.1', [1147.4, 705], [1236, 705], 'Q1.5']),
    ('DW_VM', T, 10, ['U2.2', 'R7.1']),
    ('GND', T, 12, ['R7.2', [1110, 720]]),
    ('GND', T, 12, ['Q1.3', [984, 790], 'Q1.2']),             # 12 mil: 11.8 mil to Q1.4/Q1.1
    ('GND', T, 16, [[984, 790], [930, 790]]),
    ('FET_D', T, 12, ['Q1.1', 'Q1.8']),
    # ---------------- VSYS: SW1.2 -> C4 -> 555 cluster ring -> RESET, R12
    ('VSYS', T, 16, ['SW1.2', [1390.63, 320], [1150, 320], [860, 320]]),
    ('VSYS', T, 16, [[1150, 320], 'C4.1']),
    ('VSYS', T, 16, ['R8.1', [860, 509.66], [860, 320], [860, 40], [470, 40], [279.66, 40]]),
    ('VSYS', T, 16, ['U3.8', [740, 435], [740, 500], [740, 509.66], 'R8.1']),   # V+ -> C5.1 -> R8.1
    ('VSYS', T, 16, [[470, 285], [470, 40]]),                                    # RESET
    ('VSYS', T, 12, ['R12.1', [279.66, 40]]),
    ('GND', T, 12, ['C4.2', [1150, 170]]),
    # ---------------- 555 timing
    ('TMR_DIS', T, 10, ['U3.7', [800, 385]]),
    ('TMR_DIS', T, 10, ['R8.2', 'R9.1']),
    ('TMR_CAP', T, 10, ['U3.6', [800, 335]]),
    ('TMR_CAP', T, 10, ['R9.2', 'C6.1']),
    ('TMR_CAP', T, 10, ['U3.2', [600, 385], [600, 335], 'U3.6']),               # TRIG-TH under the body
    ('TMR_CV', T, 10, [[720, 285], 'C7.1']),
    ('GND', T, 12, ['U3.1', [497.64, 480]]),
    ('GND', T, 12, ['C5.2', [640, 500]]),
    ('GND', T, 12, ['C6.2', [800, 135]]),
    ('GND', T, 12, ['C7.2', [720, 135]]),
    # ---------------- breathing driver
    ('TMR_OUT', T, 10, ['U3.3', 'R10.1']),
    ('BREATH', T, 10, ['R10.2', [333, 335], 'R11.1']),
    ('BREATH', T, 10, [[333, 335], 'C8.1']),
    ('GND', T, 12, ['C8.2', [333, 135]]),
    ('Q2_B', T, 10, ['R11.2', 'Q2.1']),
    ('GND', T, 12, ['Q2.2', [60, 335]]),
    ('LED_K', T, 12, ['Q2.3', 'D3.1']),
    ('LED_A', T, 12, ['D3.2', 'R12.2']),
    # ---------------- bottom-layer GND skeleton (later merged into the bottom GND pour)
    ('GND', B, 20, ['J1.3', 'J1.2', [257.288, 600], [1110, 600]]),
    ('GND', B, 20, ['J1.4', 'J1.1']),
    ('GND', B, 20, ['J1.1', 'J1.2']),
    ('GND', B, 16, [[420, 819.685], [420, 600]]),
    ('GND', B, 16, [[540, 780.315], [540, 600]]),
    ('GND', B, 16, [[560, 560], [560, 600]]),
    ('GND', B, 16, [[675, 645], [675, 600]]),
    ('GND', B, 16, [[775, 645], [775, 600]]),
    ('GND', B, 16, [[680, 580.34], [680, 600]]),
    ('GND', B, 16, [[720, 830], [720, 790], [780, 790], [780, 830]]),
    ('GND', B, 16, [[720, 790], [720, 600]]),
    ('GND', B, 16, [[930, 790], [930, 600]]),
    ('GND', B, 16, [[1110, 720], [1110, 600]]),
    ('GND', B, 16, [[497.64, 480], [497.64, 600]]),
    ('GND', B, 16, [[640, 500], [640, 600]]),
    ('GND', B, 20, [[60, 600], [60, 335], [60, 135], [333, 135], [720, 135], [800, 135], [1150, 135], [1150, 170]]),
    ('GND', B, 20, [[60, 600], [107.678, 600], 'J1.3']),
    ('GND', B, 20, [[1150, 170], [1150, 600], [1110, 600]]),
]
PCB_VIAS = [     # (net, (x, y)) - GND stitching to the bottom layer
    ('GND', [420, 819.685]), ('GND', [540, 780.315]), ('GND', [560, 560]),
    ('GND', [675, 645]), ('GND', [775, 645]), ('GND', [680, 580.34]),
    ('GND', [720, 790]), ('GND', [780, 790]), ('GND', [720, 830]), ('GND', [780, 830]),   # U1 EP thermal
    ('GND', [930, 790]), ('GND', [1110, 720]), ('GND', [1150, 170]),
    ('GND', [497.64, 480]), ('GND', [640, 500]), ('GND', [800, 135]), ('GND', [720, 135]),
    ('GND', [333, 135]), ('GND', [60, 335]),
]

# Top-silk designators: ref -> (x, y[, rotation]); LEFT_BOTTOM anchor, 45 mil text.
# Not part of design.json (build.js leaves the texts where the client's import put
# them, rotated with their part); applied after the build by tools/silk_check.py ->
# tools/silk_fix.gen.js. All upright (rotation 0), next to their part, off pads/vias.
PCB_SILK = {
    # USB-C, charger, charge-status LEDs
    'J1': (110, 1010), 'R1': (330, 752), 'R2': (445, 712), 'C1': (465, 650),
    'U1': (625, 958), 'R3': (795, 590), 'C2': (945, 880),
    'R4': (370, 895), 'D1': (500, 895), 'R5': (285, 1025), 'D2': (590, 1022),
    # battery protection, battery connector, power switch
    'Q1': (1090, 880), 'J2': (1395, 660), 'U2': (1000, 505), 'R7': (1145, 640),
    'C3': (1200, 490), 'R6': (1305, 428), 'SW1': (1290, 300), 'C4': (1062, 243),
    # 555 timer, RC integrator, LED driver
    'U3': (565, 470), 'C5': (612, 528), 'R8': (840, 465), 'R9': (840, 345),
    'C6': (848, 205), 'C7': (635, 180), 'C8': (380, 205),
    'R10': (370, 372), 'R11': (240, 372), 'Q2': (110, 372), 'R12': (318, 82), 'D3': (45, 125),
}


# =====================================================================
def sch_pin(tok):
    ref, num = tok.split('.', 1)
    x, y, r = SCH_PLACE[ref]
    lx, ly = SYM[ref][num]
    dx, dy = rot(lx, ly, r)
    return [round(x + dx, 3), round(y + dy, 3)]


def pcb_pad(tok):
    ref, num = tok.split('.', 1)
    x, y, r = PCB_PLACE[ref]
    lx, ly = FP[ref][num]
    dx, dy = rot(lx, ly, r)
    return [round(x + dx, 3), round(y + dy, 3)]


def resolve(points, fn):
    return [fn(p) if isinstance(p, str) else [p[0], p[1]] for p in points]


def build():
    d = json.load(open(DESIGN, encoding='utf-8'))
    wires = []
    for net, pts, label in SCH_WIRES:
        w = {'net': net, 'points': resolve(pts, sch_pin)}
        if not label:
            w['label'] = False
        wires.append(w)
    d['sch'] = {
        'place': {k: list(v) for k, v in SCH_PLACE.items()},
        'wires': wires,
        'flags': [{'net': n, 'at': list(a), 'kind': k} for n, a, k in SCH_FLAGS],
        'frames': SCH_FRAMES,
    }
    d['board'] = BOARD
    d['pcb'] = {
        'mode': 'routed',
        'rules': PCB_RULES,
        'place': {k: list(v) for k, v in PCB_PLACE.items()},
        'tracks': [{'net': n, 'layer': l, 'width': w, 'points': resolve(p, pcb_pad)} for n, l, w, p in PCB_TRACKS],
        'vias': [{'net': n, 'at': list(resolve([a], pcb_pad)[0]), **VIA} for n, a in PCB_VIAS],
    }
    json.dump(d, open(DESIGN, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(f"design.json: {len(wires)} wires, {len(SCH_FLAGS)} flags, {len(PCB_PLACE)} footprints, "
          f"{len(PCB_TRACKS)} tracks, {len(PCB_VIAS)} vias")


if __name__ == '__main__':
    build()
