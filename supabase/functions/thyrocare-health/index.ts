import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { adminClient, thyrocareRequest, ThyrocareError, type JsonObject } from "../_shared/thyrocare.ts";
import {
  applyProviderState,
  COLLECTION_PENDING,
  PHLEBO_VISIBLE,
  REPORT_BUCKET,
  storeReportPdf,
  wallClock,
} from "../_shared/thyrocare-orders.ts";
import {
  cleanPincode,
  getCatalogItemDetails,
  isObj,
  listCatalog,
  lookupPincode,
  money,
  resolveCatalogItems,
  type ResolvedItem,
  str,
} from "../_shared/thyrocare-data.ts";

/**
 * Thyrocare partner integration (user-facing actions). Same contract as orange-health:
 *   success -> { success:true, ... }
 *   failure -> { success:false, code, error, message }
 *
 * Actions are added one endpoint at a time (see ACTIONS below).
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: JsonObject, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function fail(status: number, code: string, message: string, extra: JsonObject = {}) {
  return jsonResponse({ success: false, code, error: message, message, ...extra }, status);
}

// ---------------------------------------------------------------------------
// Dates (IST wall-clock)
// ---------------------------------------------------------------------------

const IST_OFFSET_MS = 330 * 60_000;
const MAX_DAYS_AHEAD = 7; // Thyrocare rejects slot searches beyond 7 days

function istNowWallClock(): string {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 19);
}

function istToday(): string {
  return istNowWallClock().slice(0, 10);
}

function validDate(value: unknown): value is string {
  const m = typeof value === "string" ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

type Handler = (ctx: { userId: string; body: JsonObject }) => Promise<Response>;

const GENDERS = new Set(["MALE", "FEMALE", "OTHER"]);
const AGE_TYPES = new Set(["YEAR", "MONTH", "DAY"]);
const ITEM_TYPES = new Set(["OFFER", "PSKU", "SSKU", "OSKU"]);
const MAX_PATIENTS = 10; // cart API: 1-10 patients

function bad(code: string, message: string): never {
  throw new ThyrocareError(400, code, message);
}

type PickedItem = { id: string; type: string | null };
type ParsedPatient = { name?: string; gender?: string; age?: number; ageType?: string; items: PickedItem[] };
type Patient = Omit<ParsedPatient, "items"> & { items: ResolvedItem[] };

/** Validates patients from the browser. strict = name, gender and age all required (cart / order). */
function parsePatients(raw: unknown, strict: boolean): ParsedPatient[] {
  if (!Array.isArray(raw) || !raw.length) bad("invalid_patients", "Add at least one patient.");
  if (raw.length > MAX_PATIENTS) bad("invalid_patients", `You can book for up to ${MAX_PATIENTS} people at a time.`);
  return raw.map((p: unknown): ParsedPatient => {
    if (!isObj(p)) return bad("invalid_patients", "Invalid patient details.");
    const name = str(p.name)?.slice(0, 100) ?? null;
    const gender = str(p.gender)?.toUpperCase() ?? null;
    if (gender && !GENDERS.has(gender)) bad("invalid_patients", "Invalid patient gender.");
    let age: number | null = null;
    let ageType: string | null = null;
    if (p.age !== undefined && p.age !== null && p.age !== "") {
      age = Number(p.age);
      if (!Number.isInteger(age) || age < 1) bad("invalid_patients", "Invalid patient age.");
      ageType = str(p.age_type)?.toUpperCase() ?? "YEAR";
      if (!AGE_TYPES.has(ageType)) bad("invalid_patients", "Invalid patient age type.");
      if ((ageType === "DAY" && age >= 28) || (ageType === "MONTH" && age >= 12)) {
        bad("invalid_patients", "Please enter the age in the next larger unit (28+ days is months, 12+ months is years).");
      }
    }
    if (strict && (!name || !gender || age === null)) bad("invalid_patients", "Name, gender and age are required for every patient.");
    if (!Array.isArray(p.items) || !p.items.length) bad("invalid_items", "Select at least one test for each patient.");
    const items: PickedItem[] = [];
    for (const it of p.items) {
      const id = isObj(it) ? str(it.id) : null;
      const type = isObj(it) ? str(it.type)?.toUpperCase() ?? null : null;
      if (!id) bad("invalid_items", "Invalid test selection.");
      if (type && !ITEM_TYPES.has(type)) bad("invalid_items", "Invalid test selection.");
      if (!items.some((x) => x.id === id && x.type === type)) items.push({ id: id!, type }); // drop duplicates
    }
    return {
      name: name ?? undefined,
      gender: gender ?? undefined,
      age: age ?? undefined,
      ageType: ageType ?? undefined,
      items,
    };
  });
}

/** Replaces the browser's item picks with OUR catalogue rows (type, name, prices come from the database). */
async function attachCatalog(parsed: ParsedPatient[]): Promise<Patient[]> {
  const { found, missing } = await resolveCatalogItems(parsed.flatMap((p) => p.items));
  if (missing.length) bad("invalid_items", "One or more selected tests are no longer available. Please refresh and try again.");
  return parsed.map((p) => ({
    ...p,
    items: p.items.map((it) => {
      const item = found.get(`${it.id}|${it.type ?? ""}`)!;
      if ((p.gender === "MALE" || p.gender === "FEMALE") && item.genders?.length && !item.genders.includes(p.gender)) {
        bad("item_gender_mismatch", `"${item.name}" isn't available for ${p.gender.toLowerCase()} patients.`);
      }
      return item;
    }),
  }));
}

/**
 * Thyrocare prices a multi-patient cart correctly ONLY when every patient has the same tests
 * (the total is the last patient's price x number of patients), so we enforce that up front.
 * Also checks each SKU's beneficiary limits against the number of people.
 */
function assertBookable(patients: Patient[]) {
  const signature = (p: Patient) => p.items.map((i) => `${i.id}|${i.type}`).sort().join(",");
  if (new Set(patients.map(signature)).size > 1) {
    bad("different_items", "Everyone in one booking needs the same tests. For different tests, please make separate bookings.");
  }
  const n = patients.length;
  for (const item of patients[0].items) {
    const { min, multiple, max } = item.beneficiaries;
    if (min && n < min) bad("beneficiary_limit", `"${item.name}" needs at least ${min} people in one booking.`);
    if (max && n > max) bad("beneficiary_limit", `"${item.name}" can be booked for at most ${max} people at a time.`);
    if (multiple && multiple > 1 && n % multiple !== 0) {
      bad("beneficiary_limit", `"${item.name}" must be booked for a multiple of ${multiple} people.`);
    }
  }
}

