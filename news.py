import json,urllib.request,re
from datetime import datetime,timedelta,timezone
def get(url,headers=None):
    req=urllib.request.Request(url,headers=headers or {"User-Agent":"Mozilla/5.0"})
    return json.load(urllib.request.urlopen(req,timeout=30))
ff=get("https://nfs.faireconomy.media/ff_calendar_thisweek.json")
now=datetime.now(timezone.utc)
frm=(now-timedelta(days=2)).strftime("%Y-%m-%dT00:00:00.000Z")
to=(now+timedelta(days=7)).strftime("%Y-%m-%dT00:00:00.000Z")
try:
    tv=get(f"https://economic-calendar.tradingview.com/events?from={frm}&to={to}&countries=US",
           {"User-Agent":"Mozilla/5.0","Origin":"https://www.tradingview.com"})["result"]
except Exception as e:
    print("TV calendar failed",e); tv=[]
def norm(s):
    s=s.lower().replace("m/m","mom").replace("y/y","yoy").replace("q/q","qoq")
    return re.sub(r'[^a-z0-9]','',s)
def fmt_actual(e,tv_e):
    a=tv_e.get("actual")
    if a is None: return ""
    unit=tv_e.get("unit") or ""
    # match FF formatting: % if forecast has %
    if "%" in (e.get("forecast") or ""):
        return f"{a:g}%"
    if unit=="K": return f"{a/1000:g}K" if abs(a)>=1000 else f"{a:g}"
    return f"{a:g}"
for e in ff:
    if e["country"]!="USD": continue
    et=datetime.fromisoformat(e["date"]).astimezone(timezone.utc)
    best=None
    for t in tv:
        if t.get("actual") is None: continue
        tt=t.get("date") or t.get("referenceDate")
        # TV event date field
        cand=[t.get("date"),t.get("releaseDate")]
        for c in cand:
            if not c: continue
            try: td=datetime.fromisoformat(c.replace("Z","+00:00"))
            except: continue
            if abs((td-et).total_seconds())<3600 and norm(t["title"])==norm(e["title"]):
                best=t;break
        if best: break
    if best:
        e["actual"]=fmt_actual(e,best)
        print(e["title"],e["date"],"actual",e["actual"])
json.dump(ff,open("news.json","w"))
print("events",len(ff))
