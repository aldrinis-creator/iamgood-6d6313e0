import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { ensureAudioReady, playVoiceReminder } from "@/lib/audioAlerts";
import { formatISTDateTime } from "@/lib/istTime";

/**
 * Guardian-side SOS alarm.
 *
 * Shows a full-screen, flashing, bold "🆘 SOS" takeover with a looping siren for as
 * long as any of the guardian's wards has an ACTIVE sos_events row — whether it was
 * raised manually or by the T+60 missed check-in auto-SOS.
 *
 * - Deliberately NOT routed through popupQueue / the post-login quiet period: SOS is exempt.
 * - Persistent: the only ways it goes away are the ward cancelling, a guardian resolving,
 *   or the row leaving `active`. "Silence" mutes sound for 2 min and then it resumes.
 * - Re-checks the database on mount, every 15s, on tab focus/visible, on network
 *   reconnect and on a service-worker push — so a phone that was off/offline raises
 *   the alarm the moment the app comes back and the SOS is still unresolved.
 */

interface SosAlarm {
  id: string;
  userId: string;
  wardName: string;
  wardPhone: string | null;
  triggerType: string;
  triggeredAt: string;
}

const POLL_MS = 15_000;
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const SILENCE_MS = 2 * 60 * 1000;
const VOICE_EVERY_MS = 20_000;

const reasonLabel = (t: string) =>
  t === "missed_checkin" ? "Missed check-in — no response or activity for 1 hour" : "Manual SOS";