/** { action:"serviceability", pincode } -> { success, serviceable, city, state } */
const serviceability: Handler = async ({ body }) => {
  const pincode = cleanPincode(body.pincode);
  if (!pincode) return fail(400, "invalid_pincode", "Please enter a valid 6-digit pincode.");
  const result = await lookupPincode(pincode);
  return jsonResponse({ success: true, pincode, ...result });
};

/** { action:"catalog", gender?, search? } -> { success, items:[{ id, type, kind, name, mrp, selling_price, ... }] } */
const catalog: Handler = async ({ body }) => {
  const gender = str(body.gender)?.toUpperCase() ?? null;
  if (gender && !GENDERS.has(gender)) return fail(400, "invalid_gender", "Invalid gender.");
  const search = str(body.search)?.slice(0, 100) ?? null;
  const items = await listCatalog({ gender, search });
  return jsonResponse({ success: true, items });
};

/** { action:"catalog-item", id, type? } -> { success, item:{ id, type, name, no_of_tests, groups:[{ group, tests }] } } */
const catalogItem: Handler = async ({ body }) => {
  const id = str(body.id);
  const type = str(body.type)?.toUpperCase() ?? null;
  if (!id || (type && !ITEM_TYPES.has(type))) return fail(400, "invalid_items", "Invalid test selection.");
  const item = await getCatalogItemDetails(id, type);
  if (!item) return fail(404, "not_found", "This test is no longer available.");
  return jsonResponse({ success: true, item });
};

// ---------------------------------------------------------------------------
// Pricing and slots (shared by cart, slots and create-order)
// ---------------------------------------------------------------------------

/** Thyrocare's price breakup. netPayableAmount is the only number to trust. */
async function priceCart(patients: Patient[], hardCopy: boolean) {
  const resp = await thyrocareRequest("POST", "/partners/v1/cart/price-breakup", {
    body: {
      patients: patients.map((p) => ({
        name: p.name,
        gender: p.gender,
        age: p.age,
        ageType: p.ageType,
        items: p.items.map((i) => ({
          id: i.id,
          type: i.type,
          name: i.name,
          // Required by the API but ignored for pricing (Thyrocare prices from its own catalogue).
          rate: { currency: i.currency, mrp: String(i.mrp ?? i.selling_price ?? 0) },
        })),
      })),
      isReportHardCopyRequired: hardCopy,
      // discounts and incentivePasson are deliberately omitted (an empty discounts array makes Thyrocare return 500).
    },
  });

  // 204 No Content comes back as {}.
  const rates = isObj(resp.rates) ? resp.rates : null;
  const net = money(rates?.netPayableAmount);
  if (!rates || net === null) {
    throw new ThyrocareError(502, "provider_empty", "We couldn't price this booking right now. Please try again.");
  }

  const expected = patients[0].items.reduce((sum, i) => sum + (i.selling_price ?? 0), 0) * patients.length;
  if (!hardCopy && Math.abs(expected - net) > 0.5) {
    console.warn("Thyrocare cart total differs from catalogue", { expected, net, patients: patients.length });
  }

  return {
    net,
    currency: str(rates.currency) ?? "INR",
    totalMrp: money(rates.totalMrp),
    totalDiscount: money(rates.totalDiscount) ?? 0,
    charges: (Array.isArray(rates.charges) ? rates.charges : []).filter(isObj).map((c) => ({
      type: str(c.type),
      label: str(c.label),
      amount: money(c.amount),
    })),
    discounts: (Array.isArray(rates.discounts) ? rates.discounts : []).filter(isObj).map((d) => ({
      type: str(d.type),
      amount: money(d.amount),
    })),
  };
}

function assertAppointmentDate(value: unknown): string {
  const today = istToday();
  if (!validDate(value)) return bad("invalid_date", "Please choose a valid date.");
  if (value < today || value > addDays(today, MAX_DAYS_AHEAD)) {
    return bad("date_out_of_range", `Please choose a date within the next ${MAX_DAYS_AHEAD} days.`);
  }
  return value;
}

/** Available phlebo slots for the date/pincode/tests (IST), with slots that already started today removed. */
type SlotPatient = {
  name?: string;
  gender?: string;
  age?: number;
  ageType?: string;
  items: { id: string; type: string; name: string }[];
};

async function searchSlots(date: string, pincode: string, patients: SlotPatient[]) {
  const today = istToday();
  const resp = await thyrocareRequest("POST", "/partners/v1/slots/search", {
    body: {
      appointmentDate: date,
      pincode,
      patients: patients.map((p) => ({
        name: p.name,
        gender: p.gender,
        age: p.age,
        ageType: p.ageType,
        items: p.items.map((i) => ({ id: i.id, type: i.type, name: i.name })),
      })),
      // Thyrocare returns wrong slots if it knows neither gender nor this flag. If any patient has no gender, say "female present".
      isFemalePatientExistsInThisAppointment: patients.every((p) => p.gender) ? null : true,
    },
    headers: { "Time-Zone": "IST" },
  });

  const nowHm = istNowWallClock().slice(11, 16);
  const hm = /^\d{2}:\d{2}$/;
  return (Array.isArray(resp.slots) ? resp.slots : [])
    .filter(isObj)
    .map((s) => ({
      id: str(s.id),
      start_time: str(s.startTime),
      end_time: str(s.endTime),
      duration_min: Number.isFinite(Number(s.durationInMin)) ? Number(s.durationInMin) : null,
      slot_count: s.slotCount === undefined || s.slotCount === null ? null : Number(s.slotCount),
    }))
    .filter((s) =>
      s.id && s.start_time && s.end_time && hm.test(s.start_time) && hm.test(s.end_time) &&
      s.slot_count !== 0 && (date !== today || s.start_time > nowHm)
    )
    .sort((a, b) => a.start_time!.localeCompare(b.start_time!) || a.id!.localeCompare(b.id!))
    .map((s) => ({ ...s, starts_at: `${date}T${s.start_time}:00` }));
}

