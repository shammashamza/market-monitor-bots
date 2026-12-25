// OANDA price fallback proxy: token stays server-side (Supabase secret).
// Deploy with Verify JWT ON (default): app calls with anon key or user JWT.
// Secrets required: OANDA_TOKEN, OANDA_ACCOUNT_ID. Optional OANDA_ENV=live
// (default practice). Returns mid prices only, no account data.
const CORS={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS"};
const INSTRUMENTS:Record<string,string>={gold:"XAU_USD",us100:"NAS100_USD",spx:"SPX500_USD"};
Deno.serve(async(req)=>{
 if(req.method==="OPTIONS")return new Response(null,{headers:CORS});
 const token=Deno.env.get("OANDA_TOKEN"),account=Deno.env.get("OANDA_ACCOUNT_ID");
 if(!token||!account)return new Response(JSON.stringify({error:"oanda not configured"}),
  {status:503,headers:{...CORS,"Content-Type":"application/json"}});
 const host=Deno.env.get("OANDA_ENV")==="live"?"api-fxtrade.oanda.com":"api-fxpractice.oanda.com";
 const inst=Object.values(INSTRUMENTS).join(",");
 try{
  const r=await fetch(`https://${host}/v3/accounts/${account}/pricing?instruments=${inst}`,
   {headers:{Authorization:"Bearer "+token}});
  if(!r.ok)return new Response(JSON.stringify({error:"oanda "+r.status}),
   {status:502,headers:{...CORS,"Content-Type":"application/json"}});
  const d=await r.json();const prices:Record<string,number>={};
  for(const p of d.prices||[]){
   const id=Object.keys(INSTRUMENTS).find(k=>INSTRUMENTS[k]===p.instrument);
   const bid=+(p.bids?.[0]?.price||0),ask=+(p.asks?.[0]?.price||0);
   if(id&&bid>0&&ask>0)prices[id]=(bid+ask)/2;
  }
  return new Response(JSON.stringify({source:"oanda",prices,time:Date.now()}),
   {headers:{...CORS,"Content-Type":"application/json"}});
 }catch(e){
  return new Response(JSON.stringify({error:String(e)}),
   {status:502,headers:{...CORS,"Content-Type":"application/json"}});
 }
});
