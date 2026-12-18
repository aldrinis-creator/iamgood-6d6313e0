/**
 * Pure helpers for ThyrocareLabTests.tsx (no React, no network).
 */

// ---------------------------------------------------------------------------
// Types (shapes returned by the thyrocare-health edge function)
// ---------------------------------------------------------------------------

export interface ThyrocareSlot {
  id: string;
  start_time: string; // "HH:mm", IST
  end_time: string;
  duration_min: number | null;
  slot_count: number | null;
  starts_at: string;
}

export type CatalogKind = "test" | "package" | "offer" | "other";

export interface ThyrocareCatalogItem {
  id: string;
  type: string; // PSKU | SSKU | OFFER | OSKU: must be sent back with the id
  kind: CatalogKind;
  name: string;
  aliases: string[];
  no_of_tests: number | null;
  currency: string;
  mrp: number | null;
  selling_price: number;
  discount_percentage: number | null;
  is_fasting_required: boolean | null;
  genders: string[] | null;
  beneficiaries: { min: number | null; multiple: number | null; max: number | null };
  is_featured: boolean;
}

export const itemKey = (item: { id: string; type: string }) => `${item.id}|${item.type}`;

export type AgeType = "YEAR" | "MONTH" | "DAY";

export interface PatientForm {
  key: string;
  name: string;
  age: string;
  ageType: AgeType;
  gender: "MALE" | "FEMALE" | "";
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Carries the backend's user-safe message plus the extras some failures include. */
export class ThyrocareError extends Error {
  code: string;
  availableSlots: ThyrocareSlot[];
  netPayable: number | null;