/**
 * { action:"cart", patients:[{ name, gender, age, age_type, items:[{ id, type? }] }], hard_copy? }
 * -> { success, patient_count, currency, net_payable, total_mrp, total_discount, charges, discounts, items }
 *
 * Incentive data is never returned, and no discount / pass-on can be requested from the browser.
 */
const cart: Handler = async ({ body }) => {
  const patients = await attachCatalog(parsePatients(body.patients, true));
  assertBookable(patients);
  const hardCopy = body.hard_copy === true;
  const priced = await priceCart(patients, hardCopy);
  return jsonResponse({
    success: true,
    patient_count: patients.length,
    currency: priced.currency,
    net_payable: priced.net,
    total_mrp: priced.totalMrp,
    total_discount: priced.totalDiscount,
    hard_copy: hardCopy,
    pay_type: ["POSTPAID", "PREPAID"].includes(Deno.env.get("THYROCARE_PAY_TYPE")?.trim().toUpperCase() ?? "")
      ? Deno.env.get("THYROCARE_PAY_TYPE")!.trim().toUpperCase()
      : null,
    charges: priced.charges,
    discounts: priced.discounts,
    items: patients[0].items.map((i) => ({ id: i.id, type: i.type, name: i.name, mrp: i.mrp, selling_price: i.selling_price })),
  });
};

/**
 * { action:"slots", appointment_date, pincode, patients:[{ name?, gender?, age?, age_type?, items:[{ id, type? }] }] }
 * -> { success, appointment_date, time_zone, slots:[{ id, start_time, end_time, duration_min, slot_count, starts_at }] }
 */
const slots: Handler = async ({ body }) => {
  const pincode = cleanPincode(body.pincode);
  if (!pincode) return fail(400, "invalid_pincode", "Please enter a valid 6-digit pincode.");
  const date = assertAppointmentDate(body.appointment_date);

  const patients = await attachCatalog(parsePatients(body.patients, false));
  assertBookable(patients);

  // Unserviceable pincodes make Thyrocare answer 400, so check our cache first for a clear message.
  if (!(await lookupPincode(pincode)).serviceable) {
    return fail(422, "not_serviceable", "Home sample collection isn't available at this pincode yet.");
  }
  const out = await searchSlots(date, pincode, patients);
  return jsonResponse({ success: true, appointment_date: date, time_zone: "Asia/Kolkata", slots: out });
};

// ---------------------------------------------------------------------------
// Create order
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ADDRESS_CHARS = 175; // Thyrocare: houseNo + street + line1 + line2 + landmark + city + state + country + pincode

function cleanPhone(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 10 && digits.startsWith("91") ? digits.slice(2) : digits;
}

function parseAddress(raw: unknown) {
  if (!isObj(raw)) return bad("invalid_address", "Please enter the collection address.");
  const f = (v: unknown) => str(v)?.slice(0, 100) ?? "";
  const pincode = cleanPincode(raw.pincode);
  const a = {
    houseNo: f(raw.house_no),
    street: f(raw.street),
    addressLine1: f(raw.address_line1),
    addressLine2: f(raw.address_line2),
    landmark: f(raw.landmark),
    city: f(raw.city),
    state: f(raw.state),
    country: f(raw.country) || "India",
  };
  if (!pincode) bad("invalid_pincode", "Please enter a valid 6-digit pincode.");
  if (!a.street || !a.addressLine1 || !a.addressLine2 || !a.city || !a.state) {
    bad("invalid_address", "Please fill in street, both address lines, city and state.");
  }
  const total = Object.values(a).reduce((n, v) => n + v.length, 0) + pincode!.length;
  if (total > MAX_ADDRESS_CHARS) bad("address_too_long", "That address is too long. Please shorten it.");
  return {
    ...a,
    pincode: pincode!,
    text: [a.houseNo, a.street, a.addressLine1, a.addressLine2, a.landmark, a.city, a.state, pincode].filter(Boolean).join(", "),
  };
}

