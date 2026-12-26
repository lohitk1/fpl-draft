// Supabase Edge Function, invoked every minute by pg_cron (see ../../migrations).
// Needs a Discord webhook: the DISCORD_WEBHOOK secret, or the "discord_webhook" row in notify_config. Body {"dry": true} reports what would be sent without sending or saving.
import { type Fetcher, runOnce, type State } from "./core.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const secretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
const KEY: string = secretKeys ? JSON.parse(secretKeys)["default"] : Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const LOCK_SECONDS = 120;
const OUTBOX_MAX_AGE = 6 * 3600; // don't deliver alerts older than this
const SEND_BUDGET_MS = 60_000;

type Message = { at: number; text: string };

async function db(path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { apikey: KEY, "Content-Type": "application/json", Prefer: "return=representation" };
  if (!KEY.startsWith("sb_")) headers.Authorization = `Bearer ${KEY}`; // legacy JWT key
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, headers });
  if (!r.ok) throw new Error(`database ${r.status}: ${await r.text()}`);
  return await r.json();
}

const fetchJson: Fetcher = async (url) => {
  const ua = url.includes("espn.com") ? "fpl-notify" : "Mozilla/5.0"; // ESPN's public API needs no browser header
  const r = await fetch(url, { headers: { "User-Agent": ua }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`${r.status} from ${url}`);
  }
  return await r.json();
};

const save = (fields: Record<string, unknown>) =>
  db("notify_state?id=eq.1", { method: "PATCH", body: JSON.stringify({ ...fields, updated_at: new Date().toISOString() }) });

const discordWebhook = async (): Promise<string | undefined> =>
  Deno.env.get("DISCORD_WEBHOOK") ?? (await db("notify_config?key=eq.discord_webhook&select=value"))[0]?.value;

/** Sends queued messages in order, removing each once delivered. Whatever is left is retried next minute. */
async function deliver(webhook: string, outbox: Message[]) {
  const started = Date.now();
  let sent = 0;
  while (outbox.length && Date.now() - started < SEND_BUDGET_MS) {
    const r = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "fpl-notify" },
      body: JSON.stringify({ content: outbox[0].text.slice(0, 2000) }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.text();
    if (r.status === 429) { // rate limited: wait as long as Discord asks
      const wait = Number(JSON.parse(body || "{}").retry_after ?? 1);
      if (wait > 10) break;
      await new Promise((ok) => setTimeout(ok, wait * 1000 + 100));
      continue;
    }
    if (!r.ok) {
      console.error(`discord ${r.status}: ${body.slice(0, 200)}`);
      if (r.status !== 400) break; // keep it; a 400 can never succeed, so drop that one
    } else sent++;
    outbox.shift();
  }
  return sent;
}

Deno.serve(async (req: Request) => {
  try {
    const [config] = await db("notify_config?key=eq.token&select=value");
    if (!config || req.headers.get("x-notify-key") !== config.value) return new Response("unauthorized", { status: 401 });
    const body = await req.json().catch(() => ({}));
    const now = Date.now() / 1000;

    if (body.dry) {
      const [row] = await db("notify_state?id=eq.1&select=state");
      const result = await runOnce(row.state, now, fetchJson);
      return Response.json({ dry: true, gw: result.gw, next: result.next, alerts: result.alerts, webhookSet: !!(await discordWebhook()) });
    }

    const webhook = await discordWebhook();
    if (!webhook) return Response.json({ skipped: "no Discord webhook set" });

    if (body.test) {
      const sent = await deliver(webhook, [{ at: now, text: "**✅ FPL alerts connected**\nSent from Supabase. If you see this, notifications work." }]);
      return Response.json({ test: true, sent });
    }

    // one run at a time: take the lock only if it has expired
    const locked = await db(`notify_state?id=eq.1&locked_until=lt.${new Date().toISOString()}`, {
      method: "PATCH",
      body: JSON.stringify({ locked_until: new Date(Date.now() + LOCK_SECONDS * 1000).toISOString() }),
    });
    if (!locked.length) return Response.json({ skipped: "another run is active" });

    try {
      let state: State = locked[0].state;
      let outbox: Message[] = state.outbox ?? [];
      let alerts = 0;
      if (now >= (state._next ?? 0) - 30) {
        const result = await runOnce(state, now, fetchJson);
        state = result.state;
        alerts = result.alerts.length;
        outbox = [...outbox, ...result.alerts.map(([t, m]) => ({ at: now, text: `**${t}**\n${m}` }))];
      } else if (!outbox.length) {
        return Response.json({ idle: true, next: state._next });
      }
      outbox = outbox.filter((m) => now - m.at < OUTBOX_MAX_AGE);
      state.outbox = outbox;
      await save({ state }); // saved before sending, so a crash cannot lose queued alerts
      const sent = await deliver(webhook, outbox);
      await save({ state: { ...state, outbox } });
      return Response.json({ alerts, sent, queued: outbox.length, next: state._next });
    } finally {
      await save({ locked_until: new Date(0).toISOString() });
    }
  } catch (e) {
    console.error(e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