  constructor(message: string, code = "", availableSlots: ThyrocareSlot[] = [], netPayable: number | null = null) {
    super(message);
    this.name = "ThyrocareError";
    this.code = code;
    this.availableSlots = availableSlots;
    this.netPayable = netPayable;
  }
}

export function parseFailure(payload: unknown, fallbackMessage: string) {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const message =
    typeof p.message === "string" && p.message ? p.message : typeof p.error === "string" && p.error ? p.error : fallbackMessage;
  const code = typeof p.code === "string" ? p.code : "";
  const availableSlots = Array.isArray(p.available_slots) ? (p.available_slots as ThyrocareSlot[]) : [];
  const netPayable = typeof p.net_payable === "number" ? p.net_payable : null;
  return { message, code, availableSlots, netPayable };
}

/** Failures after which the SAME checkout attempt can safely be retried (the backend de-duplicates by request id). */
export const RETRYABLE_CODES = new Set(["provider_timeout", "provider_unreachable"]);

// ---------------------------------------------------------------------------
// Dates and times (everything is IST wall-clock)
// ---------------------------------------------------------------------------

/** Today (IST) plus N days, as yyyy-MM-dd. Thyrocare allows today through 7 days ahead. */
export function istDate(offsetDays = 0): string {
  return new Date(Date.now() + 330 * 60_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

export const MAX_DAYS_AHEAD = 7;

export function formatClock(hhmm: string | null | undefined): string {
  const m = typeof hhmm === "string" ? hhmm.match(/^(\d{2}):(\d{2})/) : null;
  if (!m) return "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

export function formatDateLabel(date: string | null | undefined): string {
  const m = typeof date === "string" ? date.match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
  if (!m) return "";
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

/** "2026-09-07T07:00:00" (IST digits, as stored in lab_orders.slot_datetime) -> "Mon, 7 Sep at 7:00 AM". */
export function formatWallClock(value: string | null | undefined): string {
  const m = typeof value === "string" ? value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/) : null;
  if (!m) return "Time to be confirmed";
  return `${formatDateLabel(m[1])} at ${formatClock(m[2])}`;
}

/** ISO timestamp with offset -> short IST label for the tracking timeline. */
export function formatTimelineTime(value: string | null | undefined): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

/** The slot search returns overlapping windows (05:00-05:30, 05:15-05:45 ...): show one chip per start time. */
export function dedupeSlots(slots: ThyrocareSlot[]): ThyrocareSlot[] {
  const seen = new Set<string>();
  return slots.filter((s) => (seen.has(s.start_time) ? false : (seen.add(s.start_time), true)));
}

// ---------------------------------------------------------------------------
// Form helpers
// ---------------------------------------------------------------------------

export function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function nationalPhone(value: string | null | undefined): string {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length > 10 && digits.startsWith("91") ? digits.slice(2) : digits.slice(0, 10);
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Phone-login users get a placeholder address (…@phone.checkin.app). It is not a real inbox, so never prefill it. */
export const PLACEHOLDER_EMAIL_SUFFIX = "@phone.checkin.app";
export function usableEmail(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  return v && !v.toLowerCase().endsWith(PLACEHOLDER_EMAIL_SUFFIX) ? v : "";
}

/** Mirrors Thyrocare's rules: age >= 1, and days must be under 28, months under 12. */
export function validAge(age: string, ageType: AgeType): boolean {
  const n = Number(age);
  if (!age.trim() || !Number.isInteger(n) || n < 1) return false;
  if (ageType === "DAY" && n >= 28) return false;
  if (ageType === "MONTH" && n >= 12) return false;
  return n <= 120;
}

export function isPatientComplete(p: PatientForm): boolean {
  return p.name.trim().length >= 2 && (p.gender === "MALE" || p.gender === "FEMALE") && validAge(p.age, p.ageType);
}

/** Thyrocare caps houseNo + street + lines + landmark + city + state + country + pincode at 175 characters. */
export const MAX_ADDRESS_CHARS = 175;
export function addressChars(parts: string[]): number {
  return parts.reduce((n, part) => n + part.trim().length, 0);
}

export function formatRupees(value: number | null | undefined): string {
  return `₹${Number(value ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

const CHARGE_LABELS: Record<string, string> = {
  TESTING_CHARGES: "Test charges",
  COLLECTION_CHARGES: "Sample collection",
  HOME_VISIT_CHARGES: "Home visit",
  CHC_CHARGES: "Other charges",
  HARD_COPY_REPORT_CHARGES: "Printed report",
};
export function chargeLabel(type: string | null, label: string | null): string {
  return (label && label.trim()) || (type && CHARGE_LABELS[type]) || "Charges";
}

export const KIND_LABELS: Record<CatalogKind, string> = {
  test: "Individual test",
  package: "Package",
  offer: "Offer",
  other: "Other",
};

// ---------------------------------------------------------------------------
// Booking status (same status words and lifecycle stages the Orange screens use)
// ---------------------------------------------------------------------------

export type StatusTone = "green" | "red" | "blue";

export const STATUS_TONE_CLASSES: Record<StatusTone, string> = {
  green: "bg-green-500/10 text-green-600 border-green-500/30",
  red: "bg-destructive/10 text-destructive border-destructive/30",
  blue: "bg-teal-500/10 text-teal-600 border-teal-500/30",
};

const STAGE_LABELS: Record<string, string> = {
  scheduled: "Booked",
  phlebo_assigned: "Technician assigned",
  emedic_on_the_way: "Technician on the way",
  collection_in_progress: "Collecting your sample",
  sample_collected: "Sample collected",
  partial_report_available: "Partial report ready",
  report_ready: "Report ready",
  cancelled: "Cancelled",
};

export function getLifecycleStage(order: { raw_response?: unknown }): string | null {
  const raw = order.raw_response as { webhook?: { lifecycle_stage?: unknown } } | null | undefined;
  const stage = raw?.webhook?.lifecycle_stage;
  return typeof stage === "string" ? stage : null;
}

export function getStatusDisplay(order: { status?: string | null; raw_response?: unknown }): { label: string; tone: StatusTone } {
  const status = (order.status ?? "").toLowerCase();
  if (status === "cancelled") return { label: "Cancelled", tone: "red" };
  if (status === "completed") return { label: "Report ready", tone: "green" };
  const stage = getLifecycleStage(order);
  if (stage && STAGE_LABELS[stage]) {
    return { label: STAGE_LABELS[stage], tone: stage === "report_ready" ? "green" : stage === "cancelled" ? "red" : "blue" };
  }
  if (status === "sample_collected") return { label: "Sample collected", tone: "blue" };
  return { label: "Booked", tone: "blue" };
}

export interface ThyrocareOrderRow {
  id: string;
  provider_order_id: string | null;
  patient_name: string;
  patients?: { name?: string; age?: number; age_type?: string; gender?: string }[] | null;
  address: string;
  slot_datetime: string;
  tests?: { id?: string; type?: string; name?: string }[] | null;
  status: string;
  total_price?: number | null;
  raw_response?: unknown;
  created_at: string;
}

export function orderPatientNames(order: ThyrocareOrderRow): string {
  const names = (order.patients ?? []).map((p) => p?.name).filter((n): n is string => !!n);
  return names.length ? names.join(", ") : order.patient_name;
}
