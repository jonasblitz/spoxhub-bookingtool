#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Radblitz Sharepics — erzeugt 3 quadratische Sharepics (1080x1080 PNG) aus
scripts/analytics/sharepic_data.json (von build.py geschrieben):
  sharepic-buchungen.png · sharepic-aw.png · sharepic-marken.png

Rendert als SVG -> PNG via rsvg-convert (kein Browser nötig, läuft im Server-Cron).

    python3 scripts/analytics/sharepics.py [OUT_DIR]
    OUT_DIR    Zielordner (Default: neben dem Skript). Auch via SHAREPIC_OUT.
    RSVG_BIN   Pfad zu rsvg-convert (Default: rsvg-convert).
"""
import os, sys, json, html, subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('SHAREPIC_OUT') or (sys.argv[1] if len(sys.argv) > 1 else HERE)
RSVG = os.environ.get('RSVG_BIN', 'rsvg-convert')
d = json.load(open(os.path.join(HERE, 'sharepic_data.json'), encoding='utf-8'))
os.makedirs(OUT, exist_ok=True)

FONT = 'DejaVu Sans, Arial, sans-serif'
W = 1080
PADX, PADR = 74, 1006          # linker Rand / rechte Kante
def esc(s): return html.escape(str(s), quote=True)

DEFS = f'''<defs>
 <radialGradient id="bg" cx="0.8" cy="0" r="1.15">
  <stop offset="0" stop-color="#7a1f86"/><stop offset="0.42" stop-color="#5a0064"/><stop offset="1" stop-color="#2a0030"/></radialGradient>
 <linearGradient id="lime" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e8ff00"/><stop offset="1" stop-color="#aeb800"/></linearGradient>
 <linearGradient id="peak" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#e8ff00"/></linearGradient>
 <linearGradient id="limeH" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#b9c400"/><stop offset="1" stop-color="#e8ff00"/></linearGradient>
 <linearGradient id="ebike" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#8a7d90"/><stop offset="1" stop-color="#c9a9d0"/></linearGradient>
 <pattern id="hatch" width="12" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
  <rect width="12" height="12" fill="#e8ff00"/><rect width="6" height="12" fill="#6e7800"/></pattern>
</defs>'''

BOLT = '<g transform="translate(196,66) scale(1.55)" fill="#e8ff00"><path d="M13 2 L5 13 L11 13 L10 22 L19 9 L13 9 Z"/></g>'

def frame(eyebrow, chart, legend, big_num=None, big_unit=None, sub_main='', sub_grey='', sub_size=30):
    big = ''
    yb = 178
    if big_num is not None:
        big = (f'<text x="{PADX}" y="308" font-family="{FONT}" font-weight="bold" font-size="150" fill="#e8ff00" letter-spacing="-3">{esc(big_num)}'
               + (f'<tspan font-size="60" fill="#ffffff" dx="6"> {esc(big_unit)}</tspan>' if big_unit else '') + '</text>')
        suby = 356
    else:
        suby = 210
    sub = ''
    if sub_main or sub_grey:
        sub = (f'<text x="{PADX}" y="{suby}" font-family="{FONT}" font-weight="bold" font-size="{sub_size}" fill="#ffffff">{esc(sub_main)}'
               + (f'<tspan fill="#c9a9d0" dx="11">{esc(sub_grey)}</tspan>' if sub_grey else '') + '</text>')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{W}" viewBox="0 0 {W} {W}">
{DEFS}
<rect width="{W}" height="{W}" fill="url(#bg)"/>
<text x="{PADX}" y="92" font-family="{FONT}" font-weight="bold" font-size="30" fill="#ffffff">Radblitz</text>{BOLT}
<text x="{PADR}" y="92" font-family="{FONT}" font-weight="bold" font-size="20" fill="#e6d6ea" text-anchor="end">Stand {esc(d["stand"])}</text>
<text x="{PADX}" y="{yb}" font-family="{FONT}" font-weight="bold" font-size="22" fill="#e8ff00" letter-spacing="4">{esc(eyebrow.upper())}</text>
{big}{sub}
{chart}
{legend}
</svg>'''

# Chart-Geometrie
BASE_Y, TOP_Y = 980, 440
CH = BASE_Y - TOP_Y - 40          # nutzbare Balkenhöhe (Platz für Labels)
CW = PADR - PADX

def vbars(items, scale, targets=None):
    """items: [(value, kind)] kind in normal|peak|cur ; targets: optional [t]"""
    n = len(items); g = 8
    bw = (CW - (n - 1) * g) / n
    fills = {'normal': 'url(#lime)', 'peak': 'url(#peak)', 'cur': 'url(#hatch)'}
    s = ''
    for i, (v, kind) in enumerate(items):
        x = PADX + i * (bw + g)
        h = v / scale * CH
        y = BASE_Y - h
        s += f'<rect x="{x:.1f}" y="{y:.1f}" width="{bw:.1f}" height="{h:.1f}" rx="5" fill="{fills[kind]}"/>'
        s += f'<text x="{x+bw/2:.1f}" y="{y-11:.1f}" font-family="{FONT}" font-weight="bold" font-size="19" fill="#fff" text-anchor="middle">{v}</text>'
        if targets is not None:
            ty = BASE_Y - targets[i] / scale * CH
            s += f'<line x1="{x-3:.1f}" y1="{ty:.1f}" x2="{x+bw+3:.1f}" y2="{ty:.1f}" stroke="#45e08a" stroke-width="4" stroke-dasharray="8 8"/>'
    return s

def legend(items, right='Mai → heute'):
    """items: list of (kind, label) ; kind in sol|hat|line"""
    x = PADX; y = 1018; s = ''
    for kind, label in items:
        if kind == 'line':
            s += f'<line x1="{x}" y1="{y-6}" x2="{x+26}" y2="{y-6}" stroke="#45e08a" stroke-width="4" stroke-dasharray="7 6"/>'
            tx = x + 34
        else:
            fill = 'url(#lime)' if kind == 'sol' else 'url(#hatch)'
            s += f'<rect x="{x}" y="{y-16}" width="22" height="16" rx="3" fill="{fill}"/>'
            tx = x + 30
        s += f'<text x="{tx}" y="{y}" font-family="{FONT}" font-weight="bold" font-size="20" fill="#c9a9d0">{esc(label)}</text>'
        x = tx + len(label) * 12 + 34
    s += f'<text x="{PADR}" y="{y}" font-family="{FONT}" font-weight="bold" font-size="20" fill="#c9a9d0" text-anchor="end">{esc(right)}</text>'
    return s

# ---------- A) Buchungen ----------
wk = d['wk_book']; cur = d['cur_ist']
mx = max([v for _, v in wk] + [cur, 1])
items = [(v, 'peak' if v == mx else 'normal') for _, v in wk] + [(cur, 'cur')]
svgA = frame('Buchungen · aktuelle Woche', vbars(items, mx / 0.93),
             legend([('sol', 'abgeschl. Woche'), ('hat', 'laufende Woche')]),
             big_num=cur, sub_main='Buchungen', sub_grey='diese Woche (bisher)')

# ---------- B) AW ----------
if d.get('wk_aw'):
    aw = d['wk_aw']; n = len(aw)
    scale = (int(max(max(a for _, a, _ in aw), max(t for _, _, t in aw)) // 100) + 1) * 100
    items = [(a, 'cur' if i == n - 1 else 'normal') for i, (_, a, _) in enumerate(aw)]
    tgts = [t for _, _, t in aw]
    tmin, tmax = min(tgts), max(tgts)
    svgB = frame('Abgerechnete Arbeitswerte', vbars(items, scale, tgts),
                 legend([('sol', 'Ist'), ('hat', 'laufend'), ('line', 'Ziel 45 AW/Tag·MA')]),
                 big_num=d['avg_aw'], big_unit='AW', sub_main='im Ø pro Woche',
                 sub_grey=f'· Ziel {tmin}–{tmax}')
else:
    svgB = None

# ---------- C) Top-10 Marken ----------
bm = d['brands'][:10]; bmax = max(b['pct'] for b in bm) or 1
rows = ''
rx0, rx1 = 404, PADR - 104          # rechte Reserve fürs %-Label
y = 476; step = (BASE_Y - 476) / max(1, len(bm) - 1) if len(bm) > 1 else 0
step = min(step, 56)
for i, b in enumerate(bm):
    cy = 476 + i * step
    fill = 'url(#ebike)' if b['tag'] == 'ebike' else 'url(#limeH)'
    w = b['pct'] / bmax * (rx1 - rx0)
    rows += f'<text x="{PADX}" y="{cy+9:.0f}" font-family="{FONT}" font-weight="bold" font-size="27" fill="#fff">{esc(b["name"])}</text>'
    rows += f'<rect x="{rx0}" y="{cy-15:.0f}" width="{rx1-rx0}" height="30" rx="15" fill="#ffffff" fill-opacity="0.10"/>'
    rows += f'<rect x="{rx0}" y="{cy-15:.0f}" width="{max(30,w):.0f}" height="30" rx="15" fill="{fill}"/>'
    pc = ('%.1f' % b['pct']).replace('.', ',')
    rows += f'<text x="{PADR}" y="{cy+9:.0f}" font-family="{FONT}" font-weight="bold" font-size="27" fill="#e8ff00" text-anchor="end">{pc} %</text>'
svgC = frame('Top-10 Marken · Anteil', rows, '',
             sub_main='Welche Räder gebucht werden', sub_grey='· Anteil an allen Buchungen', sub_size=30)

# ---------- Render SVG -> PNG ----------
def render(svg, name):
    svgp = os.path.join(OUT, name + '.svg')
    pngp = os.path.join(OUT, name + '.png')
    open(svgp, 'w', encoding='utf-8').write(svg)
    subprocess.run([RSVG, '-w', str(W), '-h', str(W), svgp, '-o', pngp], check=True)
    os.remove(svgp)
    return pngp

made = [render(svgA, 'sharepic-buchungen')]
if svgB: made.append(render(svgB, 'sharepic-aw'))
made.append(render(svgC, 'sharepic-marken'))
print('OK sharepics ->', OUT, '|', ', '.join(os.path.basename(p) for p in made), '| Stand', d['stand'])