/** Same user + same client_request_id always gives the same reference, so Thyrocare returns the SAME order on a retry. */
async function makeRefOrderNo(userId: string, clientRequestId: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}:${clientRequestId}`));
  const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `IG${hex.slice(0, 22).toUpperCase()}`; // 24 alphanumeric chars (limit is 25)
}

/**
 * { action:"create-order",
 *   client_request_id,            // generated once per checkout attempt and REUSED on retry (idempotency)
 *   expected_net_payable,         // the amount the customer saw from the cart step
 *   address:{ house_no?, street, address_line1, address_line2, landmark?, city, state, country?, pincode },
 *   contact_number, email,
 *   appointment:{ date, start_time },   // start_time = a slot's start_time from the slots step
 *   patients:[{ name, gender, age, age_type, items:[{ id, type? }] }],
 *   hard_copy?, notes? }
 * -> { success, provider_accepted, saved, order_no, order }
 */
const createOrder: Handler = async ({ userId, body }) => {
  // Who pays is a BUSINESS decision, so the server decides, never the client.
  const payType = Deno.env.get("THYROCARE_PAY_TYPE")?.trim().toUpperCase();
  if (payType !== "POSTPAID" && payType !== "PREPAID") {
    console.error("THYROCARE_PAY_TYPE must be POSTPAID or PREPAID");
    throw new ThyrocareError(500, "not_configured", "Lab booking isn't available right now.");
  }

  const clientRequestId = str(body.client_request_id);
  if (!clientRequestId || !/^[A-Za-z0-9-]{8,64}$/.test(clientRequestId)) {
    return bad("invalid_request", "Something went wrong. Please try again.");
  }
  const refOrderNo = await makeRefOrderNo(userId, clientRequestId);
  const admin = adminClient();

  // A retry of a booking we already saved: return it, don't book again.
  const { data: already } = await admin
    .from("lab_orders").select("*").eq("provider", "thyrocare").eq("provider_ref", refOrderNo).eq("user_id", userId).maybeSingle();
  if (already) return jsonResponse({ success: true, provider_accepted: true, saved: true, duplicate: true, order_no: already.provider_order_id, order: already });

  const address = parseAddress(body.address);
  const contact = cleanPhone(body.contact_number);
  if (contact.length !== 10) return bad("invalid_contact", "Please enter a valid 10-digit mobile number.");
  const email = str(body.email)?.toLowerCase() ?? "";
  if (!EMAIL_RE.test(email) || email.length > 254) return bad("invalid_email", "Please enter a valid email address.");
  // Phone-login users get a placeholder address. Thyrocare would send their reports and receipts to it.
  if (email.endsWith("@phone.checkin.app")) return bad("invalid_email", "Please enter your real email address so we can send your report updates.");

  const appt = isObj(body.appointment) ? body.appointment : {};
  const date = assertAppointmentDate(appt.date);
  const startTime = str(appt.start_time);
  if (!startTime || !/^\d{2}:\d{2}$/.test(startTime)) return bad("invalid_slot", "Please select a valid collection time slot.");

  const expected = Number(body.expected_net_payable);
  if (!Number.isFinite(expected) || expected < 0) return bad("invalid_request", "Something went wrong. Please try again.");
  const hardCopy = body.hard_copy === true;
  const notes = str(body.notes)?.slice(0, 250) ?? null;

  const patients = await attachCatalog(parsePatients(body.patients, true));
  assertBookable(patients);
  if (patients.some((p) => p.gender === "OTHER")) {
    return bad("unsupported_gender", "Thyrocare bookings currently support male or female patients only.");
  }
  if (payType === "POSTPAID") {
    const blocked = patients[0].items.find((i) => i.is_postpaid === false);
    if (blocked) return bad("not_postpaid", `"${blocked.name}" can't be booked with pay-after-service.`);
  }

  if (!(await lookupPincode(address.pincode)).serviceable) {
    return fail(422, "not_serviceable", "Home sample collection isn't available at this pincode yet.");
  }

  // Prices and slots can change after the customer looked at them: re-check both on the server.
  const priced = await priceCart(patients, hardCopy);
  if (Math.abs(priced.net - expected) > 0.5) {
    return fail(409, "price_changed", "The price for this booking has changed. Please review the new amount.", { net_payable: priced.net });
  }
  const available = await searchSlots(date, address.pincode, patients);
  if (!available.some((s) => s.start_time === startTime)) {
    return fail(409, "slot_unavailable", "That time slot is no longer available. Please pick another slot.", { available_slots: available });
  }

  const origin = {
    platform: "DSA-PARTNER", // required value
    appId: Deno.env.get("THYROCARE_APP_ID")?.trim() || "checkin-app",
    portalType: "B2C",
    source: "B2C MIDDLEWARE API",
  };
  const enteredBy = patients[0].name!;
  const payload: JsonObject = {
    address: {
      houseNo: address.houseNo || undefined,
      street: address.street,
      addressLine1: address.addressLine1,
      addressLine2: address.addressLine2,
      landmark: address.landmark || undefined,
      city: address.city,
      state: address.state,
      country: address.country,
      pincode: Number(address.pincode),
    },
    email,
    contactNumber: `+91-${contact}`,
    appointment: { date, startTime, timeZone: "IST" },
    origin: { ...origin, enteredBy },
    referredBy: {}, // key is mandatory but not functional yet
    paymentDetails: { payType },
    attributes: {
      phleboNotes: notes ?? undefined,
      campId: null,
      isReportHardCopyRequired: hardCopy,
      refOrderNo,
      collectionType: "HOME_COLLECTION",
      alertMessage: [],
    },
    patients: patients.map((p) => ({
      name: p.name,
      gender: p.gender,
      age: p.age,
      ageType: p.ageType,
      contactNumber: `+91-${contact}`,
      email,
      items: p.items.map((i) => ({ id: i.id, type: i.type, name: i.name, origin: { ...origin, enteredBy } })),
    })),
    // Thyrocare rejects a missing discounts here ("discounts cannot be null"), unlike the cart API where an empty list
    // breaks. An empty list means no coupons. No incentive pass-on either.
    price: { discounts: [] },
    orderOptions: { isPdpcOrder: false },
    addressTruncationAllowed: false, // fail loudly rather than silently cutting the address
  };

  // Never log patient names, phone numbers, emails or addresses.
  console.log("Thyrocare create-order request prepared", { patientCount: patients.length, hardCopy, refOrderNo });

  let resp: JsonObject;
  try {
    resp = await thyrocareRequest("POST", "/partners/v1/orders", { body: payload });
  } catch (e) {
    if (e instanceof ThyrocareError && (e.code === "provider_timeout" || e.code === "provider_unreachable")) {
      // The booking may or may not exist. Retrying with the SAME client_request_id is safe: same refOrderNo, same order.
      throw new ThyrocareError(e.status, e.code, "We couldn't confirm your booking. Please try again.");
    }
    throw e;
  }

  const orderNo = str(resp.orderNo) ?? str(resp.orderId); // the docs say orderNo, the sample response says orderId
  if (!orderNo) {
    console.error("Thyrocare accepted the booking but returned no order number", { refOrderNo });
    return jsonResponse({
      success: true,
      provider_accepted: true,
      saved: false,
      warning: "Your booking was accepted, but we couldn't record the order number. Please contact support before booking again.",
    });
  }

  const { data: dbOrder, error: dbError } = await admin
    .from("lab_orders")
    .insert({
      user_id: userId,
      provider: "thyrocare",
      provider_order_id: orderNo,
      provider_ref: refOrderNo,
      patient_name: patients[0].name,
      patient_phone: contact,
      patient_age: patients[0].age ?? null,
      patient_gender: patients[0].gender?.toLowerCase() ?? null,
      patients: patients.map((p) => ({ name: p.name, age: p.age, age_type: p.ageType, gender: p.gender?.toLowerCase() })),
      address: address.text,
      slot_datetime: `${date}T${startTime}:00`, // IST wall-clock digits, stored the same way as Orange orders
      tests: patients[0].items.map((i) => ({ id: i.id, type: i.type, name: i.name, mrp: i.mrp, selling_price: i.selling_price })),
      status: "scheduled",
      payment_status: "pending",
      total_price: priced.net,
      notes,
      raw_response: { order: resp, ref_order_no: refOrderNo, pincode: address.pincode, pay_type: payType, hard_copy: hardCopy, charges: priced.charges },
    })
    .select()
    .single();

  if (dbError) {
    // Unique violation = a parallel retry saved it first. Return that row.
    if (dbError.code === "23505") {
      const { data: existing } = await admin
        .from("lab_orders").select("*").eq("provider", "thyrocare").eq("provider_order_id", orderNo).eq("user_id", userId).maybeSingle();
      if (existing) return jsonResponse({ success: true, provider_accepted: true, saved: true, duplicate: true, order_no: orderNo, order: existing });
    }
    console.error("Thyrocare accepted booking, but saving lab_orders failed:", dbError.message);
    return jsonResponse({
      success: true,
      provider_accepted: true,
      saved: false,
      order_no: orderNo,
      warning: "Your booking was accepted, but the booking record could not be saved. Please contact support before booking again.",
    });
  }

  return jsonResponse({ success: true, provider_accepted: true, saved: true, order_no: orderNo, order: dbOrder });
};

