import json, urllib.request, urllib.parse, time
from datetime import datetime, timezone, timedelta

# TopG refined (Gold only, paper-test): H1 structure, 2-candle retracement
# CH/CL, BOS -> TJL 2 A+ zone, CHoCH (2 closes beyond LSM/LRM) -> QML A+ zone,
# Dual CHoCH entries skipped, A+ zones only, entry on zone tap + confirmation
# candle, session 11:00-00:00 Asia/Qatar, SL beyond zone + 0.1*ATR(14),
# 50% partial at +1R, breakeven at +1R, TP 1:2, max 2 trades/day.
# Backtest GC=F H1 2y: 31 trades, 61% win, +3.95R -- in-sample tuned,
# paper-test hypothesis, not proven. US100 backtest was negative: Gold only.
# Engine below is the exact backtest engine (~/workspace/topg-pine/
# backtest_topg.py) so live signals match the tested rules.

def atr_series(rows, n=14):
    out=[None]*len(rows); trs=[]
    for i,r in enumerate(rows):
        if i==0: tr=r[2]-r[3]
        else: tr=max(r[2]-r[3], abs(r[2]-rows[i-1][4]), abs(r[3]-rows[i-1][4]))
        trs.append(tr)
        if i==n-1: out[i]=sum(trs)/n
        elif i>=n: out[i]=(out[i-1]*(n-1)+tr)/n
    # fill early with expanding mean like nz fallback approx
    for i in range(min(n-1,len(rows))): out[i]=sum(trs[:i+1])/(i+1)
    return out

QATAR=timezone(timedelta(hours=3))

