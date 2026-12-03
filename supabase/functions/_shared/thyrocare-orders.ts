import { adminClient, ThyrocareError, type JsonObject } from "./thyrocare.ts";

/**
 * Thyrocare order helpers shared by thyrocare-health (customer actions) and thyrocare-webhook (events):
 * status mapping, syncing lab_orders from an order-details response, and copying report PDFs into our bucket.
 */

type Admin = ReturnType<typeof adminClient>;

function isObj(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function amount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

// Thyrocare order status -> the local lab_orders.status vocabulary shared with Orange
// (requested < scheduled < sample_collected < completed; cancelled is terminal).
export const LOCAL_STATUS_BY_PROVIDER: Record<string, string> = {
  ORDER_PLACED: "scheduled",
  FULFILLMENT_TASK_UN_ASSIGNED: "scheduled",
  ASSIGNED: "scheduled",
  STARTED: "scheduled",
  ARRIVED: "scheduled",
  RESCHEDULED: "scheduled",
  FULFILLMENT_TASK_PARTIALLY_DONE: "scheduled", // first of two visits; the second is still pending
  SERVICED: "sample_collected",
  UNDER_PROCESSING: "sample_collected",
  PARTIALLY_REPORTED: "sample_collected", // partial reports exist, but "completed" means ALL reports are ready
  COMPLETED: "completed",
  CANCELLED: "cancelled",
};

// Lifecycle stage names deliberately match the Orange ones, so existing screens (and the guardian view) can show them.
const STAGE_BY_PROVIDER: Record<string, string> = {
  ORDER_PLACED: "scheduled",
  FULFILLMENT_TASK_UN_ASSIGNED: "scheduled",
  RESCHEDULED: "scheduled",
  ASSIGNED: "phlebo_assigned",
  STARTED: "emedic_on_the_way", // technician is on the way
  ARRIVED: "collection_in_progress",
  FULFILLMENT_TASK_PARTIALLY_DONE: "collection_in_progress",
  SERVICED: "sample_collected",
  UNDER_PROCESSING: "sample_collected",
  PARTIALLY_REPORTED: "partial_report_available",
  COMPLETED: "report_ready",
  CANCELLED: "cancelled",
};
const STAGE_RANK: Record<string, number> = {
  initiated: 1, scheduled: 2, phlebo_assigned: 3, phlebo_accepted: 4, emedic_on_the_way: 5,
  collection_in_progress: 6, sample_collected: 7, partial_report_available: 8, report_ready: 9, cancelled: 99,
};

const LOCAL_RANK: Record<string, number> = { requested: 0, scheduled: 1, sample_collected: 2, completed: 3 };

// Technician is on the case: show the technician and the OTP only in these stages.
export const COLLECTION_PENDING = new Set(["ORDER_PLACED", "FULFILLMENT_TASK_UN_ASSIGNED", "ASSIGNED", "STARTED", "ARRIVED", "RESCHEDULED", "FULFILLMENT_TASK_PARTIALLY_DONE"]);
export const PHLEBO_VISIBLE = new Set(["ASSIGNED", "STARTED", "ARRIVED", "FULFILLMENT_TASK_PARTIALLY_DONE"]);

/** Forward-only: never move an order backwards, and never touch a cancelled one. */
export function nextLocalStatus(current: string, providerStatus: string | null): string | null {
  const next = providerStatus ? LOCAL_STATUS_BY_PROVIDER[providerStatus] : null;
  if (!next || current === "cancelled") return null;
  if (next === "cancelled") return "cancelled";
  return (LOCAL_RANK[next] ?? 0) >= (LOCAL_RANK[current] ?? 0) ? next : null;
}

/** "2026-09-07T07:00:00+05:30" -> "2026-09-07T07:00:00" (the IST wall-clock digits, same as we store). */
export function wallClock(value: unknown): string | null {
  const m = typeof value === "string" ? value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/) : null;
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Sync lab_orders from an order-details response (the single place that does it)
// ---------------------------------------------------------------------------

export type OrderRow = {
  id: string;
  status: string | null;
  slot_datetime: string | null;
  payment_status: string | null;
  raw_response: unknown;
};

/**
 * Applies what Thyrocare's order details say to our lab_orders row: status, lifecycle stage, appointment time and
 * payment status. Forward-only, so late or repeated calls can never regress an order. `event` (webhook only) is
 * remembered for diagnostics.
 */
export async function applyProviderState(admin: Admin, row: OrderRow, details: JsonObject, event?: string) {
  const providerStatus = str(details.orderStatus)?.toUpperCase() ?? null;
  const currentStatus = (row.status ?? "requested").toLowerCase();
  const update: JsonObject = {};

  const next = nextLocalStatus(currentStatus, providerStatus);
  if (next && next !== currentStatus) update.status = next;
  const finalStatus = (update.status as string | undefined) ?? currentStatus;

  const apptWall = wallClock(details.appointmentDate);
  const storedWall = typeof row.slot_datetime === "string" ? wallClock(row.slot_datetime) : null;
  if (apptWall && apptWall !== storedWall && finalStatus !== "cancelled") update.slot_datetime = apptWall;

  const pay = isObj(details.paymentDetails) ? details.paymentDetails : {};
  const paid = amount(pay.paidAmount);
  const unpaid = amount(pay.unpaidAmount);
  if (paid !== null && paid > 0 && unpaid === 0 && row.payment_status !== "paid") update.payment_status = "paid";

  // Lifecycle stage lives where Orange keeps it: raw_response.webhook.lifecycle_stage.
  const raw = isObj(row.raw_response) ? row.raw_response : {};
  const webhook = isObj(raw.webhook) ? raw.webhook : {};
  const stage = providerStatus ? STAGE_BY_PROVIDER[providerStatus] : undefined;
  const currentStage = typeof webhook.lifecycle_stage === "string" ? webhook.lifecycle_stage : null;
  const currentStageRank = currentStage ? STAGE_RANK[currentStage] ?? 0 : 0;
  // A reschedule sends the order back to "scheduled", but only while collection hasn't happened yet.
  const reschedule = providerStatus === "RESCHEDULED" && currentStageRank < STAGE_RANK.sample_collected;
  let stageChanged = false;
  const canMoveStage = finalStatus !== "cancelled" || stage === "cancelled";
  if (stage && stage !== currentStage && canMoveStage && (stage === "cancelled" || reschedule || (STAGE_RANK[stage] ?? 0) >= currentStageRank)) {
    webhook.lifecycle_stage = stage;
    stageChanged = true;
  }
  if (event) {
    webhook.last_event = event;
    webhook.last_event_at = new Date().toISOString();
    stageChanged = true;
  }
  if (stageChanged) update.raw_response = { ...raw, webhook };

  if (Object.keys(update).length) {
    update.updated_at = new Date().toISOString();
    const { error } = await admin.from("lab_orders").update(update).eq("id", row.id);
    if (error) console.error("Could not sync lab_orders from Thyrocare:", error.message);
  }
  return {
    status: finalStatus,
    providerStatus,
    stage: (webhook.lifecycle_stage as string | undefined) ?? currentStage,
    paid,
    unpaid,
  };
}

// ---------------------------------------------------------------------------
// Report PDFs
// ---------------------------------------------------------------------------

export const REPORT_BUCKET = "lab-reports";
const MAX_REPORT_BYTES = 25 * 1024 * 1024;

/** The report URL comes from Thyrocare, but only ever fetch https links on the hosts it is known to use. */
export function trustedReportUrl(value: unknown): URL {
  let url: URL | null = null;
  try {
    url = new URL(str(value) ?? "");
  } catch { /* handled below */ }
  const host = url?.hostname.toLowerCase() ?? "";
  if (!url || url.protocol !== "https:" || !(host.endsWith(".amazonaws.com") || host.endsWith(".thyrocare.com"))) {
    console.error("Thyrocare report URL rejected (unexpected host)", { host });
    throw new ThyrocareError(502, "provider_bad_report", "We couldn't fetch your report right now. Please try again in a moment.");
  }
  return url;
}

export async function downloadPdf(url: URL): Promise<Uint8Array> {
  const failure = () => new ThyrocareError(502, "report_download_failed", "We couldn't fetch your report right now. Please try again in a moment.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "error" });
    if (!res.ok) throw failure();
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_REPORT_BYTES) throw failure();
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Must really be a PDF, and not an error page or something unexpected.
    if (bytes.length < 5 || bytes.length > MAX_REPORT_BYTES || String.fromCharCode(...bytes.slice(0, 4)) !== "%PDF") throw failure();
    return bytes;
  } catch (e) {
    if (e instanceof ThyrocareError) throw e;
    throw failure();
  } finally {
    clearTimeout(timer);
  }
}

/** Downloads a report PDF from Thyrocare and stores it privately. Returns the storage path. */
export async function storeReportPdf(
  admin: Admin,
  userId: string,
  orderNo: string,
  leadId: string,
  isPartial: boolean,
  reportUrl: unknown,
): Promise<string> {
  const pdf = await downloadPdf(trustedReportUrl(reportUrl));
  const path = `${userId}/${orderNo}/${leadId}-${isPartial ? "partial" : "full"}.pdf`;
  const { error } = await admin.storage.from(REPORT_BUCKET).upload(path, pdf, { contentType: "application/pdf", upsert: true });
  if (error) {
    console.error("Could not store report PDF:", error.message);
    throw new ThyrocareError(500, "report_unavailable", "We couldn't open your report right now. Please try again.");
  }
  // Never log report content, links or patient details.
  console.log("Thyrocare report stored", { orderNo, partial: isPartial, bytes: pdf.length });
  return path;
}
