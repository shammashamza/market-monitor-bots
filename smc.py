import json, urllib.request
from datetime import datetime, timezone

# SMC Sweep + FVG (Nasdaq 15m): liquidity sweep -> BOS with a Fair Value Gap
# during displacement -> limit entry at FVG midpoint on retrace,
# SL beyond sweep extreme, TP 3R. Signal valid 6h (24 bars) for the retrace.
url = "https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=15m&range=5d"
req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
d = json.load(urllib.request.urlopen(req, timeout=30))["chart"]["result"][0]
ts = d["timestamp"]; q = d["indicators"]["quote"][0]
rows = [(t, q["open"][i], q["high"][i], q["low"][i], q["close"][i])
        for i, t in enumerate(ts) if q["close"][i] is not None]
hi, lo = [], []
for i in range(2, len(rows) - 2):
    if all(rows[i][2] > rows[i + j][2] for j in (-2, -1, 1, 2)): hi.append((i, rows[i][2]))
    if all(rows[i][3] < rows[i + j][3] for j in (-2, -1, 1, 2)): lo.append((i, rows[i][3]))

def still_valid(dirc, j, entry, sl, tp):
    for k in range(j + 1, len(rows)):
        if dirc > 0:
            if rows[k][3] <= entry: return True
            if rows[k][3] <= sl or rows[k][2] >= tp: return False
        else:
            if rows[k][2] >= entry: return True
            if rows[k][2] >= sl or rows[k][3] <= tp: return False
    return True

signal = None
for i in range(max(60, len(rows) - 32), len(rows) - 1):
    dt = datetime.fromtimestamp(rows[i][0], timezone.utc)
    if not (8 <= dt.hour < 21):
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
                            signal = {"dir": "SHORT", "entry": round(entry, 1),
                                      "sl": round(extreme, 1), "tp": round(entry - 3 * risk, 1),
                                      "time": rows[j][0], "sweep_level": round(pv, 1),
                                      "fvg_bottom": round(fvg[0], 1), "fvg_top": round(fvg[1], 1),
                                      "expires": rows[j][0] + 6 * 3600}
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
                            signal = {"dir": "LONG", "entry": round(entry, 1),
                                      "sl": round(extreme, 1), "tp": round(entry + 3 * risk, 1),
                                      "time": rows[j][0], "sweep_level": round(pv, 1),
                                      "fvg_bottom": round(fvg[0], 1), "fvg_top": round(fvg[1], 1),
                                      "expires": rows[j][0] + 6 * 3600}
                    break
            break

out = {"updated": int(datetime.now(timezone.utc).timestamp()),
       "price": rows[-1][4], "signal": signal}
open("smc.json", "w").write(json.dumps(out))
print(out)
