// Server-side trade manager: runs every minute (pg_cron), so paper trades
// enter / breakeven / close and Telegram+push alerts fire even when the
// app is closed on every phone. Webhook on server_trades sends the alerts.
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(SB_URL, SERVICE);


const YAHOO: Record<string, string> = { gold: "GC=F", us100: "NQ=F", spx: "ES=F" };
async function prices(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [market, y] of Object.entries(YAHOO)) {
    try {
      const r = await fetch(
        "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(y) + "?interval=1m&range=1d",
        { headers: { "User-Agent": "Mozilla/5.0" } },
      );
      const d = await r.json();
      const v = +(d?.chart?.result?.[0]?.meta?.regularMarketPrice || 0);
      if (v > 0) out[market] = v;
    } catch (e) { console.log("yahoo price failed", market, String(e)); }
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
    const maxAge = t.strategy === "smc" ? 6 * 3600e3
      : t.strategy === "bos" ? 60 * 60e3 : 4 * 3600e3;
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
    if (r >= (t.beR || 1) && !t.be) { t.be = true; changed = true; }
    const tpHit = long ? price >= t.tp : price <= t.tp;
    const slHit = long ? price <= t.sl : price >= t.sl;
    const beHit = t.be && (long ? price <= t.entry : price >= t.entry);
    if (tpHit || slHit || beHit) {
      t.status = tpHit ? "win" : beHit && !slHit ? "be" : "loss";
      t.closedAt = now; t.closePrice = price;
      t.resultR = t.status === "win" ? (t.rr || 1.67) : t.status === "be" ? 0 : -1;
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