class TopG:
    """Port of topg-strategy-v6.pine, A+ only default settings."""
    def __init__(self, rows, zone_mode='aplus', trade_kinds=None, htf_bias=None,
                 session=False, confirm_mode='std', max_sl=0.0):
        self.rows=rows; self.atr=atr_series(rows)
        self.zone_mode=zone_mode; self.trade_kinds=trade_kinds
        self.htf_bias=htf_bias; self.session=session
        self.confirm_mode=confirm_mode; self.max_sl=max_sl
        self.zones=[]  # list of (top,bot,name,priority) priority 0=A+
        self.trend=0; self.lastSwing=0
        self.candHigh=self.candLow=None; self.candHighBar=self.candLowBar=None
        self.candHighBody=self.candLowBody=None
        self.lastCH=self.prevCH=None; self.lastCHBar=None
        self.lastCHZoneTop=self.lastCHZoneBot=self.prevCHZoneTop=self.prevCHZoneBot=None
        self.chBroken=True
        self.lastCL=self.prevCL=None; self.lastCLBar=None
        self.lastCLZoneTop=self.lastCLZoneBot=self.prevCLZoneTop=self.prevCLZoneBot=None
        self.clBroken=True
        self.chochCount=0; self.bosSinceChoch=True; self.lastWasDual=False
        self.setupDir=0; self.setupKind=""; self.setupBar=None
        self.z2Top=self.z2Bot=None; self.z2Name=""; self.z2On=False
        self.tapped=False; self.tapBar=None; self.tapZoneTop=self.tapZoneBot=None; self.tapZoneName=""
        self.events=[]  # setup events for M5 variant: (bar, time, dir, kind, ztop, zbot, zname, atr)
    def low_since(self, start):
        rows=self.rows; best=rows[-1][3] if False else None
        i=len(rows)-1
        # called with current index stored
        cur=self.i; best=rows[cur][3]; bestBar=cur; bestBody=min(rows[cur][1],rows[cur][4])
        n=min(cur-start,500)
        for k in range(n+1):
            r=rows[cur-k]
            if r[3]<best: best=r[3]; bestBar=cur-k; bestBody=min(r[1],r[4])
        return best,bestBar,bestBody
    def high_since(self, start):
        rows=self.rows; cur=self.i
        best=rows[cur][2]; bestBar=cur; bestBody=max(rows[cur][1],rows[cur][4])
        n=min(cur-start,500)
        for k in range(n+1):
            r=rows[cur-k]
            if r[2]>best: best=r[2]; bestBar=cur-k; bestBody=max(r[1],r[4])
        return best,bestBar,bestBody
    def set_setup(self, i, direction, kind, ztop, zbot, zname, zones=None):
        self.setupDir=direction; self.setupKind=kind; self.setupBar=i
        self.z2Top, self.z2Bot, self.z2Name = ztop, zbot, zname
        self.z2On = ztop is not None
        self.tapped=False
        if zones is None:
            zones=[(ztop,zbot,zname,0)]
        if self.zone_mode=='aplus':
            zones=[z for z in zones if z[3]==0]
        self.zones=[z for z in zones if z[0] is not None and z[1] is not None]
        if self.z2On:
            self.events.append((i,self.rows[i][0],direction,kind,ztop,zbot,zname,self.atr[i]))
    def step(self, i):
        """Advance one bar; return entry signal dict or None (position handled outside via self.in_trade flag)."""
        self.i=i; rows=self.rows; t,o,h,l,c=rows[i]
        atr=self.atr[i]; bodyTop=max(o,c); bodyBot=min(o,c)
        if self.candHigh is None or h>self.candHigh:
            self.candHigh, self.candHighBar, self.candHighBody = h,i,bodyTop
        if self.candLow is None or l<self.candLow:
            self.candLow, self.candLowBar, self.candLowBody = l,i,bodyBot
        signal=None
        if i>=1:
            po,ph,pl,pc=rows[i-1][1],rows[i-1][2],rows[i-1][3],rows[i-1][4]
            twoRed = c<o and pc<po and c<pl
            twoGreen = c>o and pc>po and c>ph
            canH = twoRed and self.lastSwing!=1 and self.candHighBar is not None and self.candHighBar < i-1
            canL = twoGreen and self.lastSwing!=-1 and self.candLowBar is not None and self.candLowBar < i-1
            if canH and (self.lastSwing==-1 or not canL):
                self.prevCH, self.prevCHZoneTop, self.prevCHZoneBot = self.lastCH, self.lastCHZoneTop, self.lastCHZoneBot
                self.lastCH, self.lastCHBar = self.candHigh, self.candHighBar
                depth=max(self.candHigh-self.candHighBody, atr*0.10)
                self.lastCHZoneTop=self.candHigh; self.lastCHZoneBot=self.candHigh-depth
                self.chBroken=False; self.lastSwing=1
                self.candLow,self.candLowBar,self.candLowBody=self.low_since(self.lastCHBar)
            elif canL:
                self.prevCL, self.prevCLZoneTop, self.prevCLZoneBot = self.lastCL, self.lastCLZoneTop, self.lastCLZoneBot
                self.lastCL, self.lastCLBar = self.candLow, self.candLowBar
                depth=max(self.candLowBody-self.candLow, atr*0.10)
                self.lastCLZoneBot=self.candLow; self.lastCLZoneTop=self.candLow+depth
                self.clBroken=False; self.lastSwing=-1
                self.candHigh,self.candHighBar,self.candHighBody=self.high_since(self.lastCLBar)
            if self.trend==0 and self.prevCH is not None and self.prevCL is not None:
                if self.lastCH>self.prevCH and self.lastCL>self.prevCL: self.trend=1
                elif self.lastCH<self.prevCH and self.lastCL<self.prevCL: self.trend=-1
            # CHoCH
            chochNow=False
            if self.trend==1 and self.lastCL is not None:
                self.chochCount = self.chochCount+1 if c<self.lastCL else 0
                chochNow=self.chochCount>=2
            elif self.trend==-1 and self.lastCH is not None:
                self.chochCount = self.chochCount+1 if c>self.lastCH else 0
                chochNow=self.chochCount>=2
            else:
                self.chochCount=0
            if chochNow:
                self.lastWasDual=not self.bosSinceChoch; self.bosSinceChoch=False; self.chochCount=0
                kind="Dual CHoCH" if self.lastWasDual else "CHoCH"
                if self.trend==1:
                    self.trend=-1; self.clBroken=True
                    self.set_setup(i,-1,kind,self.prevCHZoneTop,self.prevCHZoneBot,"QML A+",
                        zones=[(self.lastCLZoneTop,self.lastCLZoneBot,"SBR",1),
                               (self.prevCHZoneTop,self.prevCHZoneBot,"QML A+",0),
                               (self.lastCHZoneTop,self.lastCHZoneBot,"Double Top",2)])
                else:
                    self.trend=1; self.chBroken=True
                    self.set_setup(i,1,kind,self.prevCLZoneTop,self.prevCLZoneBot,"QML A+",
                        zones=[(self.lastCHZoneTop,self.lastCHZoneBot,"RBS",1),
                               (self.prevCLZoneTop,self.prevCLZoneBot,"QML A+",0),
                               (self.lastCLZoneTop,self.lastCLZoneBot,"Double Bottom",2)])
            # BOS
            bosLong = (not chochNow) and self.trend in (1,0) and self.lastCH is not None and not self.chBroken and c>self.lastCH
            bosShort = (not chochNow) and self.trend in (-1,0) and self.lastCL is not None and not self.clBroken and c<self.lastCL
            if bosLong:
                self.trend=1; self.chBroken=True; self.bosSinceChoch=True
                self.set_setup(i,1,"TJL",self.lastCLZoneTop,self.lastCLZoneBot,"TJL 2 A+",
                    zones=[(self.lastCHZoneTop,self.lastCHZoneBot,"TJL 1",1),
                           (self.lastCLZoneTop,self.lastCLZoneBot,"TJL 2 A+",0)])
            if bosShort:
                self.trend=-1; self.clBroken=True; self.bosSinceChoch=True
                self.set_setup(i,-1,"TJL",self.lastCHZoneTop,self.lastCHZoneBot,"TJL 2 A+",
                    zones=[(self.lastCLZoneTop,self.lastCLZoneBot,"TJL 1",1),
                           (self.lastCHZoneTop,self.lastCHZoneBot,"TJL 2 A+",0)])
            # expiry / invalidation (A+ zone only)
            if self.setupDir!=0 and self.setupBar is not None and i-self.setupBar>120:
                self.setupDir=0; self.tapped=False
            if self.setupDir==1 and not self.tapped and self.zones and c<min(z[1] for z in self.zones):
                self.setupDir=0
            if self.setupDir==-1 and not self.tapped and self.zones and c>max(z[0] for z in self.zones):
                self.setupDir=0
            # tap
            if self.setupDir!=0 and not self.in_trade and i>self.setupBar and not self.tapped:
                hits=[z for z in self.zones if l<=z[0] and h>=z[1]]
                if hits:
                    hits.sort(key=lambda z:z[3])
                    z=hits[0]
                    self.tapped=True; self.tapBar=i
                    self.tapZoneTop,self.tapZoneBot,self.tapZoneName=z[0],z[1],z[2]
            if self.tapped and i-self.tapBar>5: self.tapped=False
            if self.tapped and self.setupDir==1 and c<self.tapZoneBot:
                self.setupDir=0; self.tapped=False
            if self.tapped and self.setupDir==-1 and c>self.tapZoneTop:
                self.setupDir=0; self.tapped=False
            # entry
            if self.confirm_mode=='engulf':
                confirmLong = self.setupDir==1 and self.tapped and c>o and c>max(po,pc) and o<min(po,pc)
                confirmShort = self.setupDir==-1 and self.tapped and c<o and c<min(po,pc) and o>max(po,pc)
            elif self.confirm_mode=='zoneclose':
                confirmLong = self.setupDir==1 and self.tapped and c>o and c>ph and c>self.tapZoneTop
                confirmShort = self.setupDir==-1 and self.tapped and c<o and c<pl and c<self.tapZoneBot
            else:
                confirmLong = self.setupDir==1 and self.tapped and c>o and c>ph
                confirmShort = self.setupDir==-1 and self.tapped and c<o and c<pl
            if self.trade_kinds is not None and self.setupKind not in self.trade_kinds:
                confirmLong=confirmShort=False
            if self.htf_bias is not None and self.setupDir!=0 and self.htf_bias[i]!=self.setupDir:
                confirmLong=confirmShort=False
            if self.session:
                hr=datetime.fromtimestamp(t,QATAR).hour
                if not (11<=hr or hr<0):
                    confirmLong=confirmShort=False
            if (confirmLong or confirmShort) and not self.in_trade:
                d=self.setupDir
                sl = self.tapZoneBot-atr*0.10 if d==1 else self.tapZoneTop+atr*0.10
                dist=abs(c-sl)
                if dist>0 and (self.max_sl==0 or dist<=self.max_sl) and ((d==1 and c>sl) or (d==-1 and c<sl)):
                    signal=dict(bar=i,time=t,dir=d,entry=c,sl=sl,dist=dist,kind=self.setupKind,zone=self.tapZoneName)
                    self.setupDir=0; self.tapped=False
        return signal