// ---------------------------------------------------------------------------
// Order details
// ---------------------------------------------------------------------------

function parseOrderNo(value: unknown): string {
  const v = str(value);
  if (!v || !/^[A-Za-z0-9]{4,30}$/.test(v)) return bad("invalid_order", "We couldn't find this booking.");
  return v;
}

/**
 * { action:"order-details", order_no }
 * Owner-only (the order must be one of the caller's own thyrocare bookings). Also brings lab_orders up to date.
 * Returns customer-safe data only: no incentives, no DSA/owner details, no internal comments, no report tokens.
 */
const orderDetails: Handler = async ({ userId, body }) => {
  const orderNo = parseOrderNo(body.order_no);
  const admin = adminClient();

  const { data: row } = await admin
    .from("lab_orders")
    .select("id, status, slot_datetime, payment_status, raw_response")
    .eq("provider", "thyrocare")
    .eq("provider_order_id", orderNo)
    .eq("user_id", userId)
    .maybeSingle();
  if (!row) return fail(404, "not_found", "We couldn't find this booking.");

  // No items, price or sample sections: they are large (a full-body checkup lists 100+ tests) and price info carries incentives.
  const resp = await thyrocareRequest("GET", `/partners/v1/orders/${encodeURIComponent(orderNo)}`, {
    query: { includeOrderTracking: "true" },
  });

  // 204 No Content (comes back as {}): a just-placed order may not be retrievable yet.
  if (!str(resp.orderId)) {
    return jsonResponse({
      success: true,
      available: false,
      order_no: orderNo,
      status: row.status,
      message: "We're confirming your booking with the lab. Please check again in a few minutes.",
    });
  }
  if (str(resp.orderId) !== orderNo) {
    console.error("Thyrocare order details returned a different order id", { requested: orderNo });
    throw new ThyrocareError(502, "provider_mismatch", "We couldn't load this booking right now. Please try again.");
  }

  const providerStatus = str(resp.orderStatus)?.toUpperCase() ?? null;
  const opts = isObj(resp.orderOptions) ? resp.orderOptions : {};
  const appt = isObj(resp.appointmentDetails) ? resp.appointmentDetails : {};
  const pay = isObj(resp.paymentDetails) ? resp.paymentDetails : {};
  const paid = money(pay.paidAmount);
  const unpaid = money(pay.unpaidAmount);
  const apptWall = wallClock(resp.appointmentDate);

  // Keep lab_orders in step (the webhook does the same, this covers missed or delayed events).
  const synced = await applyProviderState(admin, row, resp);

  const patients = (Array.isArray(resp.patients) ? resp.patients : []).filter(isObj);
  const phlebo = isObj(resp.phlebo) ? resp.phlebo : null;
  const active = providerStatus !== null && COLLECTION_PENDING.has(providerStatus);
  const date = str(appt.date) ?? apptWall?.slice(0, 10) ?? null;
  const start = str(appt.startTimeIn24HrFormat) ?? apptWall?.slice(11, 16) ?? null;

  return jsonResponse({
    success: true,
    available: true,
    order_no: orderNo,
    status: synced.status,
    provider_status: providerStatus,
    status_label: str(resp.statusDescription) ?? str(resp.statusText) ?? providerStatus,
    status_message: str(resp.statusComments), // Thyrocare describes this as the consumer-friendly text
    appointment: {
      date,
      start_time: start,
      end_time: str(appt.endTimeIn24HrFormat),
      starts_at: date && start ? `${date}T${start}:00` : null,
    },
    // The customer shows this OTP to the technician, so it is only useful (and only sent) before collection.
    otp: active ? str(resp.otp) : null,
    phlebo: providerStatus && PHLEBO_VISIBLE.has(providerStatus) && opts.showPhleboDetails !== false && phlebo && str(phlebo.name)
      ? { name: str(phlebo.name), contact_number: str(phlebo.contactNumber) }
      : null,
    // Both flags must allow it: one is about the order, the other about its current status.
    can_cancel: opts.isEligibleForCancellation === true && opts.isOrderStatusEligibleForCancellation !== false,
    can_reschedule: opts.isEligibleForReschedule === true && opts.isOrderStatusEligibleForReschedule !== false,
    is_report_ready: opts.isReportReady === true,
    timeline: (Array.isArray(resp.orderTracking) ? resp.orderTracking : [])
      .filter(isObj)
      .map((t) => {
        const attrs = isObj(t.attributes) ? t.attributes : {};
        return {
          status: str(t.status),
          label: str(t.statusDescription) ?? str(t.statusText) ?? str(t.status),
          timestamp: str(t.timestamp),
          is_completed: attrs.is_completed === true,
          is_current: attrs.is_current_status === true,
          is_sub_status: attrs.isSubStatus === true,
          // t.comments and t.updatedBy are internal ops notes, deliberately not forwarded.
        };
      })
      .sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? ""))),
    payment: { pay_type: str(pay.payType), paid_amount: paid, unpaid_amount: unpaid },
    patients: patients.map((p) => ({
      lead_id: str(p.id), // identifies this patient's report; opaque, no personal data
      name: str(p.name),
      age: Number.isFinite(Number(p.age)) ? Number(p.age) : null,
      age_type: str(p.ageType),
      gender: str(p.gender)?.toLowerCase() ?? null,
      is_report_available: p.isReportAvailable === true,
      report_type: str(p.reportType), // FULL or PARTIAL
    })),
  });
};

