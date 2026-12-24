// Market Monitor Web Push sender.
// - GET  ?action=vapid            -> { publicKey } (generates+stores VAPID once)
// - POST {type:"setup",key,title,body}   (authenticated user; deduped by key)
// - POST DB webhook payload for public.server_trades insert/update
//        (Authorization: Bearer <service role key> set in webhook headers)
// Sends to every push_subscriptions row; prunes dead endpoints (404/410).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const db = createClient(SB_URL, SERVICE);
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function vapid() {
  const { data } = await db.from("push_config").select("*").eq("id", 1).maybeSingle();
  if (data) return data;
  const keys = webpush.generateVAPIDKeys();
  const row = { id: 1, vapid_public: keys.publicKey, vapid_private: keys.privateKey };
  const { error } = await db.from("push_config").insert(row);
  if (error) { // lost a race: read the winner
    const { data: again, error: readErr } = await db.from("push_config").select("*").eq("id", 1).maybeSingle();
    if (again) return again;
    throw new Error("push_config insert failed: " + error.message + " | read: " + (readErr?.message ?? "no row"));
  }
  return row;
}

async function claimEvent(key: string): Promise<boolean> {
  const { error } = await db.from("push_events").insert({ key });
  return !error; // duplicate key -> already sent
}

// Telegram mirror: same alerts to Shammas's Telegram bot (if secrets set).
// TELEGRAM_CHAT_ID may hold several chat IDs separated by commas, e.g.
// his personal chat plus the members group/channel (-100...), so every
// member of the group/channel receives the alert.
async function telegramSend(title: string, body: string) {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const chatIds = (Deno.env.get("TELEGRAM_CHAT_ID") || "")
    .split(",").map((x) => x.trim()).filter(Boolean);
  if (!token || !chatIds.length) return false;
  let anyOk = false;
  for (const chatId of chatIds) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: `${title}\n${body}` }),
      });
      if (!r.ok) console.log("telegram failed", chatId, r.status, await r.text());
      anyOk = anyOk || r.ok;
    } catch (e) { console.log("telegram error", chatId, String(e)); }
  }
  return anyOk;
}

async function broadcast(title: string, body: string, tag: string, telegramAllowed = true) {
  const telegram = telegramAllowed ? await telegramSend(title, body) : false;
  const v = await vapid();
  webpush.setVapidDetails("mailto:admin@market-monitor.app", v.vapid_public, v.vapid_private);
  const { data: subs } = await db.from("push_subscriptions").select("*");
  let sent = 0, pruned = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, tag, url: "./" }),
        { TTL: 3600, urgency: "high" },
      );
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      console.log("push failed", code, String((e as Error).message ?? e));
      if (code === 404 || code === 410) {
        await db.from("push_subscriptions").delete().eq("endpoint", s.endpoint);
        pruned++;
      }
    }
  }
  const result = { sent, pruned, total: subs?.length ?? 0, telegram };
  console.log("broadcast", tag, JSON.stringify(result));
  return result;
}

async function inNewsWindow(): Promise<boolean> {
  try {
    const r = await fetch("https://nfs.faireconomy.media/ff_calendar_thisweek.json");
    if (!r.ok) return false;
    const data = await r.json();
    const now = Date.now();
    return data.some((e: { impact: string; country: string; date: string }) =>
      (e.impact === "High" || e.impact === "Medium") && e.country === "USD" &&
      now >= new Date(e.date).getTime() - 30 * 60000 &&
      now <= new Date(e.date).getTime() + 15 * 60000);
  } catch { return false; }
}