def simulate(rows, cost_r=0.05, tp_r=2.0, use_partial=True, use_be=True, **kw):
    eng=TopG(rows, **kw); eng.in_trade=False
    trades=[]; pos=None; trades_today=0; last_day=None
    for i,r in enumerate(rows):
        t,o,h,l,c=r
        day=datetime.fromtimestamp(t,QATAR).date()
        if day!=last_day: last_day=day; trades_today=0
        # exit management for open position (bars after entry)
        if pos is not None and i>pos['bar']:
            d=pos['dir']; entry=pos['entry']; dist=pos['dist']
            tp1=entry+d*dist; tp=entry+d*tp_r*dist
            sl_hit = l<=pos['sl'] if d==1 else h>=pos['sl']
            tp1_hit = h>=tp1 if d==1 else l<=tp1
            tp_hit = h>=tp if d==1 else l<=tp
            closed=None
            if not use_partial:
                if sl_hit: closed=-1.0
                elif tp_hit: closed=tp_r
                elif use_be and tp1_hit: pos['sl']=entry
            elif not pos['partial']:
                if sl_hit: closed=-1.0  # SL wins same-bar ambiguity
                elif tp_hit: closed=0.5*1+0.5*tp_r
                elif tp1_hit:
                    pos['partial']=True
                    if use_be: pos['sl']=entry  # BE
            else:
                if sl_hit: closed=0.5*1+(0.0 if use_be else -0.5)
                elif tp_hit: closed=0.5*1+0.5*tp_r
            if closed is not None:
                pos['result_r']=closed-cost_r; pos['exit_time']=t; pos['exit_bar']=i
                trades.append(pos); pos=None; eng.in_trade=False
        eng.in_trade = pos is not None
        sig=eng.step(i)
        if sig and pos is None and trades_today<2:
            sig['partial']=False; pos=sig; eng.in_trade=True; trades_today+=1
    return trades, eng

