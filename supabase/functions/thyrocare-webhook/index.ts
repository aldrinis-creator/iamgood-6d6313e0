import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { adminClient, thyrocareRequest, ThyrocareError, type JsonObject } from "../_shared/thyrocare.ts";
import { applyProviderState, storeReportPdf } from "../_shared/thyrocare-orders.ts";

/**
 * Thyrocare -> Check-iN webhook receiver.
 *
 * Thyrocare documents no signature, so the payload is treated as a NOTIFICATION ONLY:
 *   - the URL token proves the caller knows the secret;
 *   - the payload is never trusted for state: we take the order number, then ask Thyrocare's Order Details API
 *     what the order looks like now, and apply that. A forged request can't change anything.
 *
 * Events we act on (from payload.orderStatusDescription). Anything else is acknowledged and ignored:
 *   ORDER_ASSIGNED      technician assigned
 *   PHLEBO_STARTED      technician on the way
 *   PHLEBO_ARRIVED      technician arrived (collection in progress)
 *   SAMPLE_COLLECTED    sample collected
 *   ORDER_RESCHEDULED   appointment moved (possibly by Thyrocare)
 *   ORDER_CANCELLED     order cancelled (possibly by Thyrocare)
 *   REPORT_FULL         full report ready; the PDF is copied into our private bucket straight away
 *
 * Privacy: the payload carries names, phone numbers, addresses and test results. None of it is logged or stored.
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const HANDLED_EVENTS = new Set([
  "ORDER_ASSIGNED",
  "PHLEBO_STARTED",
  "PHLEBO_ARRIVED",
  "SAMPLE_COLLECTED",
  "ORDER_RESCHEDULED",
  "ORDER_CANCELLED",
  "REPORT_FULL",
]);

const MAX_BODY_BYTES = 2 * 1024 * 1024; // REPORT_FULL carries the results inline

function json(body: JsonObject, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

function isObj(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Constant-time comparison (both sides hashed first, so length doesn't leak either). */
async function secretMatches(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  const secret = Deno.env.get("THYROCARE_WEBHOOK_SECRET")?.trim();
  if (!secret) {
    console.error("THYROCARE_WEBHOOK_SECRET is not configured");
    return json({ success: false, error: "Webhook not configured" }, 500);
  }
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!token || !(await secretMatches(token, secret))) {
    console.error("Thyrocare webhook rejected: bad or missing token");
    return json({ success: false, error: "Unauthorized" }, 401);
  }

  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return json({ success: false, error: "Payload too large" }, 413);
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json({ success: false, error: "Payload too large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ success: false, error: "Invalid JSON" }, 400);
  }
  if (!isObj(body)) return json({ success: false, error: "Invalid payload" }, 400);

  const orderNo = str(body.orderId);
  if (!orderNo || !/^[A-Za-z0-9]{4,30}$/.test(orderNo)) return json({ success: false, error: "Invalid order id" }, 400);
  const event = str(body.orderStatusDescription)?.toUpperCase() ?? "";

  // Events we don't use (ORDER_BOOKED, SAMPLE_IMPORTED, the old formats ...): acknowledge so Thyrocare doesn't retry.
  if (!HANDLED_EVENTS.has(event)) return json({ success: true, ignored: true });

  const admin = adminClient();

  // Duplicate or retried delivery: process each (order, event, timestamp) once.
  const dedupeKey = `${orderNo}|${event}|${str(body.timestamp) ?? ""}`.slice(0, 200);
  const { error: dedupeError } = await admin.from("thyrocare_webhook_events").insert({ dedupe_key: dedupeKey, order_no: orderNo, event });
  if (dedupeError) {
    if (dedupeError.code === "23505") return json({ success: true, duplicate: true });
    console.error("Could not record Thyrocare webhook event:", dedupeError.message);
    return json({ success: false, error: "Temporary error" }, 500);
  }
  // If anything below fails, forget the event so Thyrocare's retry is processed instead of skipped as a duplicate.
  const release = () => admin.from("thyrocare_webhook_events").delete().eq("dedupe_key", dedupeKey);

  try {
    const { data: row } = await admin
      .from("lab_orders")
      .select("id, user_id, status, slot_datetime, payment_status, raw_response")
      .eq("provider", "thyrocare")
      .eq("provider_order_id", orderNo)
      .maybeSingle();
    if (!row) {
      // Not ours (or not saved yet). The customer's next order-details call syncs it if it is.
      console.warn("Thyrocare webhook for an order we don't have", { orderNo, event });
      return json({ success: true, unknown_order: true });
    }

    // The source of truth is Thyrocare's own API, never the payload.
    const details = await thyrocareRequest("GET", `/partners/v1/orders/${encodeURIComponent(orderNo)}`);
    if (str(details.orderId) !== orderNo) {
      // 204 / not retrievable yet: let Thyrocare retry later.
      await release();
      return json({ success: false, error: "Order not available yet" }, 503);
    }

    const synced = await applyProviderState(admin, row, details, event);
    console.log("Thyrocare webhook applied", { orderNo, event, status: synced.status, stage: synced.stage });

    if (event === "ORDER_CANCELLED" && synced.status === "cancelled" && (row.status ?? "").toLowerCase() !== "cancelled") {
      // Cancelled on Thyrocare's side (a cancel we made ourselves is already stored as cancelled).
      const latest = isObj(row.raw_response) ? row.raw_response : {};
      await admin.from("lab_orders").update({
        raw_response: { ...latest, cancellation: { by: "thyrocare", cancelled_at: new Date().toISOString() }, webhook: { ...(isObj(latest.webhook) ? latest.webhook : {}), lifecycle_stage: "cancelled", last_event: event, last_event_at: new Date().toISOString() } },
        updated_at: new Date().toISOString(),
      }).eq("id", row.id);
    }

    if (event === "REPORT_FULL") {
      // Thyrocare's report link expires, so copy the PDF now. A failure here is not fatal: the customer's report
      // request fetches it on demand.
      try {
        const leadId = str(body.b2cPatientId) ?? (isObj(body.patientReportData) ? str(body.patientReportData.b2cPatientId) : null);
        const reportUrl = isObj(body.patientReportData) ? body.patientReportData.reportUrl : null;
        const patient = (Array.isArray(details.patients) ? details.patients : []).filter(isObj).find((p) => str(p.id) === leadId);
        if (leadId && /^[A-Za-z0-9]{4,30}$/.test(leadId) && reportUrl && patient?.isReportAvailable === true) {
          await storeReportPdf(admin, row.user_id, orderNo, leadId, false, reportUrl);
        } else {
          console.warn("Thyrocare REPORT_FULL: no usable report link or patient mismatch", { orderNo });
        }
      } catch (e) {
        console.error("Could not copy the report PDF from the webhook:", e instanceof Error ? e.message : e);
      }
    }

    return json({ success: true });
  } catch (e) {
    await release();
    if (e instanceof ThyrocareError) {
      console.error("Thyrocare webhook provider error:", e.status, e.code);
    } else {
      console.error("Thyrocare webhook error:", e instanceof Error ? e.message : e);
    }
    return json({ success: false, error: "Temporary error" }, 500);
  }
}

serve(handleRequest);