const GuardianSOSAlarmOverlay = () => {
  const { session } = useAuth();
  const navigate = useNavigate();
  const uid = session?.user?.id;

  const [alarms, setAlarms] = useState<SosAlarm[]>([]);
  const [silencedUntil, setSilencedUntil] = useState(0);
  const [now, setNow] = useState(Date.now());

  const ctxRef = useRef<AudioContext | null>(null);
  const wakeLockRef = useRef<any>(null);

  // ── Load active SOS events for all of this guardian's wards ──
  const refresh = useCallback(async () => {
    if (!uid) return;
    try {
      const { data: links } = await supabase
        .from("guardians")
        .select("user_id")
        .eq("guardian_user_id", uid)
        .eq("status", "accepted");
      const wardIds = [...new Set((links ?? []).map((l: any) => l.user_id as string))];
      if (!wardIds.length) { setAlarms([]); return; }

      const { data: sos } = await supabase
        .from("sos_events")
        .select("id, user_id, trigger_type, triggered_at")
        .in("user_id", wardIds)
        .eq("status", "active")
        .gte("triggered_at", new Date(Date.now() - LOOKBACK_MS).toISOString())
        .order("triggered_at", { ascending: false });

      if (!sos?.length) { setAlarms([]); return; }

      const { data: profs } = await supabase
        .from("profiles")
        .select("id, full_name, phone")
        .in("id", [...new Set(sos.map((s: any) => s.user_id as string))]);
      const byId = new Map<string, any>((profs ?? []).map((p: any) => [p.id, p]));

      setAlarms(
        sos.map((s: any) => ({
          id: s.id,
          userId: s.user_id,
          wardName: byId.get(s.user_id)?.full_name || "Your ward",
          wardPhone: byId.get(s.user_id)?.phone || null,
          triggerType: s.trigger_type,
          triggeredAt: s.triggered_at,
        })),
      );
    } catch (e) {
      console.error("[SOSAlarm] refresh failed", e);
    }
  }, [uid]);

  // ── Triggers: mount, poll, focus/visible, reconnect, realtime, SW push ──
  useEffect(() => {
    if (!uid) return;
    refresh();
    const poll = setInterval(refresh, POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    const onOnline = () => refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onOnline);
    window.addEventListener("online", onOnline);

    const onSwMessage = (e: MessageEvent) => { if (e.data?.kind === "sos") refresh(); };
    navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

    // RLS limits what a guardian can receive here to their own wards.
    const channel = supabase
      .channel(`guardian-sos-alarm-${uid}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "sos_events" }, () => refresh())
      .subscribe();

    return () => {
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onOnline);
      window.removeEventListener("online", onOnline);
      navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
      supabase.removeChannel(channel);
    };
  }, [uid, refresh]);

  // Tick so the "silenced" state expires and the elapsed timer updates.
  useEffect(() => {
    if (!alarms.length) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [alarms.length]);

  const active = alarms.length > 0;
  const silenced = now < silencedUntil;

  // ── Siren (WebAudio), looping until resolved or silenced ──
  useEffect(() => {
    if (!active || silenced) return;
    let stopped = false;
    let osc: OscillatorNode | null = null;
    let gain: GainNode | null = null;
    let sweep: ReturnType<typeof setInterval> | null = null;

    const start = async () => {
      const ready = await ensureAudioReady();
      if (stopped) return;
      try {
        const ctx = ctxRef.current ?? new AudioContext();
        ctxRef.current = ctx;
        if (ctx.state === "suspended") await ctx.resume();
        if (!ready && ctx.state !== "running") return; // will start on first touch, see below
        osc = ctx.createOscillator();
        gain = ctx.createGain();
        osc.type = "square";
        gain.gain.value = 0.6;
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        let hi = true;
        const toggle = () => {
          if (!osc) return;
          osc.frequency.setValueAtTime(hi ? 960 : 640, ctx.currentTime);
          hi = !hi;
        };
        toggle();
        sweep = setInterval(toggle, 450);
      } catch (e) {
        console.error("[SOSAlarm] siren failed", e);
      }
    };
    start();

    // Browsers block audio until a gesture; retry on the first touch/click.
    const retry = () => { if (!osc && !stopped) start(); };
    window.addEventListener("pointerdown", retry, { once: true });

    return () => {
      stopped = true;
      window.removeEventListener("pointerdown", retry);
      if (sweep) clearInterval(sweep);
      try { osc?.stop(); osc?.disconnect(); gain?.disconnect(); } catch { /* ignore */ }
    };
  }, [active, silenced]);

  // ── Spoken line + vibration loop ──
  useEffect(() => {
    if (!active || silenced) return;
    const name = alarms[0]?.wardName ?? "Your ward";
    const speak = () => { playVoiceReminder(`S O S alert! ${name} needs help immediately.`); };
    speak();
    const v = setInterval(speak, VOICE_EVERY_MS);
    const buzz = () => navigator.vibrate?.([800, 300, 800, 300, 800]);
    buzz();
    const b = setInterval(buzz, 3500);
    return () => { clearInterval(v); clearInterval(b); navigator.vibrate?.(0); };
  }, [active, silenced, alarms]);

  // ── Keep the screen on + flash the tab title while active ──
  useEffect(() => {
    if (!active) return;
    const original = document.title;
    let on = true;
    const t = setInterval(() => {
      document.title = on ? "🆘 SOS — RESPOND NOW" : original;
      on = !on;
    }, 800);

    const lock = async () => {
      try {
        wakeLockRef.current = await (navigator as any).wakeLock?.request?.("screen");
      } catch { /* not supported / denied */ }
    };
    lock();
    const reacquire = () => { if (document.visibilityState === "visible") lock(); };
    document.addEventListener("visibilitychange", reacquire);

    return () => {
      clearInterval(t);
      document.title = original;
      document.removeEventListener("visibilitychange", reacquire);
      try { wakeLockRef.current?.release?.(); } catch { /* ignore */ }
      wakeLockRef.current = null;
    };
  }, [active]);

  const resolve = async (a: SosAlarm) => {
    await supabase
      .from("sos_events")
      .update({ status: "resolved", resolved_at: new Date().toISOString() })
      .eq("id", a.id);
    const resolverName = session?.user?.user_metadata?.full_name || "Guardian";
    await supabase.rpc("insert_notifications_deduped", {
      p_notifications: [{
        user_id: a.userId,
        title: "✅ SOS Resolved by Guardian",
        message: `${resolverName} has resolved your SOS alert.`,
        type: "sos_resolved",
      }],
    });
    refresh();
  };

  if (!uid || !active) return null;

  const primary = alarms[0];
  const elapsedMin = Math.max(0, Math.floor((now - new Date(primary.triggeredAt).getTime()) / 60000));

  return (
    <div className="sos-alarm-flash fixed inset-0 z-[1000] flex flex-col items-center justify-center p-5 text-center" role="alertdialog" aria-live="assertive" aria-label="Emergency SOS">
      <style>{`
        @keyframes sosFlash { 0%,49% { background:#b00000; } 50%,100% { background:#ff1a1a; } }
        @keyframes sosPulse { 0%,100% { transform:scale(1); } 50% { transform:scale(1.12); } }
        .sos-alarm-flash { animation: sosFlash 0.5s steps(1) infinite; }
        .sos-alarm-icon { animation: sosPulse 0.5s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .sos-alarm-flash { animation:none; background:#c00000; } .sos-alarm-icon { animation:none; } }
      `}</style>

      <div className="sos-alarm-icon text-[96px] leading-none drop-shadow-lg">🆘</div>
      <h1 className="mt-2 text-6xl font-black tracking-widest text-white drop-shadow">SOS</h1>
      <p className="mt-4 text-3xl font-extrabold uppercase text-white leading-tight">
        {primary.wardName} needs help
      </p>
      <p className="mt-2 text-lg font-bold text-white/95">{reasonLabel(primary.triggerType)}</p>
      <p className="mt-1 text-sm font-semibold text-white/90">
        {formatISTDateTime(primary.triggeredAt)} · {elapsedMin} min ago
      </p>

      {alarms.length > 1 && (
        <p className="mt-3 rounded-lg bg-black/40 px-3 py-1 text-sm font-bold text-white">
          +{alarms.length - 1} more active SOS: {alarms.slice(1).map((a) => a.wardName).join(", ")}
        </p>
      )}

      <div className="mt-8 w-full max-w-sm space-y-3">
        {primary.wardPhone && (
          <a
            href={`tel:${primary.wardPhone}`}
            className="block w-full rounded-xl bg-white py-4 text-xl font-black text-red-700 shadow-lg active:scale-95"
          >
            📞 CALL {primary.wardName.split(" ")[0].toUpperCase()}
          </a>
        )}
        <button
          onClick={() => navigate("/guardian")}
          className="w-full rounded-xl bg-black/70 py-3 text-lg font-bold text-white active:scale-95"
        >
          📍 Open live status &amp; location
        </button>
        <button
          onClick={() => resolve(primary)}
          className="w-full rounded-xl border-2 border-white py-3 text-lg font-bold text-white active:scale-95"
        >
          ✅ I've reached them — mark resolved
        </button>
        <button
          onClick={() => setSilencedUntil(Date.now() + SILENCE_MS)}
          className="w-full py-2 text-sm font-semibold text-white/90 underline"
        >
          {silenced ? `Sound resumes in ${Math.ceil((silencedUntil - now) / 1000)}s` : "Silence sound for 2 min (alert stays on)"}
        </button>
      </div>
    </div>
  );
};

export default GuardianSOSAlarmOverlay;
