import { describe, expect, it, vi } from "vitest";
import { resolveRecoveredAutoSos } from "../../supabase/functions/check-missed-checkins/recovery";

function client(checkIns: { id: string }[] = [{ id: "response" }]) {
  const sos = { select: vi.fn(), eq: vi.fn(), then: undefined as any };
  sos.select.mockReturnValue(sos);
  sos.eq.mockReturnValue(sos);
  sos.then = (resolve: any) => Promise.resolve({ data: [{ id: "sos", user_id: "ward", created_at: "2026-12-08T07:30:00Z" }], error: null }).then(resolve);
  const ci: any = {};
  for (const name of ["select", "eq", "in", "gte", "order"]) ci[name] = vi.fn().mockReturnValue(ci);
  ci.limit = vi.fn().mockResolvedValue({ data: checkIns, error: null });
  const rpc = vi.fn().mockResolvedValue({ data: 1, error: null });
  return { from: vi.fn((table: string) => table === "sos_events" ? sos : ci), rpc, sos, ci };
}

describe("missed-check-in SOS backup recovery", () => {
  it("only looks for active missed-check-in events and responses after the alert", async () => {
    const db = client();
    await resolveRecoveredAutoSos(db);
    expect(db.sos.eq).toHaveBeenCalledWith("status", "active");
    expect(db.sos.eq).toHaveBeenCalledWith("trigger_type", "missed_checkin");
    expect(db.ci.in).toHaveBeenCalledWith("status", ["responded", "late"]);
    expect(db.ci.gte).toHaveBeenCalledWith("responded_at", "2026-12-08T07:30:00Z");
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("resolve_missed_checkin_sos", { p_check_in_id: "response" });
  });
  it("does not resolve an SOS when no later response exists", async () => {
    const db = client([]);
    await resolveRecoveredAutoSos(db);
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it("keeps a user-triggered sweep scoped to that ward", async () => {
    const db = client();
    await resolveRecoveredAutoSos(db, "ward");
    expect(db.sos.eq).toHaveBeenCalledWith("user_id", "ward");
  });
});