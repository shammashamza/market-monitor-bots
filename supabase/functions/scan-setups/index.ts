
// Server scanner phase 2: creates A/A+ paper setups (BOS/SMC/CISD/TopG) every
// minute on Supabase so Telegram/push alerts fire with the app closed.
// BOS entry = exact box edge (LONG zone top, SHORT zone bottom).
import { createClient } from "npm:@supabase/supabase-js@2";
const SB_URL=Deno.env.get("SUPABASE_URL")!;
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON=Deno.env.get("SUPABASE_ANON_KEY")!;
const db=createClient(SB_URL,SERVICE);
const MARKETS=[
 {id:"gold",name:"Gold",symbol:"OANDA:XAUUSD",deriv:"frxXAUUSD",pip:0.10,dec:2},
 {id:"us100",name:"US100",symbol:"FOREXCOM:NAS100",deriv:"OTC_NDX",pip:1.0,dec:0},
 {id:"spx",name:"S&P 500",symbol:"SP:SPX",deriv:"OTC_SPC",pip:0.10,dec:0},
];
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const fmt=(n,d=2)=>Number(n).toLocaleString("en-US",{minimumFractionDigits:d,maximumFractionDigits:d});
// BOS engine (pure)
// Consolidation = last 30 closed 1m candles are choppy and range-bound:
// efficiency ratio |net move|/path < 0.20 AND 30-bar range < 8x ATR(14).
// Big-breakout override: a BOS candle with range >= 3x ATR(14) is
// displacement out of the range, never consolidation.
function bosConsolidation(candles,i){
  if(i<31)return {cons:false,er:null,rangeMult:null};
  const w=candles.slice(i-29,i+1);
  let path=0; for(let j=1;j<w.length;j++)path+=Math.abs(w[j].c-w[j-1].c);
  const er=path?Math.abs(w[w.length-1].c-w[0].c)/path:0;
  const rng=Math.max(...w.map(x=>x.h))-Math.min(...w.map(x=>x.l));
  let trSum=0;
  for(let j=i-13;j<=i;j++){
    trSum+=Math.max(candles[j].h-candles[j].l,
      Math.abs(candles[j].h-candles[j-1].c),Math.abs(candles[j].l-candles[j-1].c));
  }
  const atr=trSum/14, rangeMult=atr?rng/atr:99;
  const disp=atr?(candles[i].h-candles[i].l)/atr:0;
  return {cons:er<0.20&&rangeMult<8&&disp<3,er,rangeMult,disp};
}
function bosCompute(candles,pip){
  pip=pip||0.10;
  const P=5, SL=30*pip, TP=100*pip; // 30 / 100 pips (Gold pip 0.10, US100 1.0, S&P 0.10)
  let trend=0,lastHigh=null,lastLow=null,activeTop=null,activeBtm=null;
  let topBroken=true,btmBroken=true,setup=null;
  const n=candles.length;
  for(let i=0;i<n;i++){
    const p=i-P;
    if(p>=P){
      let isPH=true,isPL=true;
      for(let j=p-P;j<=p+P;j++){ if(j===p)continue;
        if(candles[j].h>=candles[p].h)isPH=false;
        if(candles[j].l<=candles[p].l)isPL=false; }
      if(isPH){ lastHigh=candles[p].h;
        let a=-Infinity; for(let j=p-P;j<=p+P;j++)a=Math.max(a,candles[j].o,candles[j].c);
        activeTop=a; topBroken=false; }
      if(isPL){ lastLow=candles[p].l;
        let a=Infinity; for(let j=p-P;j<=p+P;j++)a=Math.min(a,candles[j].o,candles[j].c);
        activeBtm=a; btmBroken=false; }
    }
    const c=candles[i];
    if(activeTop!=null&&c.c>activeTop&&!topBroken){
      const cm=bosConsolidation(candles,i);
      setup={dir:"LONG",kind:trend===1?"BOS":"CHoCH",zoneTop:c.h,zoneBot:c.l,
        entry:c.h,zoneTime:c.t,bosIndex:i,status:"waiting",
        cons:cm.cons,er:cm.er,rangeMult:cm.rangeMult,disp:cm.disp};
      trend=1; topBroken=true;
    }
    if(activeBtm!=null&&c.c<activeBtm&&!btmBroken){
      const cm=bosConsolidation(candles,i);
      setup={dir:"SHORT",kind:trend===-1?"BOS":"CHoCH",zoneTop:c.h,zoneBot:c.l,
        entry:c.l,zoneTime:c.t,bosIndex:i,status:"waiting",
        cons:cm.cons,er:cm.er,rangeMult:cm.rangeMult,disp:cm.disp};
      trend=-1; btmBroken=true;
    }
  }
  if(!setup)return null;
  const long=setup.dir==="LONG";
  // Wide zone (>30 pips tall) gets a 40-pip stop instead of 30.
  setup.zonePips=(setup.zoneTop-setup.zoneBot)/pip;
  // 41-60 pip zone: entry at zone edge, SL beyond far edge of box +20 pips
  // breathing space (SL distance = zone height + 20). <=40: SL 30/40 as before.
  setup.slPips=setup.zonePips>40?Math.round(setup.zonePips)+20:(setup.zonePips>30?40:30);
  setup.entryHalf=false;
  setup.tooWide=setup.zonePips>60; // zone over 60 pips: no trade
  setup.sl=long?setup.entry-setup.slPips*pip:setup.entry+setup.slPips*pip;
  setup.tp=long?setup.entry+TP:setup.entry-TP;
  // Tap counting: price must leave the zone (close beyond edge), then a
  // retrace to the entry edge = one tap. Max 2 taps per zone:
  // tap 1 = Grade A+, tap 2 = Grade A, after 2 taps zone is exhausted
  // (ignored, no alert). Zone lifetime 150 bars.
  let armed=true,taps=0; // BOS body close = outside structure, armed at once
  for(let j=setup.bosIndex+1;j<n;j++){
    const c=candles[j];
    if(j-setup.bosIndex>150){setup.status="expired";setup.taps=taps;setup.tap=taps+1;return setup;}
    if(!armed){
      if(long?c.c<setup.zoneBot:c.c>setup.zoneTop){setup.status="invalidated";setup.taps=taps;setup.tap=taps+1;return setup;}
      if(long?c.c>setup.zoneTop:c.c<setup.zoneBot){armed=true;setup.armedTime=c.t;}
      continue;
    }
    // Candle body closes outside the zone in BOS direction: stays armed;
    // a touch of the zone edge (this or next candle) is the entry tap.
    if(long?c.l<=setup.entry:c.h>=setup.entry){
      taps++;armed=false;setup.lastTapTime=c.t;continue;
    }
    if(long?c.c<setup.zoneBot:c.c>setup.zoneTop){setup.status="invalidated";setup.taps=taps;setup.tap=taps+1;return setup;}
    if(taps===0&&(long?c.h>=setup.tp:c.l<=setup.tp)){setup.status="missed";setup.taps=taps;setup.tap=taps+1;return setup;}
  }
  setup.taps=taps;
  if(n-1-setup.bosIndex>150){setup.status="expired";setup.tap=taps+1;}
  else if(armed){setup.status="armed";setup.tap=taps+1;}
  else if(taps>=1&&taps<=2){setup.status="armed";setup.tap=taps;} // tap in progress = entry now
  else if(taps>2){setup.status="exhausted";setup.tap=taps;}
  else {setup.status="waiting";setup.tap=1;}
  return setup;
}