// ---------------------------------------------------------------------------
// Cancel order
// ---------------------------------------------------------------------------

// Thyrocare needs reasonKey and reasonText as an exact matched pair, and silently files an unknown key under
// "RESCHEDULED_MULTIPLE_TIMES". So the pair lives here and the browser only ever sends the key.
const CANCEL_REASONS: { key: string; label: string }[] = [
  { key: "WRONG_TESTS_SELECTED", label: "Wrong tests selected" },
  { key: "CHANGE_COLLECTION_SLOT", label: "Need to change collection slot time" },
  { key: "WRONG_PATIENT_DETAILS", label: "Wrong patient details added" },
  { key: "BETTER_PRICE_ELSEWHERE", label: "Got better price elsewhere" },
  { key: "TECHNICIAN_NOT_ON_TIME", label: "Technician did not reach on time or denied visit" },
  { key: "WRONG_ADDRESS_PINCODE", label: "Wrong address/ pincode selected" },
  { key: "TECHNICIAN_BEHAVIOUR_ISSUE", label: "Technician related behaviour / hygiene / skill issues" },
  { key: "RESCHEDULED_MULTIPLE_TIMES", label: "Rescheduled multiple times" },
  { key: "CANCEL_OTHER_CUSTOMER", label: "Other" }, // needs free text in otherText
];

/** { action:"cancel-reasons" } -> { success, reasons:[{ key, label }] } (single source of truth for the UI) */
const cancelReasons: Handler = () => Promise.resolve(jsonResponse({ success: true, reasons: CANCEL_REASONS }));

/**
 * { action:"cancel-order", order_no, reason_key, other_text? }
 * Cancels the whole order (irreversible). Owner-only. Collected / completed orders are refused up front.
 */
const cancelOrder: Handler = async ({ userId, body }) => {
  const orderNo = parseOrderNo(body.order_no);
  const reason = CANCEL_REASONS.find((r) => r.key === str(body.reason_key));
  if (!reason) return bad("invalid_reason", "Please choose a reason for cancelling.");
  // Free text goes to Thyrocare, so strip control characters and cap the length.
  const otherText = (str(body.other_text) ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 250);
  if (reason.key === "CANCEL_OTHER_CUSTOMER" && !otherText) {
    return bad("invalid_reason", "Please tell us why you're cancelling.");
  }

  const admin = adminClient();
  const { data: row } = await admin
    .from("lab_orders")
    .select("id, status, raw_response")
    .eq("provider", "thyrocare")
    .eq("provider_order_id", orderNo)
    .eq("user_id", userId)
    .maybeSingle();
  if (!row) return fail(404, "not_found", "We couldn't find this booking.");

  const status = (row.status ?? "").toLowerCase();
  if (status === "cancelled") {
    return jsonResponse({ success: true, already_cancelled: true, order_no: orderNo, status: "cancelled", message: "This booking is already cancelled." });
  }
  if (status === "sample_collected" || status === "completed") {
    return fail(409, "cancel_not_allowed", "This booking can't be cancelled because the sample has already been collected.");
  }

  let resp: JsonObject;
  try {
    resp = await thyrocareRequest("DELETE", `/partners/v1/orders/${encodeURIComponent(orderNo)}/cancel`, {
      body: {
        reasonKey: reason.key,
        reasonText: reason.label,
        ...(reason.key === "CANCEL_OTHER_CUSTOMER" ? { otherText } : {}),
      },
    });
  } catch (e) {
    if (e instanceof ThyrocareError) {
      if (e.code === "provider_timeout" || e.code === "provider_unreachable") {
        // We can't tell whether it went through. Don't invite a blind retry.
        throw new ThyrocareError(e.status, e.code, "We couldn't confirm the cancellation. Please check your booking status in a few minutes before trying again.");
      }
      if ([400, 404, 409, 422].includes(e.status)) {
        // Includes "just placed, not cancellable yet", wrong state, and not-our-order. Provider text stays in the logs.
        console.warn("Thyrocare refused cancellation:", e.status, e.code, e.message.slice(0, 200));
        throw new ThyrocareError(409, "cancel_not_allowed", "This booking can't be cancelled right now. If you just placed it, please try again in a few minutes.");
      }
    }
    throw e;
  }

  // Thyrocare is the source of truth. If our own save fails, the next order-details call repairs the status.
  const previous = isObj(row.raw_response) ? row.raw_response : {};
  const { error } = await admin.from("lab_orders").update({
    status: "cancelled",
    raw_response: {
      ...previous,
      cancellation: {
        reason_key: reason.key,
        reason_text: reason.label,
        other_text: otherText || null,
        remarks: str(isObj(resp.data) ? resp.data.remarks : null),
        cancelled_at: new Date().toISOString(),
      },
    },
    updated_at: new Date().toISOString(),
  }).eq("id", row.id);
  if (error) console.error("Thyrocare cancelled the order but updating lab_orders failed:", error.message);

  return jsonResponse({ success: true, order_no: orderNo, status: "cancelled", message: "Your booking has been cancelled." });
};

// ---------------------------------------------------------------------------
// Reschedule order
// ---------------------------------------------------------------------------

// reasonKey + reasonText must be an exact pair, and an unknown key is silently filed under
// RESCHEDULE_CUSTOMER_UNAVAILABLE, so the pairs live here. RESCHEDULE_TECHNICIAN_NOT_AVAILABLE is left out on purpose:
// it is a partner-side reason a customer can't know, and picking it would blame Thyrocare's operations.
const RESCHEDULE_REASONS: { key: string; label: string }[] = [
  { key: "RESCHEDULE_CUSTOMER_UNAVAILABLE", label: "Customer unavailable at the scheduled time" },
  { key: "RESCHEDULE_CUSTOMER_POSTPONE", label: "Customer requested postponement due to travel/outstation" },
  { key: "RESCHEDULE_CUSTOMER_NOT_ON_FASTING", label: "Fasting was not completed, the customer requested rescheduling" },
  { key: "RESCHEDULE_INCORRECT_CUSTOMER_ADDRESS", label: "Incorrect address/location shared by the customer." },
  { key: "RESCHEDULE_OTHER_DSA", label: "Other" }, // needs free text in otherText
];

