/** Backup for recovered alerts, using the same atomic rule as the check-in trigger. */
export async function resolveRecoveredAutoSos(supabase: any, scopeUserId: string | null = null): Promise<void> {
  try {
    let query = supabase.from("sos_events").select("id, user_id, created_at")
      .eq("status", "active").eq("trigger_type", "missed_checkin");
    if (scopeUserId) query = query.eq("user_id", scopeUserId);
    const { data: open, error: openError } = await query;
    if (openError) throw openError;
    for (const ev of open ?? []) {
      const { data: ci, error: checkInError } = await supabase.from("check_ins").select("id")
        .eq("user_id", ev.user_id).in("status", ["responded", "late"])
        .gte("responded_at", ev.created_at).order("responded_at", { ascending: false }).limit(1);
      if (checkInError) { console.error("[auto-sos] recovery check-in lookup failed:", checkInError.message); continue; }
      if (!ci?.length) continue;
      // The database rechecks active status and response time, resolves, audits
      // and notifies in one transaction. Concurrent sweeps cannot duplicate them.
      const { data: count, error } = await supabase.rpc("resolve_missed_checkin_sos", { p_check_in_id: ci[0].id });
      if (error) { console.error("[auto-sos] auto-resolve failed:", error.message); continue; }
      if (count) console.log(`[auto-sos] check-in ${ci[0].id}: ${count} missed-check-in SOS resolved`);
    }
  } catch (e) {
    console.error("[auto-sos] resolveRecoveredAutoSos threw:", e);
  }
}