const fmt = (n: number) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// deno-lint-ignore no-explicit-any
function tradeEvent(rec: any, old: any): { key: string; title: string; body: string } | null {
  const t = rec?.data; if (!t?.id) return null;
  const o = old?.data;
  const name = t.market === "gold" ? "Gold" : t.market === "us100" ? "US100" : "S&P 500";
  const strat = t.strategy === "bos" ? "⚡ SMSFX BOS 1m" : t.strategy === "smc" ? "🧠 SMC Sweep + FVG 3R" : t.strategy === "topg" ? "🎯 TopG TJL/QML A+ (Gold)" : "📈 Trend A/A+";
  const card = (note: string) =>
    `${name} ${t.dir === "LONG" ? "🟢 LONG" : "🔴 SHORT"} · Grade ${t.grade || "A"}\n` +
    `${strat} · ${(t.rr || 1.67).toFixed(2)}R target\n` +
    `🎯 Entry ${fmt(t.entry)}\n🛑 Stop-loss ${fmt(t.sl)}\n✅ Take-profit ${fmt(t.tp)}` +
    (t.biasAgainst ? `\n⚠️ Against market bias — Half risk — 0.5%` : "") +
    `\n${note}`;
  if (t.status === "running" && o?.status !== "running" && !t.be)
    return { key: `${t.id}:running`, title: "▶️ TRADE RUNNING", body: card("Entry reached — trade is live.") };
  if (t.status === "running" && t.be && !o?.be)
    return { key: `${t.id}:be`, title: `🛡️ ${t.bePips ? "+" + t.bePips + " PIPS" : "1:1"} — MOVE TO BREAKEVEN`,
      body: card(`Price reached ${t.bePips ? "+" + t.bePips + " pips" : "+1R"}. Move stop-loss to entry ${fmt(t.entry)} — trade is now risk-free.`) };
  if (t.status === "win" && o?.status !== "win")
    return { key: `${t.id}:win`, title: t.strategy === "bos" ? "🎯 FULL TP +100 PIPS" : `✅ TRADE WIN +${(t.resultR ?? t.rr ?? 1.67).toFixed(2)}R`,
      body: card("Take-profit reached.") };
  if (t.status === "loss" && o?.status !== "loss")
    return { key: `${t.id}:loss`, title: "❌ TRADE LOSS -1R", body: card("Stop-loss reached.") };
  if (t.status === "be" && o?.status !== "be")
    return { key: `${t.id}:be-close`, title: "🟡 BREAKEVEN 0R", body: card("Closed at entry — no loss.") };
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  if (req.method === "GET" && url.searchParams.get("action") === "vapid") {
    try {
      const v = await vapid();
      return json({ publicKey: v.vapid_public });
    } catch (e) {
      return json({ error: String((e as Error).message ?? e) }, 500);
    }
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const payload = await req.json().catch(() => null);
  if (!payload) return json({ error: "bad json" }, 400);

  // DB webhook: server_trades changed
  if (payload.table === "server_trades" && payload.record) {
    const auth = req.headers.get("authorization") || "";
    if (auth !== `Bearer ${SERVICE}`) return json({ error: "unauthorized" }, 401);
    const ev = tradeEvent(payload.record, payload.old_record);
    if (!ev) return json({ skipped: "no event" });
    if (ev.key.endsWith(":running") && await inNewsWindow())
      return json({ skipped: "news window" });
    if (!await claimEvent(ev.key)) return json({ skipped: "duplicate" });
    return json(await broadcast(ev.title, ev.body, ev.key));
  }

  // Setup alert from a signed-in user's app (deduped globally by key)
  if (payload.type === "setup" && payload.key && payload.title) {
    const auth = req.headers.get("authorization") || "";
    if (auth !== `Bearer ${SERVICE}`) {
      const userDb = createClient(SB_URL, ANON, { global: { headers: { Authorization: auth } } });
      const { data: { user } } = await userDb.auth.getUser();
      if (!user) return json({ error: "unauthorized" }, 401);
    }
    if (await inNewsWindow()) return json({ skipped: "news window" });
    if (!await claimEvent("setup:" + payload.key)) return json({ skipped: "duplicate" });
    const isAplus = /A\+/.test(String(payload.key||"")) || /A\+/.test(String(payload.title||"") + " " + String(payload.body || "")) || payload.grade==="A+";
    // Telegram: A+ setups only (Shammas 2026-12-24). Web Push unchanged. Trade entry/BE/TP/SL Telegram unchanged.
    return json(await broadcast(String(payload.title).slice(0, 120), String(payload.body || "").slice(0, 1000), "setup:" + payload.key, isAplus));
  }

  return json({ error: "unknown payload" }, 400);
});