/** Rebuilds what a slot search needs (pincode, tests, patients) from a saved booking. Null if the row can't supply it. */
function rebuildSlotContext(row: JsonObject): { pincode: string; slotPatients: SlotPatient[] } | null {
  const raw = isObj(row.raw_response) ? row.raw_response : {};
  const pincode = cleanPincode(raw.pincode) ?? (typeof row.address === "string" ? row.address.match(/(\d{6})\s*$/)?.[1] ?? null : null);
  const tests: SlotPatient["items"] = (Array.isArray(row.tests) ? row.tests : []).filter(isObj).flatMap((t: JsonObject) => {
    const id = str(t.id);
    const type = str(t.type);
    const name = str(t.name);
    return id && type && name ? [{ id, type, name }] : [];
  });
  const savedPatients = (Array.isArray(row.patients) ? row.patients : []).filter(isObj);
  if (!pincode || !tests.length || !savedPatients.length) return null;
  return {
    pincode,
    slotPatients: savedPatients.map((p: JsonObject) => ({
      name: str(p.name) ?? undefined,
      gender: str(p.gender)?.toUpperCase(),
      age: Number.isInteger(Number(p.age)) ? Number(p.age) : undefined,
      ageType: str(p.age_type)?.toUpperCase(),
      items: tests,
    })),
  };
}

/**
 * { action:"reschedule-slots", order_no, appointment_date } -> same shape as "slots".
 * Uses the saved booking's own tests, patients and pincode, so it keeps working even if the catalogue has changed.
 */
const rescheduleSlots: Handler = async ({ userId, body }) => {
  const orderNo = parseOrderNo(body.order_no);
  const date = assertAppointmentDate(body.appointment_date);
  const { data: row } = await adminClient()
    .from("lab_orders")
    .select("tests, patients, address, raw_response")
    .eq("provider", "thyrocare")
    .eq("provider_order_id", orderNo)
    .eq("user_id", userId)
    .maybeSingle();
  if (!row) return fail(404, "not_found", "We couldn't find this booking.");
  const context = rebuildSlotContext(row);
  if (!context) return fail(409, "reschedule_not_allowed", "This booking can't be rescheduled online. Please contact support.");
  const out = await searchSlots(date, context.pincode, context.slotPatients);
  return jsonResponse({ success: true, appointment_date: date, time_zone: "Asia/Kolkata", slots: out });
};

/** { action:"reschedule-reasons" } -> { success, reasons:[{ key, label }] } */
const rescheduleReasons: Handler = () => Promise.resolve(jsonResponse({ success: true, reasons: RESCHEDULE_REASONS }));

/**
 * { action:"reschedule-order", order_no, appointment_date, start_time, reason_key, other_text? }
 * start_time = a slot's start_time from the slots step. Owner-only; checks live eligibility and slot availability first.
 */
const rescheduleOrder: Handler = async ({ userId, body }) => {
  const orderNo = parseOrderNo(body.order_no);
  const reason = RESCHEDULE_REASONS.find((r) => r.key === str(body.reason_key));
  if (!reason) return bad("invalid_reason", "Please choose a reason for rescheduling.");
  const otherText = (str(body.other_text) ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 250);
  if (reason.key === "RESCHEDULE_OTHER_DSA" && !otherText) return bad("invalid_reason", "Please tell us why you're rescheduling.");

  const date = assertAppointmentDate(body.appointment_date);
  const startTime = str(body.start_time);
  if (!startTime || !/^\d{2}:\d{2}$/.test(startTime)) return bad("invalid_slot", "Please select a valid collection time slot.");

  const admin = adminClient();
  const { data: row } = await admin
    .from("lab_orders")
    .select("id, status, slot_datetime, tests, patients, address, raw_response")
    .eq("provider", "thyrocare")
    .eq("provider_order_id", orderNo)
    .eq("user_id", userId)
    .maybeSingle();
  if (!row) return fail(404, "not_found", "We couldn't find this booking.");

  const status = (row.status ?? "").toLowerCase();
  if (status !== "scheduled" && status !== "requested") {
    return fail(409, "reschedule_not_allowed", "This booking can't be rescheduled any more.");
  }
  const currentWall = typeof row.slot_datetime === "string" ? wallClock(row.slot_datetime) : null;
  const newWall = `${date}T${startTime}:00`;
  if (currentWall === newWall) return bad("no_change", "That's already your appointment time. Please pick a different slot.");

  const context = rebuildSlotContext(row);
  if (!context) {
    console.error("Thyrocare reschedule: saved booking is missing pincode, tests or patients", { orderNo });
    return fail(409, "reschedule_not_allowed", "This booking can't be rescheduled online. Please contact support.");
  }
  const { pincode, slotPatients } = context;
  const raw = isObj(row.raw_response) ? row.raw_response : {};

  // Live eligibility (Thyrocare: "check the order's eligibility before rescheduling").
  const details = await thyrocareRequest("GET", `/partners/v1/orders/${encodeURIComponent(orderNo)}`);
  const opts = isObj(details.orderOptions) ? details.orderOptions : {};
  if (opts.isEligibleForReschedule !== true || opts.isOrderStatusEligibleForReschedule === false) {
    return fail(409, "reschedule_not_allowed", "This booking can't be rescheduled any more.");
  }

  // The new time must be a real, currently available slot for these tests.
  const available = await searchSlots(date, pincode, slotPatients);
  if (!available.some((s) => s.start_time === startTime)) {
    return fail(409, "slot_unavailable", "That time slot is no longer available. Please pick another slot.", { available_slots: available });
  }

  try {
    await thyrocareRequest("POST", `/partners/v1/orders/${encodeURIComponent(orderNo)}/reschedule`, {
      body: {
        appointmentDate: `${date} ${startTime}`, // yyyy-MM-dd HH:mm, read as IST
        reasonKey: reason.key,
        reasonText: reason.label,
        ...(reason.key === "RESCHEDULE_OTHER_DSA" ? { otherText } : {}),
      },
    });
  } catch (e) {
    if (e instanceof ThyrocareError) {
      if (e.code === "provider_timeout" || e.code === "provider_unreachable") {
        throw new ThyrocareError(e.status, e.code, "We couldn't confirm the new time. Please check your booking in a few minutes before trying again.");
      }
      if ([400, 404, 409, 422].includes(e.status)) {
        console.warn("Thyrocare refused reschedule:", e.status, e.code, e.message.slice(0, 200));
        throw new ThyrocareError(409, "reschedule_not_allowed", "This booking can't be rescheduled right now. Please try again in a few minutes or choose a different slot.");
      }
    }
    throw e;
  }

  // We know the exact IST wall-clock we asked for; the response's own time is UTC and not needed.
  const history = Array.isArray(raw.reschedules) ? raw.reschedules : [];
  const { error } = await admin.from("lab_orders").update({
    slot_datetime: newWall,
    raw_response: {
      ...raw,
      reschedules: [...history, { from: currentWall, to: newWall, reason_key: reason.key, other_text: otherText || null, at: new Date().toISOString() }],
    },
    updated_at: new Date().toISOString(),
  }).eq("id", row.id);
  if (error) console.error("Thyrocare rescheduled the order but updating lab_orders failed:", error.message);

  return jsonResponse({
    success: true,
    order_no: orderNo,
    status: "scheduled",
    appointment: { date, start_time: startTime, starts_at: newWall },
    message: "Your appointment has been rescheduled.",
  });
};

