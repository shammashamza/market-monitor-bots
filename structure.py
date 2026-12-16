import json, urllib.request, urllib.parse
from datetime import datetime, timezone

# Structure map per market: HH/HL/LH/LL pivots, BOS, CHoCH, MSS (BOS after a
# liquidity sweep), SSL/BSL liquidity levels, session VWAP, EMA9 on (O+H+L+C)/4.
MARKETS = {
    "gold":  ("GC=F", "60m", "3mo", 120),
    "us100": ("NQ=F", "15m", "5d", 120),
    "spx":   ("ES=F", "15m", "5d", 120),
}

def fetch(sym, interval, range_):
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/"
           f"{urllib.parse.quote(sym)}?interval={interval}&range={range_}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    d = json.load(urllib.request.urlopen(req, timeout=30))["chart"]["result"][0]
    ts = d["timestamp"]; q = d["indicators"]["quote"][0]
    return [(t, q["open"][i], q["high"][i], q["low"][i], q["close"][i], q["volume"][i] or 0)
            for i, t in enumerate(ts) if q["close"][i] is not None]

def analyze(rows):
    n = len(rows)
    # EMA9 source (O+H+L+C)/4
    src = [(r[1] + r[2] + r[3] + r[4]) / 4 for r in rows]
    k = 2 / 10; ema = [src[0]]
    for v in src[1:]: ema.append(v * k + ema[-1] * (1 - k))
    # session VWAP (UTC day)
    vwap = []; pv = v = 0; day = None
    for r in rows:
        d = datetime.fromtimestamp(r[0], timezone.utc).date()
        if d != day: day = d; pv = v = 0
        tp = (r[2] + r[3] + r[4]) / 3; pv += tp * r[5]; v += r[5]
        vwap.append(pv / v if v else r[4])
    # pivots k=2 with HH/HL/LH/LL labels
    pivots = []
    last_hi = last_lo = None
    for i in range(2, n - 2):
        if all(rows[i][2] > rows[i + j][2] for j in (-2, -1, 1, 2)):
            lab = "HH" if last_hi is not None and rows[i][2] > last_hi else "LH" if last_hi is not None else "H"
            pivots.append({"i": i, "t": rows[i][0], "price": round(rows[i][2], 2), "label": lab, "kind": "high"})
            last_hi = rows[i][2]
        if all(rows[i][3] < rows[i + j][3] for j in (-2, -1, 1, 2)):
            lab = "HL" if last_lo is not None and rows[i][3] > last_lo else "LL" if last_lo is not None else "L"
            pivots.append({"i": i, "t": rows[i][0], "price": round(rows[i][3], 2), "label": lab, "kind": "low"})
            last_lo = rows[i][3]
    # BOS / CHoCH / MSS events: close through last confirmed pivot
    events = []
    trend = 0
    broken_hi = broken_lo = None
    hi_p = [p for p in pivots if p["kind"] == "high"]
    lo_p = [p for p in pivots if p["kind"] == "low"]
    for i in range(10, n):
        his = [p for p in hi_p if p["i"] <= i - 2]
        los = [p for p in lo_p if p["i"] <= i - 2]
        if his and rows[i][4] > his[-1]["price"] and his[-1]["price"] != broken_hi:
            # MSS if a sell-side sweep happened in prior 8 bars
            swept = any(rows[s][3] < (los[-1]["price"] if los else 0) and rows[s][4] > (los[-1]["price"] if los else 0)
                        for s in range(max(0, i - 8), i))
            kind = "MSS" if swept else "BOS" if trend >= 0 else "CHoCH"
            events.append({"i": i, "t": rows[i][0], "price": round(his[-1]["price"], 2),
                           "label": kind, "dir": "up"})
            trend = 1; broken_hi = his[-1]["price"]
        elif los and rows[i][4] < los[-1]["price"] and los[-1]["price"] != broken_lo:
            swept = any(rows[s][2] > (his[-1]["price"] if his else 1e18) and rows[s][4] < (his[-1]["price"] if his else 1e18)
                        for s in range(max(0, i - 8), i))
            kind = "MSS" if swept else "BOS" if trend <= 0 else "CHoCH"
            events.append({"i": i, "t": rows[i][0], "price": round(los[-1]["price"], 2),
                           "label": kind, "dir": "down"})
            trend = -1; broken_lo = los[-1]["price"]
    # SSL = recent untaken swing lows below price; BSL = untaken swing highs above
    price = rows[-1][4]
    ssl = sorted({p["price"] for p in lo_p[-8:] if p["price"] < price}, reverse=True)[:3]
    bsl = sorted({p["price"] for p in hi_p[-8:] if p["price"] > price})[:3]
    return pivots, events, ssl, bsl, ema, vwap

out = {"updated": int(datetime.now(timezone.utc).timestamp()), "markets": {}}
for mid, (sym, iv, rg, keep) in MARKETS.items():
    rows = fetch(sym, iv, rg)
    pivots, events, ssl, bsl, ema, vwap = analyze(rows)
    start = max(0, len(rows) - keep)
    out["markets"][mid] = {
        "tf": iv,
        "candles": [[r[0], round(r[1], 2), round(r[2], 2), round(r[3], 2), round(r[4], 2)] for r in rows[start:]],
        "ema9": [round(x, 2) for x in ema[start:]],
        "vwap": [round(x, 2) for x in vwap[start:]],
        "pivots": [dict(p, i=p["i"] - start) for p in pivots if p["i"] >= start],
        "events": [dict(e, i=e["i"] - start) for e in events if e["i"] >= start],
        "ssl": ssl, "bsl": bsl,
    }
    m = out["markets"][mid]
    print(mid, iv, "candles", len(m["candles"]), "pivots", [(p["label"], p["price"]) for p in m["pivots"][-6:]],
          "events", [(e["label"], e["dir"], e["price"]) for e in m["events"][-4:]],
          "SSL", ssl, "BSL", bsl)

open("structure.json", "w").write(json.dumps(out))
print("written structure.json", len(json.dumps(out)), "bytes")
