import json, urllib.request, urllib.parse
from datetime import datetime, timezone

# SMC Sweep + FVG: liquidity sweep -> BOS with a Fair Value Gap during
# displacement -> limit entry at FVG midpoint on retrace, SL beyond sweep
# extreme, TP 3R. Per-market timeframe from backtests:
#   Gold 1H (3y +93R), Nasdaq 15m (60d +35R), S&P 500 15m (60d +29R)
#   Session filter 08-21 UTC GOLD ONLY (backtest 2026-12-24: helps Gold,
#   kills US100); US100/S&P signals allowed all hours.
MARKETS = {
    "gold":  ("GC=F", "60m", "3mo", 24),   # valid 24h for retrace
    "us100": ("NQ=F", "15m", "5d", 6),     # valid 6h
    "spx":   ("ES=F", "15m", "5d", 6),
}

def fetch(sym, interval, range_):
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/"
           f"{urllib.parse.quote(sym)}?interval={interval}&range={range_}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    d = json.load(urllib.request.urlopen(req, timeout=30))["chart"]["result"][0]
    ts = d["timestamp"]; q = d["indicators"]["quote"][0]
    return [(t, q["open"][i], q["high"][i], q["low"][i], q["close"][i])
            for i, t in enumerate(ts) if q["close"][i] is not None]

def detect(rows, valid_hours, session_filter=True):
    hi, lo = [], []
    for i in range(2, len(rows) - 2):
        if all(rows[i][2] > rows[i + j][2] for j in (-2, -1, 1, 2)): hi.append((i, rows[i][2]))
        if all(rows[i][3] < rows[i + j][3] for j in (-2, -1, 1, 2)): lo.append((i, rows[i][3]))

    def still_valid(dirc, j, entry, sl, tp):
        filled = False
        for k in range(j + 1, len(rows)):
            if dirc > 0:
                if not filled and rows[k][3] <= entry: filled = True; continue
                if rows[k][3] <= sl or rows[k][2] >= tp: return False
            else:
                if not filled and rows[k][2] >= entry: filled = True; continue
                if rows[k][2] >= sl or rows[k][3] <= tp: return False
        return True

    signal = None
    scan = valid_hours * 4 if valid_hours <= 6 else 32
    for i in range(max(60, len(rows) - scan - 8), len(rows) - 1):
        dt = datetime.fromtimestamp(rows[i][0], timezone.utc)
        if session_filter and not (8 <= dt.hour < 21):
            continue
        pools_hi = [p for p in hi if i - 96 <= p[0] <= i - 3]
        pools_lo = [p for p in lo if i - 96 <= p[0] <= i - 3]
        for pi, pv in pools_hi:
            if rows[i][2] > pv and rows[i][4] < pv:
                ref = min(r[3] for r in rows[max(0, i - 5):i])
                for j in range(i + 1, min(i + 9, len(rows))):
                    if rows[j][4] < ref:
                        fvg = None
                        for k in range(i + 1, j + 1):
                            if k >= 2 and rows[k][2] < rows[k - 2][3]:
                                fvg = (rows[k][2], rows[k - 2][3])
                        if fvg:
                            entry = (fvg[0] + fvg[1]) / 2
                            extreme = max(r[2] for r in rows[i:j + 1])
                            risk = extreme - entry
                            if risk > 0 and still_valid(-1, j, entry, extreme, entry - 3 * risk):
                                signal = {"dir": "SHORT", "entry": round(entry, 2),
                                          "sl": round(extreme, 2), "tp": round(entry - 3 * risk, 2),
                                          "time": rows[j][0], "sweep_level": round(pv, 2),
                                          "fvg_bottom": round(fvg[0], 2), "fvg_top": round(fvg[1], 2),
                                          "expires": rows[j][0] + valid_hours * 3600}
                        break
                break
        for pi, pv in pools_lo:
            if rows[i][3] < pv and rows[i][4] > pv:
                ref = max(r[2] for r in rows[max(0, i - 5):i])
                for j in range(i + 1, min(i + 9, len(rows))):
                    if rows[j][4] > ref:
                        fvg = None
                        for k in range(i + 1, j + 1):
                            if k >= 2 and rows[k][3] > rows[k - 2][2]:
                                fvg = (rows[k - 2][2], rows[k][3])
                        if fvg:
                            entry = (fvg[0] + fvg[1]) / 2
                            extreme = min(r[3] for r in rows[i:j + 1])
                            risk = entry - extreme
                            if risk > 0 and still_valid(1, j, entry, extreme, entry + 3 * risk):
                                signal = {"dir": "LONG", "entry": round(entry, 2),
                                          "sl": round(extreme, 2), "tp": round(entry + 3 * risk, 2),
                                          "time": rows[j][0], "sweep_level": round(pv, 2),
                                          "fvg_bottom": round(fvg[0], 2), "fvg_top": round(fvg[1], 2),
                                          "expires": rows[j][0] + valid_hours * 3600}
                        break
                break
    return signal

