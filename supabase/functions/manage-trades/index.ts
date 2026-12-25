// Server-side trade manager: runs every minute (pg_cron), so paper trades
// enter / breakeven / close and Telegram+push alerts fire even when the
// app is closed on every phone. Webhook on server_trades sends the alerts.
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(SB_URL, SERVICE);


// App-scale spot symbols (same as the app / scan-setups tvReads).
// Yahoo futures (GC=F/NQ=F/ES=F) sit on a different scale and must not
// manage app-scale trades.
const TV: Record<string, string> = { gold: "OANDA:XAUUSD", us100: "FOREXCOM:NAS100", spx: "SP:SPX" };
// OANDA fallback (token = Supabase secret, never in repo) for markets
// TradingView fails on. Spot scale matches app scale; 5% scale guard
// below still applies before any trade is managed.
const OANDA_INST: Record<string, string> = { gold: "XAU_USD", us100: "NAS100_USD", spx: "SPX500_USD" };
async function oandaPrices(missing: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const token = Deno.env.get("OANDA_TOKEN"), account = Deno.env.get("OANDA_ACCOUNT_ID");
  if (!token || !account || !missing.length) return out;
  const host = Deno.env.get("OANDA_ENV") === "live" ? "api-fxtrade.oanda.com" : "api-fxpractice.oanda.com";
  try {
    const inst = missing.map((m) => OANDA_INST[m]).join(",");
    const r = await fetch(`https://${host}/v3/accounts/${account}/pricing?instruments=${inst}`,
      { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) return out;
    const d = await r.json();
    for (const p of d.prices || []) {
      const id = Object.keys(OANDA_INST).find((k) => OANDA_INST[k] === p.instrument);
      const bid = +(p.bids?.[0]?.price || 0), ask = +(p.asks?.[0]?.price || 0);
      if (id && bid > 0 && ask > 0) out[id] = (bid + ask) / 2;
    }
  } catch (e) { console.log("oanda prices failed", String(e)); }
  return out;
}
async function prices(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [market, sym] of Object.entries(TV)) {
    try {
      const r = await fetch(
        "https://scanner.tradingview.com/symbol?symbol=" + encodeURIComponent(sym) + "&fields=close",
      );
      const d = await r.json();
      const v = +(d?.close || 0);
      if (v > 0) out[market] = v;
    } catch (e) { console.log("tv price failed", market, String(e)); }
  }
  const missing = Object.keys(TV).filter((m) => !out[m]);
  if (missing.length) {
    const fb = await oandaPrices(missing);
    for (const m of missing) if (fb[m] > 0) { out[m] = fb[m]; console.log("oanda fallback price", m, fb[m]); }
  }
  return out;
}

function inNewsWindowSync(events: { impact: string; country: string; date: string }[]) {
  const now = Date.now();
  return events.some((e) =>
    (e.impact === "High" || e.impact === "Medium") && e.country === "USD" &&
    now >= new Date(e.date).getTime() - 30 * 60000 &&
    now <= new Date(e.date).getTime() + 15 * 60000);
}

// deno-lint-ignore no-explicit-any
function manage(t: any, price: number, news: boolean): boolean {
  const now = Date.now();
  const long = t.dir === "LONG";
  if (t.status === "pending") {
    const maxAge = t.strategy === "cisd" ? (t.market === "gold" ? 24 * 3600e3 : 6 * 3600e3)
      : t.strategy === "smc" ? 6 * 3600e3
      : t.strategy === "topg" ? 2 * 3600e3 : 4 * 3600e3;
    const ranAway = long ? price >= t.tp : price <= t.tp;
    if (now - (t.openedAt || 0) > maxAge || ranAway) {
      t.status = "expired"; t.expiredAt = now; return true;
    }
    const hit = long ? price <= t.entry : price >= t.entry;
    if (hit && news) { t.status = "expired"; t.expiredAt = now; return true; }
    if (hit) { t.status = "running"; t.activatedAt = now; return true; }
    return false;
  }
  if (t.status === "running") {
    const risk = Math.abs(t.entry - t.sl);
    const r = risk ? (long ? price - t.entry : t.entry - price) / risk : 0;
    let changed = false;
    if (t.partialR && r >= t.partialR && !t.partialTaken) { t.partialTaken = true; t.partialDone = true; t.be = true; changed = true; }
    if (r >= (t.beR || 1) && !t.be) { t.be = true; changed = true; }
    const tpHit = long ? price >= t.tp : price <= t.tp;
    const slHit = long ? price <= t.sl : price >= t.sl;
    const beHit = t.be && (long ? price <= t.entry : price >= t.entry);
    if (tpHit || slHit || beHit) {
      t.status = tpHit ? "win" : beHit && !slHit ? "be" : "loss";
      t.closedAt = now; t.closePrice = price;
      t.resultR = t.partialTaken ? (t.status === "win" ? 0.5*t.partialR+0.5*(t.rr||3) : t.status === "be" ? 0.5*t.partialR : 0.5*t.partialR-0.5) : (t.status === "win" ? (t.rr || 1.67) : t.status === "be" ? 0 : -1); if(t.partialTaken&&t.resultR>0)t.status="win";
      return true;
    }
    return changed;
  }
  return false;
}

Deno.serve(async (req) => {
  const auth = req.headers.get("authorization") || "";
  let authorized = auth === `Bearer ${SERVICE}`;
  if (!authorized) {
    // pg_cron calls with a random secret stored in cron_config (service-role only table).
    const hdr = req.headers.get("x-cron-secret") || "";
    if (hdr) {
      const { data } = await db.from("cron_config").select("secret").eq("id", 1).maybeSingle();
      authorized = !!data && hdr === data.secret;
    }
  }
  if (!authorized) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }
  const px = await prices();
  let news = false;
  try {
    const r = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json");
    if (r.ok) news = inNewsWindowSync(await r.json());
  } catch { /* ignore */ }

  const { data: rows, error } = await db.from("server_trades").select("*");
  if (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }
  let updated = 0;
  for (const row of rows ?? []) {
    const t = row.data;
    if (!t || (t.status !== "pending" && t.status !== "running")) continue;
    const price = px[t.market];
    if (!price) continue;
    // Scale guard: never manage a trade with a price on a different scale.
    if (t.entry && Math.abs(price - t.entry) / t.entry > 0.05) {
      console.log("scale guard skip", t.id, price, t.entry); continue;
    }
    if (manage(t, price, news)) {
      const { error: upErr } = await db.from("server_trades")
        .update({ data: t, updated_at: new Date().toISOString() })
        .eq("id", row.id);
      if (!upErr) updated++;
      else console.log("update failed", row.id, upErr.message);
    }
  }
  const result = { prices: px, news, updated, checked: rows?.length ?? 0 };
  console.log("manage-trades", JSON.stringify(result));
  return new Response(JSON.stringify(result), {
    headers: { "Content-Type": "application/json" },
  });
});