def fetch(sym, interval, range_):
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/"
           f"{urllib.parse.quote(sym)}?interval={interval}&range={range_}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    d = json.load(urllib.request.urlopen(req, timeout=30))["chart"]["result"][0]
    ts = d["timestamp"]; q = d["indicators"]["quote"][0]
    return [(t, q["open"][i], q["high"][i], q["low"][i], q["close"][i])
            for i, t in enumerate(ts)
            if q["close"][i] is not None and q["open"][i] is not None]

def r2(x):
    return round(x, 2) if x is not None else None

def build(rows, now=None):
    """Run refined engine over closed H1 bars; return state dict for topg.json."""
    now = now or int(time.time())
    closed = [r for r in rows if r[0] + 3600 <= now]
    trades, eng = simulate(closed, session=True, trade_kinds={"TJL", "CHoCH"})
    last = closed[-1] if closed else None
    # Entry signal only if confirmation fired on the latest closed bar.
    signal = None
    if trades and last and trades[-1]["bar"] == len(closed) - 1:
        tr = trades[-1]
        sig_time = tr["time"] + 3600  # confirmation known at bar close
        signal = {"dir": "LONG" if tr["dir"] == 1 else "SHORT",
                  "kind": tr["kind"], "zone": tr["zone"],
                  "entry": r2(tr["entry"]), "sl": r2(tr["sl"]),
                  "tp": r2(tr["entry"] + tr["dir"] * 2 * tr["dist"]),
                  "rr": 2, "time": sig_time, "expires": sig_time + 2 * 3600}
    setup = None
    if eng.setupDir != 0 and eng.zones:
        z = sorted(eng.zones, key=lambda x: x[3])[0]
        setup = {"kind": eng.setupKind,
                 "dir": "LONG" if eng.setupDir == 1 else "SHORT",
                 "zone_name": z[2], "zone_top": r2(z[0]), "zone_bottom": r2(z[1]),
                 "setup_time": closed[eng.setupBar][0] if eng.setupBar is not None else None,
                 "tapped": bool(eng.tapped)}
    today = datetime.fromtimestamp(now, QATAR).date()
    trades_today = sum(1 for tr in trades
                       if datetime.fromtimestamp(tr["time"], QATAR).date() == today)
    return {
        "updated": now, "symbol": "GC=F", "timeframe": "60m",
        "bars": len(closed),
        "last_close": r2(last[4]) if last else None,
        "last_close_time": (last[0] + 3600) if last else None,
        "trend": "BULLISH" if eng.trend == 1 else "BEARISH" if eng.trend == -1 else "NEUTRAL",
        "last_ch": r2(eng.lastCH), "last_cl": r2(eng.lastCL),
        "lsm": r2(eng.lastCL) if eng.trend == 1 else None,
        "lrm": r2(eng.lastCH) if eng.trend == -1 else None,
        "setup": setup, "signal": signal,
        "trades_today": trades_today,
        "paper_test": True,
    }

if __name__ == "__main__":
    rows = fetch("GC=F", "60m", "3mo")
    out = build(rows)
    open("topg.json", "w").write(json.dumps(out))
    print(json.dumps(out, indent=1))
