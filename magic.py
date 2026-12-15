import json,urllib.request
from datetime import datetime,timezone
url="https://query1.finance.yahoo.com/v8/finance/chart/GC=F?interval=15m&range=5d"
req=urllib.request.Request(url,headers={"User-Agent":"Mozilla/5.0"})
d=json.load(urllib.request.urlopen(req,timeout=30))["chart"]["result"][0]
ts=d["timestamp"]; q=d["indicators"]["quote"][0]
rows=[(t,q["open"][i],q["high"][i],q["low"][i],q["close"][i]) for i,t in enumerate(ts) if q["close"][i] is not None]
def resample(rows,mins):
    out={}
    for r in rows:
        k=r[0]//(mins*60)*(mins*60)
        if k not in out: out[k]=[k,r[1],r[2],r[3],r[4]]
        else:
            o=out[k]; o[2]=max(o[2],r[2]); o[3]=min(o[3],r[3]); o[4]=r[4]
    return [tuple(out[k]) for k in sorted(out)]
h1=resample(rows,60)
swing_hi=[];swing_lo=[]
for i in range(2,len(h1)-2):
    if all(h1[i][2]>h1[i+j][2] for j in (-2,-1,1,2)): swing_hi.append((h1[i+2][0],h1[i][2]))
    if all(h1[i][3]<h1[i+j][3] for j in (-2,-1,1,2)): swing_lo.append((h1[i+2][0],h1[i][3]))
signal=None; zones=None
for i in range(max(100,len(rows)-16),len(rows)-1):
    dt=datetime.fromtimestamp(rows[i][0],timezone.utc)
    if not (8<=dt.hour<21): continue
    his=[v for t,v in swing_hi if t<=rows[i][0]][-2:]
    los=[v for t,v in swing_lo if t<=rows[i][0]][-2:]
    if len(his)<2 or len(los)<2: continue
    top_lo,top_hi=min(his),max(his); bot_lo,bot_hi=min(los),max(los)
    zones={"top":[round(top_lo,2),round(top_hi,2)],"bottom":[round(bot_lo,2),round(bot_hi,2)]}
    o,h,l,c=rows[i][1],rows[i][2],rows[i][3],rows[i][4]
    if h>=top_lo and c<o and c<top_hi and rows[i+1][3]<l:
        entry,sl,tp=l,h,bot_hi; risk=sl-entry
        if risk>0 and entry-tp>risk*0.5:
            signal={"dir":"SHORT","entry":round(entry,2),"sl":round(sl,2),"tp":round(tp,2),"time":rows[i+1][0],"rr":round((entry-tp)/risk,2)}
    elif l<=bot_hi and c>o and c>bot_lo and rows[i+1][2]>h:
        entry,sl,tp=h,l,top_lo; risk=entry-sl
        if risk>0 and tp-entry>risk*0.5:
            signal={"dir":"LONG","entry":round(entry,2),"sl":round(sl,2),"tp":round(tp,2),"time":rows[i+1][0],"rr":round((tp-entry)/risk,2)}
out={"updated":int(datetime.now(timezone.utc).timestamp()),"price":rows[-1][4],"zones":zones,"signal":signal}
open("magic.json","w").write(json.dumps(out)); print(out)
