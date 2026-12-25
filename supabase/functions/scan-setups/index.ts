
// Server scanner phase 2: creates A/A+ paper setups (SMC/CISD/TopG) every
// minute on Supabase so Telegram/push alerts fire with the app closed.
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
// OANDA fallback (token = Supabase secret, never in repo): used only
// when TradingView price fails. Spot scale matches app/TV scale.
const OANDA_INST:Record<string,string>={gold:"XAU_USD",us100:"NAS100_USD",spx:"SPX500_USD"};
async function oandaPrice(id:string):Promise<number>{
 const token=Deno.env.get("OANDA_TOKEN"),account=Deno.env.get("OANDA_ACCOUNT_ID");
 if(!token||!account)return 0;
 const host=Deno.env.get("OANDA_ENV")==="live"?"api-fxtrade.oanda.com":"api-fxpractice.oanda.com";
 try{
  const r=await fetch(`https://${host}/v3/accounts/${account}/pricing?instruments=${OANDA_INST[id]}`,
   {headers:{Authorization:"Bearer "+token}});
  if(!r.ok)return 0;
  const p=(await r.json())?.prices?.[0];
  const bid=+(p?.bids?.[0]?.price||0),ask=+(p?.asks?.[0]?.price||0);
  return bid>0&&ask>0?(bid+ask)/2:0;
 }catch(e){console.log("oanda price failed",id,String(e));return 0;}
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
 const STRAT_ON:any={smc:cfg?.smc!==false,cisd:cfg?.trend!==false,topg:cfg?.topg!==false}; // cisd toggle reuses app_settings.trend column
 const trades=(rows??[]).map((r:any)=>r.data).filter(Boolean);
 const dayStart=new Date();dayStart.setHours(0,0,0,0);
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
  let price=tv?tv.price:0,feedSource="tradingview";
  if(!price){price=await oandaPrice(m.id);if(price)feedSource="oanda";}
  if(!price&&candles.length){price=candles[candles.length-1].c;feedSource="yahoo";}
  if(!price){summary[m.id]="no data";continue;}
  // Neutral reads if TV down: bias NEUTRAL, no half-risk penalty.
  const reads=tv?tv.reads:["3m","5m","15m","1h","4h"].map(label=>({label,e9:price,e21:price,rsi:50,mh:0,atr:0,score:0}));
  const plans:any[]=[];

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
  summary[m.id]={price,feedSource,candles:candles.length,plans:plans.map((p:any)=>p.strategy+":"+p.grade+p.dir)};
  for(const pl of plans){
   if(pl.grade!=="A"&&pl.grade!=="A+")continue;
   await setupAlert(m,pl,pl.name);
   const open=trades.find((t:any)=>t.market===m.id&&t.strategy===pl.strategy&&(t.status==="pending"||t.status==="running"));
   if(open)continue;
   if(pl.strategy==="topg"&&topgToday+created.filter(x=>x.includes("-topg-")).length>=2)continue; // TopG max 2/day
   if(pl.strategy==="cisd"&&cisdToday+created.filter(x=>x.includes("-cisd-")).length>=2)continue; // CISD max 2/day
   const id=m.id+"-"+pl.strategy+"-"+pl.dir+"-"+(pl.zoneTime||Math.round(pl.entry*100));
   if(trades.some((t:any)=>t.id===id))continue;
   const trade={id,market:m.id,strategy:pl.strategy,rr:pl.rr,dir:pl.dir,grade:pl.grade,entry:pl.entry,
    sl:pl.sl,tp:pl.tp,size:pl.size,openedAt:Date.now(),status:"pending",be:false,beR:pl.beR||1,partialR:pl.partialR||null,partialTaken:false,
    zoneTime:pl.zoneTime||null,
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
