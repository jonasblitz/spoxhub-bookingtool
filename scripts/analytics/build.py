#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Radblitz Buchungsanalyse — eigenständiger Generator.

Zieht die aktuellen Buchungen aus Airtable und rendert scripts/analytics/analysis.html
(Design/Head aus template.head.html). Dynamisches "heute", korrekte Europe/Berlin-Zeit
(inkl. Sommer-/Winterzeit). Für den wöchentlichen Auto-Update-Lauf, der die Datei
anschließend als Artifact neu veröffentlicht.

    python3 scripts/analytics/build.py
"""
import os, sys, json, re, unicodedata, urllib.parse, urllib.request
from datetime import datetime, timedelta, date
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
BOOKINGTOOL = os.path.abspath(os.path.join(HERE, '..', '..'))

# ---- .env laden (bookingTool/.env) ----
env = {}
with open(os.path.join(BOOKINGTOOL, '.env'), encoding='utf-8') as fh:
    for l in fh:
        l = l.strip()
        if '=' in l and not l.startswith('#'):
            k, v = l.split('=', 1); env[k] = v.strip().strip('"').strip("'")
TOKEN = env['AIRTABLE_TOKEN']; BASE = env['AIRTABLE_BASE_ID']
BOOKINGS_TBL = env.get('AIRTABLE_BOOKINGS_TABLE', 'tblBCSPlZuPYVUK18')

def fetch(tbl, fields):
    recs = []; offset = None; p = 0
    while True:
        q = [('pageSize', '100')] + [('fields[]', f) for f in fields]
        if offset: q.append(('offset', offset))
        url = f'https://api.airtable.com/v0/{BASE}/{tbl}?' + urllib.parse.urlencode(q)
        req = urllib.request.Request(url, headers={'Authorization': f'Bearer {TOKEN}'})
        d = json.load(urllib.request.urlopen(req, timeout=30))
        recs += d['records']; offset = d.get('offset'); p += 1
        if not offset or p > 80: break
    return recs

def one(v):
    return (v[0] if isinstance(v, list) and v else (v if isinstance(v, str) else '')) or ''

bk = fetch(BOOKINGS_TBL, ['CreatedAt', 'Status', 'Marke (from Bike)', 'Modell (from Bike)'])
rows = [{'CreatedAt': r['fields'].get('CreatedAt'),
         'Status': r['fields'].get('Status'),
         'marke': one(r['fields'].get('Marke (from Bike)')).strip(),
         'modell': one(r['fields'].get('Modell (from Bike)')).strip()} for r in bk]
conf = [r for r in rows if r['Status'] == 'confirmed' and r['CreatedAt']]
T = len(conf)
cancelled = sum(1 for r in rows if r['Status'] == 'cancelled')

# ---- Europe/Berlin (mit DST) ----
def _last_sunday(y, m):
    d = date(y, m, 31)
    while d.weekday() != 6: d -= timedelta(days=1)
    return d
def _berlin_offset(dt_utc):
    y = dt_utc.year
    start = datetime(y, 3, _last_sunday(y, 3).day, 1, 0)   # 01:00 UTC
    end = datetime(y, 10, _last_sunday(y, 10).day, 1, 0)
    return 2 if start <= dt_utc < end else 1
def berlin(iso):
    dt = datetime.fromisoformat(iso.rstrip('Z'))
    return dt + timedelta(hours=_berlin_offset(dt))

# ---- Cargobike-Heuristik ----
def norm(s):
    s = (s or '').lower()
    s = ''.join(c for c in unicodedata.normalize('NFKD', s) if not unicodedata.combining(c))
    return re.sub(r'\s+', ' ', s).strip()
CARGO_BRANDS = ['urban arrow', 'bakfiet', 'bafiet', 'balfiet', 'babbo', 'babble', 'muli', 'chike', 'bullitt',
  'winther', 'butcher', 'ca go', 'cago', 'ca-go', 'lovens', 'black iron horse', 'larry', 'yuba', 'douze',
  'nihola', 'christiania', 'carqon', 'triobike', 'omnium', 'amladycler', 'bimas', 'tern', 'radkutsche', 'urabn', 'johansson']
CARGO_KW = ['cargo', 'bakfiet', 'longtail', 'long tail', 'longjohn', 'long john', 'packster', 'load', 'load4', 'load 4', 'load75',
  'transporter', 'multicharger', 'multitinker', ' gsd', 'hsd', ' trike', 'dreirad', 'dreiräd', '3rad', '3-rad', 'lasten',
  'kangaroo', 'dolly', 'workman', 'longstep', 'long cargo', 'long classic', 'long cruiser', 'e-dog', 'e dog', ' long',
  'fs200', 'fs 200', ' mk1', ' mk ', 'pony', 'tender', 'e-cargo', 'ecargo', 'v-frame', 'r500e']
def is_cargo(marke, modell):
    b = norm(marke); both = norm(marke) + ' ' + norm(modell)
    if any(k in b for k in CARGO_BRANDS): return True
    if any(k in both for k in CARGO_KW): return True
    return False

# ---- Aggregation ----
WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']
WD_FULL = {'Mo': 'Montag', 'Di': 'Dienstag', 'Mi': 'Mittwoch', 'Do': 'Donnerstag', 'Fr': 'Freitag', 'Sa': 'Samstag', 'So': 'Sonntag'}
hours = [0] * 24
wdc = Counter()
hist_wd = Counter(); hist_hr = [0] * 24   # Wochentags-/Tagesprofil (nur abgeschlossene Wochen) für Hochrechnung
alldates = []
START = date(2026, 5, 4)               # 1. Montag im Mai 2026 (Anker)
TODAY = date.today()
CURWK = TODAY - timedelta(days=TODAY.weekday())
vol = {}; cargo = {}
cargo_total = 0; empty = 0
for r in conf:
    dt = berlin(r['CreatedAt']); dd = dt.date()
    hours[dt.hour] += 1
    wdc[dt.weekday()] += 1
    alldates.append(dd)
    cg = is_cargo(r['marke'], r['modell']); cargo_total += cg
    if not (r['marke'] or r['modell']): empty += 1
    if dd >= date(2026, 5, 1):
        w = dd - timedelta(days=dd.weekday())
        if w < START: w = START
        vol[w] = vol.get(w, 0) + 1
        c = cargo.setdefault(w, [0, 0]); c[0] += 1; c[1] += cg
        if w < CURWK:                      # nur abgeschlossene Wochen ins Profil
            hist_wd[dd.weekday()] += 1; hist_hr[dt.hour] += 1
weeks = []; w = START
while w <= CURWK:
    tot, cg = cargo.get(w, [0, 0]); weeks.append([w.isoformat(), tot, cg]); w += timedelta(days=7)
week_total = sum(t for _, t, _ in weeks)
full = [t for _, t, _ in weeks[:-1]] or [0]
avg_week = round(sum(full) / len(full)) if full else 0
peak_i = max(range(len(weeks)), key=lambda k: weeks[k][1])
peak_iso, peak_val = weeks[peak_i][0], weeks[peak_i][1]

# --- Hochrechnung laufende Woche (Buchungseingang): Mo→jetzt / erwarteter Wochenanteil ---
# Basis: Wochentags-Profil (Buchungen je Wochentag) × Tagesverlauf-Profil (Buchungen je Stunde),
# beide aus abgeschlossenen Wochen. F = Anteil der Wochen-Buchungen, der bis "jetzt" typ. eingeht.
_tw = sum(hist_wd.values()) or 1
_th = sum(hist_hr) or 1
wshare = [hist_wd.get(d, 0) / _tw for d in range(7)]
hshare = [hist_hr[h] / _th for h in range(24)]
_nu = datetime.utcnow()
_nowb = _nu + timedelta(hours=_berlin_offset(_nu))
_nwd, _nhr, _nmin = _nowb.weekday(), _nowb.hour, _nowb.minute
_dayfrac = sum(hshare[:_nhr]) + hshare[_nhr] * (_nmin / 60.0)
_F = sum(wshare[:_nwd]) + wshare[_nwd] * _dayfrac
cur_actual = weeks[-1][1]
cur_is_extrap = _F >= 0.06 and cur_actual > 0
cur_extrap = round(cur_actual / _F) if cur_is_extrap else cur_actual
weekday = [[WD[i], wdc.get(i, 0)] for i in range(7)]
segs = {'Nacht 0–6': 0, 'Morgen 6–9': 0, 'Vormittag 9–12': 0, 'Mittag 12–14': 0, 'Nachmittag 14–18': 0, 'Abend 18–24': 0}
for h, c in enumerate(hours):
    if h < 6: segs['Nacht 0–6'] += c
    elif h < 9: segs['Morgen 6–9'] += c
    elif h < 12: segs['Vormittag 9–12'] += c
    elif h < 14: segs['Mittag 12–14'] += c
    elif h < 18: segs['Nachmittag 14–18'] += c
    else: segs['Abend 18–24'] += c

# ---- Top-10 Marken ----
ALIAS = {'riese und muller': 'Riese & Müller', 'riese & muller': 'Riese & Müller', 'riese&muller': 'Riese & Müller',
         'r&m': 'Riese & Müller', 'r & m': 'Riese & Müller'}
def bkey(marke):
    n = norm(marke); return ALIAS.get(n, n)
groups = defaultdict(list)
for r in conf:
    mk = r['marke']
    if not mk or not mk.strip(): continue
    groups[bkey(mk)].append((mk.strip(), is_cargo(mk, r['modell'])))
brands = []
for k, items in groups.items():
    disp = k if k in ALIAS.values() else Counter(o for o, _ in items).most_common(1)[0][0]
    cg = sum(1 for _, c in items if c)
    brands.append({'brand': disp, 'count': len(items), 'cargo': cg})
brands.sort(key=lambda x: -x['count'])
def tag(b):
    r = b['cargo'] / b['count']
    return 'cargo' if r >= 0.6 else ('ebike' if r <= 0.4 else 'mixed')
top = [{**b, 'pct': b['count'] / T * 100, 'tag': tag(b)} for b in brands[:10]]
rest = T - sum(b['count'] for b in top)
distinct = len(brands)

# ======================= RENDER =======================
def pct(n): return f"{n / T * 100:.1f}"
def dm(iso): _, m, dd = iso.split('-'); return f"{dd}.{m}."
def de_(iso): y, m, dd = iso.split('-'); return f"{dd}.{m}.{y}"
def comma(x): return f"{x:.1f}".replace('.', ',')

dmin = min(alldates).isoformat(); dmax = max(alldates).isoformat()
hmax = max(hours); hpeak = hours.index(hmax)
wdmax = max(c for _, c in weekday); wpeak = max(range(7), key=lambda k: weekday[k][1])
peak_wd_name = WD_FULL[weekday[wpeak][0]]
werktags = sum(c for n, c in weekday if n not in ('Sa', 'So'))
wend = T - werktags; wpct = round(werktags / T * 100); wepct = 100 - wpct
segmax = max(segs.values())
overall = cargo_total / T * 100; andere = T - cargo_total
share_pcts = [cg / tot * 100 for _, tot, cg in weeks if tot]
cmin, cmax = (round(min(share_pcts)), round(max(share_pcts))) if share_pcts else (0, 0)
top10pct = sum(b['count'] for b in top) / T * 100
rest_pct = rest / T * 100

# --- Balken/Achsen ---
_last = len(weeks) - 1
wmax = max([t for _, t, _ in weeks[:-1]] + [cur_extrap]) or 1
trend_bars = ''; trend_axis = ''; _pm = None
for k, (iso, tot, cg) in enumerate(weeks):
    last = k == _last
    disp = cur_extrap if last else tot
    cls = 'col cur' if last else ('col peak' if k == peak_i else 'col')
    if last and cur_is_extrap:
        title = f"Woche ab {dm(iso)} — Hochrechnung ~{cur_extrap} (Ist bisher {cur_actual})"
        realpct = (cur_actual / cur_extrap * 100) if cur_extrap else 0
        inner = f'<div class="real" style="height:{realpct:.1f}%"><span class="rval">{cur_actual}</span></div>'
        trend_bars += f'<div class="col cur"><div class="bar" style="--h:{cur_extrap / wmax * 100:.1f}%" title="{title}"><span class="val">~{cur_extrap}</span>{inner}</div></div>'
    else:
        title = f"Woche ab {dm(iso)} — {disp} Buchungen"
        trend_bars += f'<div class="{cls}"><div class="bar" style="--h:{disp / wmax * 100:.1f}%" title="{title}"><span class="val">{disp or ""}</span></div></div>'
    mm = iso.split('-')[1]; th = ' h' if mm != _pm else ''; _pm = mm
    trend_axis += f'<div class="t{th}">{dm(iso)}</div>'
tg = [g for g in [0, 10, 20, 30, 40, 50, 60, 70] if g <= wmax + 4]
trend_glines = ''.join(f'<div class="gridline" style="bottom:{g / wmax * 100:.1f}%"><span class="gl">{g}</span></div>' for g in tg)

hour_bars = ''
for h in range(24):
    c = hours[h]; cls = 'col peak' if h == hpeak else 'col'
    hour_bars += f'<div class="{cls}"><div class="bar" style="--h:{c / hmax * 100:.1f}%" title="{h:02d}:00–{h + 1:02d}:00 Uhr — {c} Buchungen ({pct(c)}%)"><span class="val">{c or ""}</span></div></div>'
hour_axis = ''.join(f'<div class="t{(" h" if h in (0, 6, 12, 18) else "")}">{h:02d}</div>' for h in range(24))
hour_glines = ''.join(f'<div class="gridline" style="bottom:{g / hmax * 100:.1f}%"><span class="gl">{g}</span></div>' for g in [g for g in [0, 10, 20, 30, 40, 50, 60] if g <= hmax])

wk_bars = ''
for k, (name, c) in enumerate(weekday):
    cls = 'col' + (' peak' if k == wpeak else '') + (' we' if name in ('Sa', 'So') else '')
    wk_bars += f'<div class="{cls}"><div class="bar" style="--h:{c / wdmax * 100:.1f}%" title="{name} — {c} Buchungen ({pct(c)}%)"><span class="val big">{c}</span></div><div class="wlab">{name}</div></div>'
wk_glines = ''.join(f'<div class="gridline" style="bottom:{g / wdmax * 100:.1f}%"><span class="gl">{g}</span></div>' for g in [g for g in [0, 20, 40, 60, 80, 100, 120] if g <= wdmax])

buckets = ''.join(f'<div class="bk"><div class="p">{round(v / T * 100)}%</div><div class="l">{k} Uhr · {v}</div><div class="meter" style="--w:{round(v / segmax * 100)}%"></div></div>' for k, v in segs.items())

share_bars = ''; share_axis = ''; _pm = None
for k, (iso, tot, cg) in enumerate(weeks):
    p = (cg / tot * 100) if tot else 0
    cls = 'col cur' if k == len(weeks) - 1 else 'col'
    share_bars += f'<div class="{cls}"><div class="bar" style="--h:{p:.1f}%" title="Woche ab {dm(iso)} — {cg} von {tot} Cargobike ({p:.0f}%)"><span class="val">{(str(round(p)) + "%") if tot else ""}</span></div></div>'
    mm = iso.split('-')[1]; th = ' h' if mm != _pm else ''; _pm = mm
    share_axis += f'<div class="t{th}">{dm(iso)}</div>'
share_glines = ''.join(f'<div class="gridline" style="bottom:{g}%"><span class="gl">{g}%</span></div>' for g in [0, 25, 50, 75, 100])
avgline = f'<div class="avgline" style="bottom:{overall:.1f}%"><span class="gl">Ø {overall:.0f}%</span></div>'

TAGLBL = {'cargo': 'Cargo', 'mixed': 'gemischt', 'ebike': 'E-Bike'}
brand_rows = ''
for b in top:
    brand_rows += (f'<div class="brow"><div class="bn"><span>{b["brand"]}</span>'
        f'<i class="tag {b["tag"]}">{TAGLBL[b["tag"]]}</i></div>'
        f'<div class="track"><div class="fill {b["tag"]}" style="--w:{b["pct"]:.1f}%"></div></div>'
        f'<div class="num"><b>{comma(b["pct"])} %</b> · {b["count"]}</div></div>')
brand_rows += (f'<div class="brow"><div class="bn"><span style="color:var(--ink-faint)">Rest · andere Marken &amp; o. A.</span></div>'
    f'<div class="track"><div class="fill rest" style="--w:{rest_pct:.1f}%"></div></div>'
    f'<div class="num">{comma(rest_pct)} % · {rest}</div></div>')

# ---- Auftragswerte (Rechnungswert & AW) aus optionaler CSV ----
import csv as _csv, statistics as _stat
CSV_PATH = os.environ.get('AUFTRAEGE_CSV') or os.path.join(HERE, 'auftraege.csv')
money_cards = ''
money_kpis = ''
if os.path.exists(CSV_PATH):
    def _num(s):
        s = (s or '').strip().replace(',', '.')
        try: return float(s) if s != '' else None
        except ValueError: return None
    def _pd(s):
        p = (s or '').strip().replace('-', '.').split('.')
        try: return date(int(p[2]), int(p[1]), int(p[0])) if len(p) == 3 else None
        except (ValueError, IndexError): return None
    mweeks = [date.fromisoformat(w[0]) for w in weeks]   # Montags-Daten der betrachteten Wochen
    NW = len(mweeks)
    wkset = set(mweeks)
    magg = {w: {'rw': [], 'aw': 0.0} for w in mweeks}
    c_out = 0; c_dmax = None
    with open(CSV_PATH, encoding='utf-8-sig', newline='') as fh:
        for r in _csv.reader(fh):
            if len(r) < 4: continue
            dt = _pd(r[1])
            if not dt: continue
            wk = dt - timedelta(days=dt.weekday())
            if wk not in wkset: c_out += 1; continue
            c_dmax = dt if (c_dmax is None or dt > c_dmax) else c_dmax
            aw = _num(r[2]); rw = _num(r[3])
            if aw is not None: magg[wk]['aw'] += aw
            if rw is not None: magg[wk]['rw'].append(rw)
    allrw = [v for w in mweeks for v in magg[w]['rw']]
    if allrw:
        m_mean = [(sum(magg[w]['rw']) / len(magg[w]['rw'])) if magg[w]['rw'] else 0 for w in mweeks]
        m_med = [_stat.median(magg[w]['rw']) if magg[w]['rw'] else 0 for w in mweeks]
        m_aw = [magg[w]['aw'] for w in mweeks]
        allmean = round(sum(allrw) / len(allrw)); allmed = round(_stat.median(allrw))
        sum_rw_m = round(sum(allrw)); sum_aw_m = round(sum(m_aw)); avg_aw_wk = round(sum(m_aw) / NW)
        n_rw = len(allrw)
        csv_stand = c_dmax.strftime('%d.%m.%Y') if c_dmax else '—'
        # --- SVG-Liniendiagramm: Ø + Median Rechnungswert ---
        Wd, L, Rr, TOPM, BOT = 760, 40, 748, 12, 168
        ymax = max(100, ((int(max(max(m_mean), max(m_med)) // 100)) + 1) * 100)
        def _X(i): return L + i * (Rr - L) / (NW - 1)
        def _Y(v): return BOT - (v / ymax) * (BOT - TOPM)
        def _poly(vals): return ' '.join(f'{_X(i):.1f},{_Y(v):.1f}' for i, v in enumerate(vals))
        _gl = ''
        for g in range(0, ymax + 1, 100):
            y = _Y(g); _gl += f'<line x1="{L}" y1="{y:.1f}" x2="{Rr}" y2="{y:.1f}" class="grid"/><text x="{L-6}" y="{y+3:.1f}" class="yl" text-anchor="end">{g}</text>'
        _dots = ''
        for i, v in enumerate(m_mean):
            cls = 'dot cur' if i == NW - 1 else 'dot'
            _dots += f'<circle cx="{_X(i):.1f}" cy="{_Y(v):.1f}" r="3" class="{cls}"/><text x="{_X(i):.1f}" y="{_Y(v)-7:.1f}" class="pl" text-anchor="middle">{round(v)}</text>'
        _xl = ''; _pm = None
        for i, w in enumerate(mweeks):
            iso = w.isoformat(); mm = iso.split('-')[1]; strong = mm != _pm; _pm = mm
            _xl += f'<text x="{_X(i):.1f}" y="{BOT+16}" class="xl{" s" if strong else ""}" text-anchor="middle">{dm(iso)}</text>'
        svg_m = (f'<svg viewBox="0 0 {Wd} 210" width="100%" preserveAspectRatio="xMidYMid meet" role="img">'
                 f'{_gl}<polyline points="{_poly(m_med)}" class="line med"/>'
                 f'<polyline points="{_poly(m_mean)}" class="line"/>{_dots}{_xl}</svg>')
        # --- AW-Balken + Ziel-Referenzlinie (Ziel = 45 AW/Tag/MA, Mo–Fr) ---
        TGT_PER_DAY = float(os.environ.get('TARGET_AW_PER_DAY', 45))
        TGT_DAYS = int(os.environ.get('TARGET_WORKDAYS', 5))
        EMP_BY_MONTH = {6: 3, 7: 3}   # Jun/Jul 2026: 3 MA; sonst 4 (Jan–Mai & ab Aug)
        targets = [EMP_BY_MONTH.get(w.month, 4) * TGT_PER_DAY * TGT_DAYS for w in mweeks]
        awmax = max(m_aw) or 1
        awscale = (int(max(awmax, max(targets)) // 100) + 1) * 100
        tgt_min, tgt_max = int(min(targets)), int(max(targets))
        aw_bars = ''; aw_axis = ''; _pm = None
        for i, w in enumerate(mweeks):
            v = m_aw[i]; cls = 'col cur' if i == NW - 1 else 'col'
            iso = w.isoformat(); tp = targets[i] / awscale * 100
            aw_bars += (f'<div class="{cls}"><div class="bar" style="--h:{v/awscale*100:.1f}%" title="Woche ab {dm(iso)} — {v:.1f} AW · Ziel {int(targets[i])}"><span class="val">{round(v)}</span></div>'
                        f'<div class="tgt" style="bottom:{tp:.1f}%"></div></div>')
            mm = iso.split('-')[1]; th = ' h' if mm != _pm else ''; _pm = mm
            aw_axis += f'<div class="t{th}">{dm(iso)}</div>'
        aw_gl = ''.join(f'<div class="gridline" style="bottom:{g/awscale*100:.1f}%"><span class="gl">{g}</span></div>' for g in range(0, int(awscale) + 1, 200))
        aw_reach = round(sum(m_aw) / sum(targets) * 100)  # Zielerreichung %
        money_kpis = (f'<div class="kpi hl"><div class="n">{allmean}<span class="u">€</span></div><div class="k">Ø Rechnungswert / Auftrag</div></div>'
            f'<div class="kpi"><div class="n">{allmed}<span class="u">€</span></div><div class="k">Median (typischer Auftrag)</div></div>')
        money_cards = f'''
  <div class="card">
    <h2>Ø Rechnungswert je Woche</h2>
    <p class="note">Mittlerer &amp; typischer (Median) Rechnungswert pro Auftrag · aus der Auftragsliste (Stand {csv_stand})</p>
    <div class="legend">
      <span><i class="sw ln"></i> Ø Rechnungswert</span>
      <span><i class="sw lnmed"></i> Median</span>
      <span><i class="sw p"></i> laufende Woche</span>
    </div>
    <div class="lwrap"><div class="lchart">{svg_m}</div></div>
  </div>

  <div class="card">
    <h2>Abgerechnete Arbeitswerte (AW) je Woche</h2>
    <p class="note">Ist vs. Ziel · Ø {avg_aw_wk} AW/Woche · Ziel <b>45 AW/Tag·MA</b> (Mo–Fr) = {tgt_min}–{tgt_max} AW/Woche · Zielerreichung ~{aw_reach}%</p>
    <div class="legend">
      <span><i class="sw b"></i> Ist (abgerechnet)</span>
      <span><i class="sw tgt"></i> Ziel (45 AW/Tag·MA)</span>
      <span><i class="sw c"></i> laufende Woche</span>
    </div>
    <div class="chart-scroll">
      <div class="chart awc">
        {aw_gl}
        <div class="bars">{aw_bars}</div>
      </div>
      <div class="xaxis">{aw_axis}</div>
      <div class="xlab">Kalenderwoche (Beginn Montag) · Ziel: Jun/Jul 3 MA → {min(targets):.0f}, sonst 4 MA → {max(targets):.0f} AW/Woche</div>
    </div>
  </div>
'''

stand = TODAY.strftime('%d.%m.%Y')
MONEY_CSS = """
  .chart.awc{min-width:660px;height:210px}
  .lwrap{overflow-x:auto;margin-top:16px}
  .lchart{min-width:660px}
  .lchart svg{display:block}
  .lchart .grid{stroke:var(--line);stroke-width:1}
  .lchart .yl{fill:var(--ink-faint);font-size:10px}
  .lchart .xl{fill:var(--ink-faint);font-size:9.5px}
  .lchart .xl.s{fill:var(--ink-soft);font-weight:700}
  .lchart .line{fill:none;stroke:var(--brand-2);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
  .lchart .line.med{stroke:var(--ink-faint);stroke-width:2;stroke-dasharray:5 4;opacity:.85}
  .lchart .dot{fill:var(--brand-2);stroke:var(--surface);stroke-width:1.5}
  .lchart .dot.cur{fill:var(--accent);stroke:var(--brand-2)}
  .lchart .pl{fill:var(--ink-soft);font-size:9.5px;font-weight:600}
  .sw.ln{height:0;border-top:3px solid var(--brand-2);border-radius:0}
  .sw.lnmed{height:0;border-top:2px dashed var(--ink-faint);border-radius:0}
  .chart.awc .col{position:relative}
  .chart.awc .tgt{position:absolute;left:-2px;right:-2px;height:0;border-top:2px dashed #2e9d54;z-index:3}
  .sw.tgt{height:0;border-top:2px dashed #2e9d54;border-radius:0}
  .col.cur .bar .real{position:absolute;left:0;right:0;bottom:0;background:linear-gradient(180deg,var(--bar-grad-a),var(--bar-grad-b));border-radius:0 0 2px 2px}
  .col.cur .bar .rval{position:absolute;bottom:2px;left:0;right:0;text-align:center;font-size:9px;font-weight:700;color:#fff;font-variant-numeric:tabular-nums}
</style>"""
head = open(os.path.join(HERE, 'template.head.html'), encoding='utf-8').read().replace('</style>', MONEY_CSS)

body = f'''
<div class="wrap">
  <div class="eyebrow"><span class="bolt">⚡</span> Radblitz · Buchungsanalyse</div>
  <h1>Wann buchen Kund:innen online?</h1>
  <p class="sub">Verlauf und Verteilung des <b>Buchungseingangs</b> — wann Buchungen tatsächlich abgeschlossen wurden (Feld <code>CreatedAt</code>, Hamburger Lokalzeit). <b>{T} bestätigte Buchungen</b>, Eingang {de_(dmin)} – {de_(dmax)}. <b>Stand: {stand}</b> (wöchentlich aktualisiert).</p>

  <div class="kpis">
    <div class="kpi hl"><div class="n">~{avg_week}</div><div class="k">Buchungen / Woche (Ø)</div></div>
    <div class="kpi hl"><div class="n">{overall:.0f}<span class="u">%</span></div><div class="k">Cargobike-Anteil</div></div>
    <div class="kpi"><div class="n">{hpeak}–{hpeak + 1}<span class="u">Uhr</span></div><div class="k">stärkste Buchungsstunde</div></div>
    <div class="kpi"><div class="n">{peak_wd_name}</div><div class="k">stärkster Wochentag</div></div>
    {money_kpis}
  </div>

  <div class="card">
    <h2>Buchungseingang über die Zeit · Mai 2026 – heute</h2>
    <p class="note">Abgeschlossene Buchungen je Kalenderwoche (Mo–So) · laufende Woche <b>hochgerechnet</b> aus Wochentags- &amp; Tagesverlauf</p>
    <div class="legend">
      <span><i class="sw b"></i> Buchungen/Woche</span>
      <span><i class="sw p"></i> stärkste Woche ({peak_val})</span>
      <span><i class="sw c"></i> laufende Woche · Hochrechnung{(" ~" + str(cur_extrap) + " (Ist " + str(cur_actual) + ")") if cur_is_extrap else ""}</span>
    </div>
    <div class="chart-scroll">
      <div class="chart trend">
        {trend_glines}
        <div class="bars">{trend_bars}</div>
      </div>
      <div class="xaxis">{trend_axis}</div>
      <div class="xlab">Kalenderwoche (Beginn Montag)</div>
    </div>
  </div>

  <div class="card">
    <h2>Cargobike-Anteil über die Zeit · Mai 2026 – heute</h2>
    <p class="note">Anteil Cargobikes je Woche — heuristisch aus <b>Marke &amp; Modell</b> abgeleitet</p>
    <div class="legend">
      <span><i class="sw b"></i> Cargobike-Anteil</span>
      <span><i class="sw avg"></i> Ø-Anteil ({overall:.0f}%)</span>
      <span><i class="sw c"></i> laufende Woche</span>
    </div>
    <div class="chart-scroll">
      <div class="chart share">
        {share_glines}
        {avgline}
        <div class="bars">{share_bars}</div>
      </div>
      <div class="xaxis">{share_axis}</div>
      <div class="xlab">Kalenderwoche (Beginn Montag)</div>
    </div>
    <div class="split">
      <div class="wd" style="flex:{round(overall)}"><b>{overall:.0f} %</b><small>Cargobike · {cargo_total}</small></div>
      <div class="we" style="flex:{100 - round(overall)}"><b>{100 - overall:.0f} %</b><small>andere · {andere}</small></div>
    </div>
  </div>

  {money_cards}

  <div class="card">
    <h2>Top-10 Marken · Anteil an allen Buchungen</h2>
    <p class="note">Die 10 häufigsten Fahrrad-Marken von {distinct} insgesamt · Balkenfarbe = Fahrzeugtyp (Cargo-Mehrheit je Marke)</p>
    <div class="legend">
      <span><i class="sw cg"></i> überwiegend Cargo</span>
      <span><i class="sw mx"></i> gemischt</span>
      <span><i class="sw eb"></i> überwiegend E-Bike</span>
    </div>
    <div class="brandlist">{brand_rows}</div>
    <p class="note" style="margin-top:14px">Top-10 decken <b>{top10pct:.0f}%</b> aller Buchungen ab · {empty} Buchungen ohne Marken-Angabe (im „Rest" enthalten).</p>
  </div>

  <div class="card">
    <h2>Über den Tag — nach Uhrzeit</h2>
    <p class="note">Anzahl abgeschlossener Buchungen je Stunde · stärkste Stunde hervorgehoben</p>
    <div class="legend">
      <span><i class="sw b"></i> Buchungen/Stunde</span>
      <span><i class="sw p"></i> Peak ({hpeak} Uhr · {hmax})</span>
    </div>
    <div class="chart-scroll">
      <div class="chart hour">
        {hour_glines}
        <div class="bars">{hour_bars}</div>
      </div>
      <div class="xaxis">{hour_axis}</div>
      <div class="xlab">Uhrzeit der Buchung</div>
    </div>
  </div>

  <div class="card">
    <h2>Über die Woche — nach Wochentag</h2>
    <p class="note">Summe über den gesamten Zeitraum · Wochenende schraffiert</p>
    <div class="legend">
      <span><i class="sw p"></i> stärkster Tag</span>
      <span><i class="sw b"></i> Werktag</span>
      <span><i class="sw w"></i> Wochenende</span>
    </div>
    <div class="chart-scroll week-wrap">
      <div class="chart week">
        {wk_glines}
        <div class="bars week">{wk_bars}</div>
      </div>
    </div>
    <div class="split">
      <div class="wd"><b>{wpct} %</b><small>Werktags (Mo–Fr) · {werktags}</small></div>
      <div class="we"><b>{wepct} %</b><small>Wochenende · {wend}</small></div>
    </div>
  </div>

  <div class="card">
    <h2>Tagesabschnitte</h2>
    <p class="note">Anteil der Buchungen je Zeitfenster</p>
    <div class="buckets">{buckets}</div>
  </div>

  <div class="insight">
    <span class="ic">⚡</span>
    <p><b>Cargo-lastiges Geschäft, stabiler Eingang:</b> <b>{overall:.0f}% der Buchungen sind Cargobikes</b> (wöchentlich meist {cmin}–{cmax}%). Buchungseingang im Schnitt <b>~{avg_week}/Woche</b>, stärkste Woche ab <b>{dm(peak_iso)}</b> ({peak_val}). Im Tagesverlauf Peak <b>{hpeak}–{hpeak + 1} Uhr</b>; <b>{wpct}%</b> werktags, {peak_wd_name.lower()} am stärksten.</p>
  </div>

  <footer>
    <span><b>Datenquelle:</b> Airtable-Buchungstabelle · Feld <code>CreatedAt</code> (Buchungsabschluss), gefiltert auf <code>Status = confirmed</code> ({T} Buchungen; {cancelled} stornierte ausgeschlossen). <b>Automatisch wöchentlich aktualisiert · Stand {stand}.</b></span>
    <span><b>Cargobike-Klassifikation:</b> heuristisch aus <code>Marke</code> &amp; <code>Modell</code> (z. B. Urban Arrow, Bakfiets, Babboe, Muli, R&amp;M Load/Packster … = Cargo). {empty} Buchungen ohne Marke/Modell zählen als „andere". Das Feld <code>VehicleType</code> existiert, ist aber unzuverlässig befüllt (z. B. Bakfiets/Urban Arrow teils als „ebike"), daher die Ableitung aus Marke/Modell.</span>
    <span><b>Zeitzone:</b> UTC-Zeitstempel, nach Europe/Berlin umgerechnet (Sommer-/Winterzeit berücksichtigt). Wochenreihe ab dem 1. Montag im Mai (04.05.2026); die letzte Woche ist laufend/unvollständig (schraffiert).</span>
  </footer>
</div>
'''

# ANALYSIS_INNER=1 → nur head+body (für Claude-Artifact, das selbst wrappt);
# sonst vollständiges Standalone-Dokument mit charset (für die eigene Server-Seite).
if os.environ.get('ANALYSIS_INNER') == '1':
    DOC = head + '\n' + body
else:
    DOC = ('<!doctype html><html lang="de"><head><meta charset="utf-8">'
           '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
           + head + '\n</head><body>\n' + body + '\n</body></html>\n')
out = os.environ.get('ANALYSIS_OUT') or (sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'analysis.html'))
tmp = out + '.tmp'
open(tmp, 'w', encoding='utf-8').write(DOC)
os.replace(tmp, out)   # atomar ersetzen (kein halbfertiges File beim Ausliefern)

# --- Kennzahlen für den Sharepic-Generator (scripts/analytics/sharepics.py) ---
try:
    spd = {
        'stand': stand,
        'wk_book': [[dm(w[0]), w[1]] for w in weeks[:-1]],     # abgeschlossene Wochen
        'cur_ist': cur_actual, 'cur_dm': dm(weeks[-1][0]),      # laufende Woche (Ist)
        'brands': [{'name': b['brand'], 'pct': round(b['pct'], 1), 'tag': b['tag']} for b in top],
    }
    if money_cards:
        spd['wk_aw'] = [[dm(mweeks[i].isoformat()), round(m_aw[i]), int(targets[i])] for i in range(len(mweeks))]
        spd['avg_aw'] = avg_aw_wk
    import json as _json
    _json.dump(spd, open(os.path.join(HERE, 'sharepic_data.json'), 'w'), ensure_ascii=False)
except Exception as _e:
    print('sharepic_data dump failed:', _e)

print(f'OK  {out}')
print(f'confirmed={T} cancelled={cancelled} cargo={cargo_total} ({overall:.1f}%) '
      f'weeks={len(weeks)} avg/wk={avg_week} peak={peak_iso}:{peak_val} '
      f'hpeak={hpeak}:{hmax} peakWD={peak_wd_name} stand={stand}')