const YAHOO:Record<string,string>={frxXAUUSD:"GC=F",OTC_NDX:"NQ=F",OTC_SPC:"ES=F"};
async function derivCandles(symbol:string){
 const y=YAHOO[symbol]||symbol;
 try{
  const r=await fetch("https://query1.finance.yahoo.com/v8/finance/chart/"+encodeURIComponent(y)+"?interval=1m&range=2d",
   {headers:{"User-Agent":"Mozilla/5.0"}});
  const d=await r.json();
  const res=d?.chart?.result?.[0];
  if(!res)return [];
  const ts=res.timestamp||[],q=res.indicators?.quote?.[0]||{};
  const out:any[]=[];
  for(let i=0;i<ts.length;i++){
   if(q.open?.[i]==null||q.close?.[i]==null)continue;
   out.push({t:ts[i],o:+q.open[i],h:+q.high[i],l:+q.low[i],c:+q.close[i]});
  }
  return out.slice(-500);
 }catch(e){console.log("yahoo candles failed",y,String(e));return [];}
}
async function tvReads(m:any){
 const sfx=[["1m","|1"],["3m","|3"],["5m","|5"],["15m","|15"],["1h","|60"],["4h","|240"]];
 let fields=["close","change","high","low","VWAP|5","EMA20|5"];
 sfx.forEach(([_,s])=>fields.push(`RSI${s}`,`EMA9${s}`,`EMA21${s}`,`MACD.macd${s}`,`MACD.signal${s}`,`ATR${s}`,`Recommend.All${s}`));
 const url="https://scanner.tradingview.com/symbol?symbol="+encodeURIComponent(m.symbol)+"&fields="+encodeURIComponent(fields.join(","));
 const d=await (await fetch(url)).json();
 const price=+d.close;
 const reads=sfx.map(([label,s])=>{
  const e9=+d["EMA9"+s],e21=+d["EMA21"+s],rsi=+d["RSI"+s],mh=+d["MACD.macd"+s]-+d["MACD.signal"+s];
  let score=(e9>e21?30:-30)+(price>e21?15:-15)+clamp((rsi-50)*0.8,-20,20)+(rsi>75?-15:rsi<25?15:0)+(mh>0?20:-20);
  const rec=d["Recommend.All"+s];if(rec!=null)score=score*0.8+rec*20;
  return {label,e9,e21,rsi,mh,atr:+d["ATR"+s],score:Math.round(score*10)/10};
 });
 return {price,reads};
}
function marketBias(reads:any[]){
 const w:Record<string,number>={"3m":1,"5m":1,"15m":2,"1h":3,"4h":4};
 let num=0,den=0;
 for(const r of reads){if(w[r.label]){num+=r.score*w[r.label];den+=w[r.label];}}
 const score=den?Math.round(num/den):0;
 return {score,dir:score>0?"LONG":score<0?"SHORT":"NEUTRAL"};
}
function withBias(pl:any,reads:any[]){
 const bias=marketBias(reads);pl.marketBias=bias;pl.riskMult=1;pl.biasAgainst=false;
 if((pl.grade==="A"||pl.grade==="A+")&&bias.dir!=="NEUTRAL"&&pl.dir!==bias.dir){
  pl.biasAgainst=true;pl.riskMult=0.5;pl.size=pl.size/2;}
 return pl;
}
async function newsBlocked(){
 try{const r=await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json");
  if(!r.ok)return false;const data=await r.json();const now=Date.now();
  return data.some((e:any)=>(e.impact==="High"||e.impact==="Medium")&&e.country==="USD"&&
   now>=new Date(e.date).getTime()-30*60000&&now<=new Date(e.date).getTime()+15*60000);
 }catch{return false;}
}
function isOpen(){
 const f=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",weekday:"short",hour:"numeric",hour12:false});
 const o:any={};f.formatToParts(new Date()).forEach(x=>o[x.type]=x.value);
 const day=o.weekday,h=(+o.hour)%24;
 if(day==="Sat")return false;
 if(day==="Sun")return h>=18;
 if(day==="Fri")return h<17;
 return h!==17;
}
async function setupAlert(m:any,pl:any,stratName:string){
 const body=m.name+" "+(pl.dir==="LONG"?"🟢 LONG":"🔴 SHORT")+" · Grade "+pl.grade+" · confidence "+(pl.score>0?"+":"")+pl.score+"/100\n"
  +stratName+" · "+pl.aligned+"/"+pl.totalTf+" timeframes aligned\n"
  +"🎯 Entry "+fmt(pl.entry,m.dec)+"\n🛑 Stop-loss "+fmt(pl.sl,m.dec)+"\n✅ Take-profit "+fmt(pl.tp,m.dec)
  +(pl.biasAgainst?"\n⚠️ Against market bias — Reduce risk to HALF — 0.5%":"")
  +"\nReward:risk "+pl.rr.toFixed(2)+" · size @"+(pl.biasAgainst?"0.5% (half)":"1%")+" risk: "+pl.size.toFixed(3)+" units"
  +"\nPaper-trading signal only. No profit is guaranteed.";
 try{await fetch(SB_URL+"/functions/v1/send-push",{method:"POST",
  headers:{"apikey":ANON,"Authorization":"Bearer "+SERVICE,"Content-Type":"application/json"},
  body:JSON.stringify({type:"setup",key:pl.strategy+"-"+m.id+"-"+pl.grade+pl.dir+"-"+new Date().toLocaleDateString("en-CA",{timeZone:"Asia/Qatar"}),
   title:"⭐ "+pl.grade+" SETUP",body})});}catch(e){console.log("setup alert failed",String(e));}
}
Deno.serve(async(req)=>{
 const auth=req.headers.get("authorization")||"";
 let authorized=auth===`Bearer ${SERVICE}`;
 if(!authorized){
  const hdr=req.headers.get("x-cron-secret")||"";
  if(hdr){const {data}=await db.from("cron_config").select("secret").eq("id",1).maybeSingle();
   authorized=!!data&&hdr===data.secret;}
 }
 if(!authorized)return new Response(JSON.stringify({error:"unauthorized"}),{status:401});
 if(!isOpen())return new Response(JSON.stringify({skipped:"market closed"}));
 if(await newsBlocked())return new Response(JSON.stringify({skipped:"news window"}));

 const {data:rows}=await db.from("server_trades").select("*");
 const {data:cfg}=await db.from("app_settings").select("*").eq("id",1).maybeSingle();
 const STRAT_ON:any={smc:cfg?.smc!==false,cisd:cfg?.trend!==false,bos:cfg?.bos!==false,topg:cfg?.topg!==false}; // cisd toggle reuses app_settings.trend column
 const trades=(rows??[]).map((r:any)=>r.data).filter(Boolean);
 const dayStart=new Date();dayStart.setHours(0,0,0,0);
 const bosToday=trades.filter((t:any)=>t.strategy==="bos"&&(t.openedAt||0)>=dayStart.getTime()).length;
 const topgToday=trades.filter((t:any)=>t.strategy==="topg"&&(t.openedAt||0)>=dayStart.getTime()).length;
 const cisdToday=trades.filter((t:any)=>t.strategy==="cisd"&&(t.openedAt||0)>=dayStart.getTime()).length;
 let smc:any=null;
 try{smc=await (await fetch("https://shammashamza.github.io/market-monitor-bots/smc.json?t="+Date.now())).json();}catch{}
 const created:string[]=[];const summary:any={};

 for(const m of MARKETS){
  let tv:any=null,candles:any[]=[];
  try{tv=await tvReads(m);}catch(e){console.log("tv failed",m.id,String(e));}
  candles=await derivCandles(m.deriv);
  if(candles.length&&tv&&tv.price){
    const off=tv.price-candles[candles.length-1].c;
    if(Math.abs(off)/tv.price>0.001)
      candles=candles.map((c:any)=>({t:c.t,o:c.o+off,h:c.h+off,l:c.l+off,c:c.c+off}));
  }
  const price=tv?tv.price:(candles.length?candles[candles.length-1].c:0);
  if(!price||!tv){summary[m.id]="no data";continue;}
  const reads=tv.reads;
  const plans:any[]=[];

  // BOS exact box-edge
  const sig=candles.length>60?bosCompute(candles,m.pip):null;
  if(sig&&sig.status==="armed"&&!sig.cons&&!sig.tooWide){
   const biasReads=reads.filter((r:any)=>["3m","5m","15m","1h","4h"].includes(r.label));
   const aligned=biasReads.filter((r:any)=>(r.score<0)===(sig.dir==="SHORT")).length;
   const wideAplus=sig.zonePips>40&&sig.zonePips<=60&&sig.tap===1&&aligned>=4;
   let entry=sig.entry,sl=sig.sl,tp=sig.tp,slPips=sig.slPips,entryHalf=false;
   if(sig.zonePips>40&&sig.zonePips<=60&&!wideAplus){
    entryHalf=true;entry=(sig.zoneTop+sig.zoneBot)/2;slPips=40;
    sl=sig.dir==="SHORT"?entry+40*m.pip:entry-40*m.pip;
    tp=sig.dir==="SHORT"?entry-100*m.pip:entry+100*m.pip;
   }
   const grade=aligned>=3?(((sig.tap===1&&sig.zonePips<40)||wideAplus)?"A+":"A"):"B";
   const risk=Math.abs(entry-sl);
   plans.push(withBias({strategy:"bos",name:"⚡ SMSFX BOS 1m",dir:sig.dir,grade,entry,sl,tp,
    size:risk?1/risk:0,rr:100/slPips,beR:55/slPips,bePips:55,aligned,totalTf:5,
    score:(sig.dir==="SHORT"?-1:1)*(aligned*15+10),zoneTime:sig.zoneTime,tap:sig.tap,entryHalf,maxDay:5},reads));
  }
  // SMC from smc.json
  const s=smc?.signals?.[m.id];
  if(s){
   const fresh=Date.now()/1000<(s.expires||s.time+6*3600);
   const risk=Math.abs(s.entry-s.sl);
   const valid=risk&&(s.dir==="LONG"?(price>s.sl&&price<s.tp):(price<s.sl&&price>s.tp));
   if(fresh&&valid)plans.push(withBias({strategy:"smc",name:"🧠 SMC Sweep + FVG 3R",dir:s.dir,grade:"A",
    entry:s.entry,sl:s.sl,tp:s.tp,size:risk?1/risk:0,rr:3,beR:1.5,partialR:1.5,aligned:1,totalTf:1,
    score:s.dir==="SHORT"?-70:70,zoneTime:null,tap:null},reads));
  }
  // TopG refined (Gold only, paper-test) from smc.json topg field
  // (embedded by smc.py, refreshed by smc.yml). Fresh entry signal only.
  const tg=smc?.topg;
  if(m.id==="gold"&&tg?.signal){
   const sig=tg.signal;
   const fresh=Date.now()/1000<(sig.expires||sig.time+2*3600);
   const off=tg.last_close?price-tg.last_close:0; // GC=F levels -> server price scale
   const entry=sig.entry+off,sl=sig.sl+off,tp=sig.tp+off;
   const risk=Math.abs(entry-sl);
   const valid=risk&&(sig.dir==="LONG"?(price>sl&&price<tp):(price<sl&&price>tp));
   if(fresh&&valid)plans.push(withBias({strategy:"topg",name:"🎯 TopG TJL/QML A+ (Gold)",dir:sig.dir,grade:"A",
    entry,sl,tp,size:risk?1/risk:0,rr:2,beR:1,partialR:1,aligned:1,totalTf:1,
    score:sig.dir==="SHORT"?-70:70,zoneTime:sig.time,tap:null,maxDay:2},reads));
  }
  // CISD early-entry (replaces Trend; Gold + US100 only, no S&P)
  // from smc.json cisd signal: sweep + CISD close, limit at CISD level,
  // SL beyond sweep, TP 3R, 50% partial at +1.5R.
  const cs=(m.id==="gold"||m.id==="us100")?smc?.cisd?.[m.id]:null;
  if(cs){
   const fresh=Date.now()/1000<(cs.expires||cs.time+6*3600);
   const risk=Math.abs(cs.entry-cs.sl);
   const valid=risk&&(cs.dir==="LONG"?(price>cs.sl&&price<cs.tp):(price<cs.sl&&price>cs.tp));
   if(fresh&&valid)plans.push(withBias({strategy:"cisd",name:"⚡ CISD 3R",dir:cs.dir,grade:"A",
    entry:cs.entry,sl:cs.sl,tp:cs.tp,size:risk?1/risk:0,rr:3,beR:1.5,partialR:1.5,aligned:1,totalTf:1,
    score:cs.dir==="SHORT"?-70:70,zoneTime:cs.time,tap:null,maxDay:2},reads));
  }

  for(let i=plans.length-1;i>=0;i--)if(!STRAT_ON[plans[i].strategy])plans.splice(i,1);
  summary[m.id]={price,candles:candles.length,plans:plans.map((p:any)=>p.strategy+":"+p.grade+p.dir)};
  for(const pl of plans){
   if(pl.grade!=="A"&&pl.grade!=="A+")continue;
   await setupAlert(m,pl,pl.name);
   if(pl.strategy==="bos")continue; // BOS alert only, no paper trade (Shammas 2026-12-24)
   const open=trades.find((t:any)=>t.market===m.id&&t.strategy===pl.strategy&&(t.status==="pending"||t.status==="running"));
   if(open)continue;
   if(pl.strategy==="bos"&&bosToday+created.filter(x=>x.includes("-bos-")).length>=5)continue;
   if(pl.strategy==="topg"&&topgToday+created.filter(x=>x.includes("-topg-")).length>=2)continue; // TopG max 2/day
   if(pl.strategy==="cisd"&&cisdToday+created.filter(x=>x.includes("-cisd-")).length>=2)continue; // CISD max 2/day
   const id=m.id+"-"+pl.strategy+"-"+pl.dir+"-"+(pl.zoneTime||Math.round(pl.entry*100))+(pl.strategy==="bos"?"-tap"+(pl.tap||1):"");
   if(trades.some((t:any)=>t.id===id))continue;
   const trade={id,market:m.id,strategy:pl.strategy,rr:pl.rr,dir:pl.dir,grade:pl.grade,entry:pl.entry,
    sl:pl.sl,tp:pl.tp,size:pl.size,openedAt:Date.now(),status:"pending",be:false,beR:pl.beR||1,partialR:pl.partialR||null,partialTaken:false,
    bePips:pl.bePips||null,zoneTime:pl.zoneTime||null,tap:pl.tap||null,entryHalf:!!pl.entryHalf,
    riskMult:pl.riskMult||1,biasAgainst:!!pl.biasAgainst,server:true};
   const {error}=await db.from("server_trades").insert({id,data:trade,updated_at:new Date().toISOString()});
   if(!error){created.push(id);trades.push(trade);}
   else console.log("insert failed",id,error.message);
  }
 }
 const result={created,summary};
 console.log("scan-setups",JSON.stringify(result));
 return new Response(JSON.stringify(result),{headers:{"Content-Type":"application/json"}});
});
