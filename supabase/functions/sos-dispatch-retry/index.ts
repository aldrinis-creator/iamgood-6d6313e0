// Safety net for SOS delivery. Replaces the pg_cron "sos-dispatch-safety-net" job,
// whose vault key no longer matches the real service-role key (every call = 401).
// Runs every minute from the managed scheduler: finds ACTIVE SOS events from the last
// 30 minutes that have no delivery attempt and calls send-sos-alert with the real
// service-role key. send-sos-alert is idempotent, so this can never double-send.
import { createClient } from "npm:@supabase/supabase-js@2";
import { isCronRequest } from "../_shared/guard.ts";

Deno.serve(async (req) => {
  if (!isCronRequest(req)) return new Response("Unauthorized", { status: 401 });

  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(url, key);

  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  // Give the normal dispatch 20s head start so we don't race it.
  const notAfter = new Date(Date.now() - 20 * 1000).toISOString();

  const { data: events, error } = await supabase
    .from("sos_events")
    .select("id, user_id")
    .eq("status", "active")
    .gte("created_at", since)
    .lte("created_at", notAfter);
  if (error) {
    console.error("[sos-dispatch-retry] query failed:", error.message);
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }

  let retried = 0;
  for (const ev of events ?? []) {
    const { count } = await supabase
      .from("sos_message_attempts")
      .select("id", { count: "exact", head: true })
      .eq("sos_event_id", ev.id);
    if ((count ?? 0) > 0) continue;

    const res = await fetch(`${url}/functions/v1/send-sos-alert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
      body: JSON.stringify({ sos_event_id: ev.id }),
    });
    const text = (await res.text()).slice(0, 200);
    console.log(`[sos-dispatch-retry] ${ev.id}: HTTP ${res.status} ${text}`);
    retried++;
  }

  return new Response(JSON.stringify({ checked: events?.length ?? 0, retried }), {
    headers: { "Content-Type": "application/json" },
  });
});