// ---------------------------------------------------------------------------
// Report (PDF only)
// ---------------------------------------------------------------------------

const REPORT_LINK_TTL_S = 300; // our own signed link for the customer: 5 minutes

/**
 * { action:"report", order_no, lead_id }   (lead_id = patients[].lead_id from order-details)
 * -> { success, url, expires_in, is_partial }
 *
 * Thyrocare's own link expires within minutes, so the PDF is copied into our private bucket and the customer gets a
 * short-lived link to OUR copy. A FULL report is stored once and reused. A PARTIAL one is refreshed on every request,
 * because more results may have been released since.
 */
const report: Handler = async ({ userId, body }) => {
  const orderNo = parseOrderNo(body.order_no);
  const leadId = str(body.lead_id);
  if (!leadId || !/^[A-Za-z0-9]{4,30}$/.test(leadId)) return bad("invalid_report", "We couldn't find this report.");

  const admin = adminClient();
  const { data: row } = await admin
    .from("lab_orders")
    .select("id")
    .eq("provider", "thyrocare")
    .eq("provider_order_id", orderNo)
    .eq("user_id", userId)
    .maybeSingle();
  if (!row) return fail(404, "not_found", "We couldn't find this booking.");

  const storage = admin.storage.from(REPORT_BUCKET);
  const dir = `${userId}/${orderNo}`;
  const sign = async (path: string, isPartial: boolean) => {
    const { data, error } = await storage.createSignedUrl(path, REPORT_LINK_TTL_S);
    if (error || !data?.signedUrl) {
      console.error("Could not sign report link:", error?.message);
      throw new ThyrocareError(500, "report_unavailable", "We couldn't open your report right now. Please try again.");
    }
    return jsonResponse({ success: true, url: data.signedUrl, expires_in: REPORT_LINK_TTL_S, is_partial: isPartial });
  };

  // A stored FULL report never changes, so serve it without calling Thyrocare. It only exists if it passed the
  // checks below for this very order, so the lead id is already known to belong to it.
  const fullPath = `${dir}/${leadId}-full.pdf`;
  const { data: stored } = await storage.list(dir, { limit: 100 });
  if (Array.isArray(stored) && stored.some((f: JsonObject) => f.name === `${leadId}-full.pdf`)) return await sign(fullPath, false);

  // Otherwise confirm with Thyrocare that this patient belongs to the order and the report is ready.
  const details = await thyrocareRequest("GET", `/partners/v1/orders/${encodeURIComponent(orderNo)}`);
  const patient = (Array.isArray(details.patients) ? details.patients : []).filter(isObj).find((p) => str(p.id) === leadId);
  if (!patient) return fail(404, "not_found", "We couldn't find this report.");
  if (patient.isReportAvailable !== true) return fail(409, "report_not_ready", "Your report isn't ready yet. We'll show it here as soon as it is.");
  const isPartial = str(patient.reportType)?.toUpperCase() !== "FULL";

  let resp: JsonObject;
  try {
    resp = await thyrocareRequest("GET", `/partners/v1/${encodeURIComponent(orderNo)}/reports/${encodeURIComponent(leadId)}`, {
      query: { type: "PDF" },
    });
  } catch (e) {
    if (e instanceof ThyrocareError && [400, 404, 409, 422].includes(e.status)) {
      console.warn("Thyrocare report not available:", e.status, e.code);
      throw new ThyrocareError(409, "report_not_ready", "Your report isn't ready yet. We'll show it here as soon as it is.");
    }
    throw e;
  }

  const path = await storeReportPdf(admin, userId, orderNo, leadId, isPartial, resp.reportUrl);
  return await sign(path, isPartial);
};

// Next: webhook (separate function) ...
const ACTIONS: Record<string, Handler> = {
  catalog,
  "catalog-item": catalogItem,
  serviceability,
  slots,
  cart,
  "create-order": createOrder,
  "order-details": orderDetails,
  "cancel-reasons": cancelReasons,
  "cancel-order": cancelOrder,
  "reschedule-reasons": rescheduleReasons,
  "reschedule-slots": rescheduleSlots,
  "reschedule-order": rescheduleOrder,
  report,
};

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return fail(401, "unauthorized", "Please sign in again.");
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!supabaseUrl || !anonKey) return fail(500, "not_configured", "Server is not configured.");

    const supabase = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return fail(401, "unauthorized", "Please sign in again.");

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "invalid_body", "Invalid request.");

    const handler = ACTIONS[String(body.action)];
    if (!handler) return fail(400, "invalid_action", "Invalid action");
    return await handler({ userId: user.id, body });
  } catch (e) {
    if (e instanceof ThyrocareError) {
      console.error("thyrocare-health provider error:", e.status, e.code, e.message);
      return fail(e.status, e.code, e.message);
    }
    console.error("thyrocare-health unexpected error:", e);
    return fail(500, "internal_error", "Something went wrong. Please try again.");
  }
}

serve(handleRequest);