def detect_cisd(rows, valid_hours, session_filter=True):
    """CISD early-entry (backtested 2026-12-25, Gold+US100 only):
    liquidity sweep of swing pool (pivot 2, pool 3-96 bars old) ->
    CISD close beyond sweep-candle open within 8 bars -> limit entry at
    CISD level (sweep candle open) on retrace, SL beyond sweep extreme,
    TP 3R (50% partial at +1.5R handled by app/server manager)."""
    hi, lo = [], []
    for i in range(2, len(rows) - 2):
        if all(rows[i][2] > rows[i + j][2] for j in (-2, -1, 1, 2)): hi.append((i, rows[i][2]))
        if all(rows[i][3] < rows[i + j][3] for j in (-2, -1, 1, 2)): lo.append((i, rows[i][3]))

    def still_valid(dirc, j, entry, sl, tp):
        filled = False
        for k in range(j + 1, len(rows)):
            if dirc > 0:
                if not filled:
                    if rows[k][3] <= sl: return False
                    if rows[k][3] <= entry: filled = True
                    continue
                if rows[k][3] <= sl or rows[k][2] >= tp: return False
            else:
                if not filled:
                    if rows[k][2] >= sl: return False
                    if rows[k][2] >= entry: filled = True
                    continue
                if rows[k][2] >= sl or rows[k][3] <= tp: return False
        return True

    signal = None
    scan = valid_hours * 4 if valid_hours <= 6 else 32
    for i in range(max(60, len(rows) - scan - 8), len(rows) - 1):
        dt = datetime.fromtimestamp(rows[i][0], timezone.utc)
        if session_filter and not (8 <= dt.hour < 21):
            continue
        sig = None
        for pi, pv in [x for x in lo if i - 96 <= x[0] <= i - 3]:
            if rows[i][3] < pv and rows[i][4] > pv:
                sig = (1, pv); break
        if not sig:
            for pi, pv in [x for x in hi if i - 96 <= x[0] <= i - 3]:
                if rows[i][2] > pv and rows[i][4] < pv:
                    sig = (-1, pv); break
        if not sig:
            continue
        d, pv = sig
        series_open = rows[i][1]
        for j in range(i + 1, min(i + 9, len(rows))):
            cisd = rows[j][4] > series_open if d > 0 else rows[j][4] < series_open
            if cisd:
                entry = series_open
                extreme = min(r[3] for r in rows[i:j + 1]) if d > 0 else max(r[2] for r in rows[i:j + 1])
                risk = abs(entry - extreme)
                if risk > 0 and still_valid(d, j, entry, extreme, entry + d * 3 * risk):
                    signal = {"dir": "LONG" if d > 0 else "SHORT",
                              "entry": round(entry, 2), "sl": round(extreme, 2),
                              "tp": round(entry + d * 3 * risk, 2),
                              "time": rows[j][0], "sweep_level": round(pv, 2),
                              "cisd_level": round(series_open, 2),
                              "expires": rows[j][0] + valid_hours * 3600}
                break
    return signal


TV_SYMBOLS = {"gold": "OANDA:XAUUSD", "us100": "FOREXCOM:NAS100", "spx": "SP:SPX"}

def app_price(mid):
    """TradingView close the app displays, to offset futures levels onto it."""
    try:
        url = ("https://scanner.tradingview.com/symbol?symbol="
               + urllib.parse.quote(TV_SYMBOLS[mid]) + "&fields=close")
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        return float(json.load(urllib.request.urlopen(req, timeout=20))["close"])
    except Exception:
        return None

signals, prices, cisd_signals = {}, {}, {}
for mid, (sym, iv, rg, valid_h) in MARKETS.items():
    try:
        rows = fetch(sym, iv, rg)
        prices[mid] = rows[-1][4]
        sig = detect(rows, valid_h, session_filter=(mid == "gold"))
        if sig:
            ap = app_price(mid)
            if ap:
                offset = ap - rows[-1][4]
                for k in ("entry", "sl", "tp", "sweep_level", "fvg_bottom", "fvg_top"):
                    sig[k] = round(sig[k] + offset, 2)
                sig["offset"] = round(offset, 2)
        signals[mid] = sig
        # CISD replaces Trend, Gold + US100 only (S&P excluded).
        csig = None
        if mid in ("gold", "us100"):
            csig = detect_cisd(rows, valid_h, session_filter=(mid == "gold"))
            if csig:
                ap = app_price(mid)
                if ap:
                    offset = ap - rows[-1][4]
                    for k in ("entry", "sl", "tp", "sweep_level", "cisd_level"):
                        csig[k] = round(csig[k] + offset, 2)
                    csig["offset"] = round(offset, 2)
        cisd_signals[mid] = csig
    except Exception as e:
        prices[mid] = None
        signals[mid] = None
        cisd_signals[mid] = None
        print(mid, "ERR", e)

# TopG (Gold only, paper-test) rides along in smc.json: the existing
# smc.yml workflow refreshes this file every 15 min, so TopG state stays
# fresh without a new workflow. topg.py sits beside this file in the repo.
# Never let a TopG failure break the SMC output.
try:
    import topg
    topg_state = topg.build(topg.fetch("GC=F", "60m", "3mo"))
except Exception as e:
    topg_state = None
    print("topg ERR", e)

out = {"updated": int(datetime.now(timezone.utc).timestamp()),
       "signals": signals, "cisd": cisd_signals, "prices": prices, "topg": topg_state,
       # backward compat for older app versions
       "price": prices.get("us100"), "signal": signals.get("us100")}
open("smc.json", "w").write(json.dumps(out))
print(out)
