import { adminClient, thyrocareRequest, ThyrocareError, type JsonObject } from "./thyrocare.ts";

/**
 * Thyrocare data we cache in our own database (their APIs are rate-limited and recommend caching):
 *   - serviceable pincodes  -> thyrocare_serviceable_pincodes   (24h)
 *   - product catalogue     -> thyrocare_lab_catalog            (12h)
 *
 * Both refresh lazily on first use after expiry, guarded by a lock row in thyrocare_cache_meta so only one
 * request refreshes at a time. If a refresh fails, the old data keeps being served and we back off before retrying.
 */

type Admin = ReturnType<typeof adminClient>;

export function isObj(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function cleanPincode(value: unknown): string | null {
  const s = String(value ?? "").trim();
  return /^\d{6}$/.test(s) ? s : null;
}

export function money(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function int(value: unknown): number | null {
  const n = money(value);
  return n !== null && Number.isInteger(n) ? n : null;
}

function bool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

// ---------------------------------------------------------------------------
// Generic lazy-refresh cache
// ---------------------------------------------------------------------------

const REFRESH_LOCK_MS = 2 * 60_000;

async function acquireRefreshLock(admin: Admin, key: string): Promise<boolean> {
  const lockedUntil = new Date(Date.now() + REFRESH_LOCK_MS).toISOString();
  const inserted = await admin.from("thyrocare_cache_meta").insert({
    cache_key: key,
    expires_at: new Date(0).toISOString(),
    locked_until: lockedUntil,
  });
  if (!inserted.error) return true;
  const { data } = await admin
    .from("thyrocare_cache_meta")
    .update({ locked_until: lockedUntil })
    .eq("cache_key", key)
    .or(`locked_until.is.null,locked_until.lt.${new Date().toISOString()}`)
    .select("cache_key");
  return !!data?.length;
}

async function ensureFresh(
  admin: Admin,
  opts: {
    key: string;
    ttlMs: number;
    backoffMs: number;
    countRows: () => Promise<number>;
    refresh: () => Promise<void>;
  },
) {
  const { data: meta } = await admin.from("thyrocare_cache_meta").select("expires_at").eq("cache_key", opts.key).maybeSingle();
  if (meta && new Date(meta.expires_at).getTime() > Date.now()) return;

  const hasData = (await opts.countRows()) > 0;

  if (!(await acquireRefreshLock(admin, opts.key))) {
    // Someone else is refreshing. Stale data is fine; no data at all means the caller must retry shortly.
    if (hasData) return;
    throw new ThyrocareError(503, "cache_loading", "Loading lab data, please try again in a moment.");
  }
  try {
    await opts.refresh();
    await admin.from("thyrocare_cache_meta").update({
      expires_at: new Date(Date.now() + opts.ttlMs).toISOString(),
      locked_until: null,
    }).eq("cache_key", opts.key);
  } catch (e) {
    console.error(`Thyrocare refresh failed (${opts.key}):`, e instanceof Error ? e.message : e);
    await admin.from("thyrocare_cache_meta").update({
      locked_until: null,
      // With older data we keep serving it and back off; with none, the next request retries straight away.
      ...(hasData ? { expires_at: new Date(Date.now() + opts.backoffMs).toISOString() } : {}),
    }).eq("cache_key", opts.key);
    if (!hasData) throw e;
  }
}

async function countTable(admin: Admin, table: string): Promise<number> {
  const { count } = await admin.from(table).select("*", { count: "exact", head: true });
  return count ?? 0;
}

// ---------------------------------------------------------------------------
// Serviceable pincodes
// ---------------------------------------------------------------------------

// Home blood collection is what we sell, so PATHOLOGY. (ALL = pincodes serving ANY sample type, which would
// wrongly include areas that only offer e.g. ECG.)
const PINCODE_SERVICE_TYPE = "PATHOLOGY";
const UPSERT_CHUNK = 1000;

async function refreshPincodes(admin: Admin) {
  const startedAt = new Date().toISOString();
  const body = await thyrocareRequest("GET", "/partners/v1/serviceability/pincodes", {
    query: { serviceType: PINCODE_SERVICE_TYPE },
    timeoutMs: 30_000,
  });
  const groups: JsonObject[] = Array.isArray(body.serviceTypes) ? body.serviceTypes.filter(isObj) : [];
  const group = groups.find((g) => g.type === PINCODE_SERVICE_TYPE) ?? groups[0];

  const rows = new Map<string, JsonObject>();
  if (group && Array.isArray(group.pincodeWithCityAndState) && group.pincodeWithCityAndState.length) {
    for (const p of group.pincodeWithCityAndState) {
      const pincode = cleanPincode(isObj(p) ? p.pincode : null);
      if (pincode) rows.set(pincode, { pincode, city: str(p.city), state: str(p.state), refreshed_at: startedAt });
    }
  } else if (group && Array.isArray(group.pincodes)) {
    for (const p of group.pincodes) {
      const pincode = cleanPincode(p);
      if (pincode) rows.set(pincode, { pincode, city: null, state: null, refreshed_at: startedAt });
    }
  }
  // Never wipe a good cache because of an empty or malformed response.
  if (!rows.size) throw new ThyrocareError(502, "provider_empty", "Lab service is temporarily unavailable.");

  const all = [...rows.values()];
  for (let i = 0; i < all.length; i += UPSERT_CHUNK) {
    const { error } = await admin.from("thyrocare_serviceable_pincodes").upsert(all.slice(i, i + UPSERT_CHUNK));
    if (error) throw new Error(`pincode upsert failed: ${error.message}`);
  }
  await admin.from("thyrocare_serviceable_pincodes").delete().lt("refreshed_at", startedAt); // no longer listed
  console.log("Thyrocare pincodes refreshed:", all.length);
}

export async function lookupPincode(pincode: string) {
  const admin = adminClient();
  await ensureFresh(admin, {
    key: `pincodes:${PINCODE_SERVICE_TYPE}`,
    ttlMs: 24 * 60 * 60_000,
    backoffMs: 6 * 60_000, // Thyrocare: "try after 5 minutes" on 429
    countRows: () => countTable(admin, "thyrocare_serviceable_pincodes"),
    refresh: () => refreshPincodes(admin),
  });
  const { data, error } = await admin
    .from("thyrocare_serviceable_pincodes")
    .select("pincode, city, state")
    .eq("pincode", pincode)
    .maybeSingle();
  if (error) throw new Error(`pincode lookup failed: ${error.message}`);
  return { serviceable: !!data, city: data?.city ?? null, state: data?.state ?? null };
}

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

// Not verified against Thyrocare: if they cap pageSize lower, the loop still follows nextPage / isLastPage.
const CATALOG_PAGE_SIZE = 50;
const CATALOG_MAX_PAGES = 40;

async function fetchCatalogPass(gender?: "MALE" | "FEMALE"): Promise<JsonObject[]> {
  const out: JsonObject[] = [];
  let page = 1;
  for (let i = 0; i < CATALOG_MAX_PAGES; i++) {
    const body = await thyrocareRequest("GET", "/partners/v1/catalog/products", {
      query: { gender, page, pageSize: CATALOG_PAGE_SIZE },
      timeoutMs: 30_000,
    });
    const list = Array.isArray(body.skuList) ? body.skuList.filter(isObj) : [];
    out.push(...list);
    const next = Number(body.nextPage);
    if (body.isLastPage === true || !Number.isInteger(next) || next <= page || list.length === 0) break;
    page = next;
  }
  return out;
}

const skuKey = (id: string, type: string) => `${id}|${type}`;

function toCatalogRow(sku: JsonObject, syncedAt: string, genders: string[] | null): JsonObject | null {
  const id = str(sku.id);
  const type = str(sku.type)?.toUpperCase();
  if (!id || !type) return null;
  const rate = isObj(sku.rate) ? sku.rate : {};
  const ben = isObj(sku.beneficiaries) ? sku.beneficiaries : {};
  const flags = isObj(sku.flags) ? sku.flags : {};
  // is_featured and sort_order are deliberately left out so our own curation survives every sync.
  return {
    provider_item_id: id,
    sku_type: type,
    name: str(sku.name) ?? id,
    aliases: Array.isArray(sku.aliases) ? sku.aliases.map(str).filter(Boolean) : [],
    no_of_tests: int(sku.noOfTestsIncluded),
    tests_included: Array.isArray(sku.testsIncluded) ? sku.testsIncluded.filter(isObj) : [],
    currency: str(rate.currency) ?? "INR",
    mrp: money(rate.listingPrice),
    selling_price: money(rate.sellingPrice),
    discount_percentage: money(rate.discountPercentage),
    notational_incentive: money(rate.notationalIncentive),
    beneficiaries_min: int(ben.min),
    beneficiaries_multiple: int(ben.multiple),
    beneficiaries_max: int(ben.max),
    can_add_post_order: bool(ben.canAddPostOrder),
    is_fasting_required: bool(flags.isFastingRequired),
    is_home_collectible: bool(flags.isHomeCollectible),
    is_postpaid: bool(flags.isPostpaid),
    genders,
    is_active: true,
    synced_at: syncedAt,
    updated_at: syncedAt,
  };
}

async function refreshCatalog(admin: Admin) {
  const syncedAt = new Date().toISOString();
  const base = await fetchCatalogPass();
  // Some tests are gender-specific. Learn which genders each SKU is offered for from per-gender passes.
  // A pass that fails or comes back empty is not trusted (genders stay NULL = no restriction).
  const [male, female] = await Promise.all([
    fetchCatalogPass("MALE").catch(() => [] as JsonObject[]),
    fetchCatalogPass("FEMALE").catch(() => [] as JsonObject[]),
  ]);
  const trustGenders = male.length > 0 && female.length > 0;
  const maleKeys = new Set(male.map((s) => skuKey(str(s.id) ?? "", str(s.type)?.toUpperCase() ?? "")));
  const femaleKeys = new Set(female.map((s) => skuKey(str(s.id) ?? "", str(s.type)?.toUpperCase() ?? "")));

  const rows = new Map<string, JsonObject>();
  // base first; SKUs that only show up in a gender pass are still added.
  for (const sku of [...base, ...male, ...female]) {
    const id = str(sku.id);
    const type = str(sku.type)?.toUpperCase();
    if (!id || !type) continue;
    const key = skuKey(id, type);
    if (rows.has(key)) continue;
    const genders = trustGenders
      ? [...(maleKeys.has(key) ? ["MALE"] : []), ...(femaleKeys.has(key) ? ["FEMALE"] : [])]
      : null;
    const row = toCatalogRow(sku, syncedAt, genders && genders.length ? genders : null);
    if (row) rows.set(key, row);
  }
  // Never wipe a good catalogue because of an empty or malformed response.
  if (!rows.size) throw new ThyrocareError(502, "provider_empty", "Lab service is temporarily unavailable.");

  const all = [...rows.values()];
  for (let i = 0; i < all.length; i += 50) {
    const { error } = await admin.from("thyrocare_lab_catalog").upsert(all.slice(i, i + 50), {
      onConflict: "provider_item_id,sku_type",
    });
    if (error) throw new Error(`catalog upsert failed: ${error.message}`);
  }
  // Keep rows Thyrocare stopped listing (old orders point at them), just hide them.
  await admin.from("thyrocare_lab_catalog").update({ is_active: false }).lt("synced_at", syncedAt);
  console.log("Thyrocare catalogue refreshed:", all.length);
}

async function ensureCatalogFresh(admin: Admin) {
  await ensureFresh(admin, {
    key: "catalog:products",
    ttlMs: 12 * 60 * 60_000,
    backoffMs: 10 * 60_000,
    countRows: () => countTable(admin, "thyrocare_lab_catalog"),
    refresh: () => refreshCatalog(admin),
  });
}

const KIND_BY_TYPE: Record<string, string> = { PSKU: "test", SSKU: "package", OFFER: "offer", OSKU: "other" };

const HOME_COLLECTIBLE = "is_home_collectible.is.null,is_home_collectible.eq.true";

/** Customer-safe list (no incentive, no per-test breakdown). */
export async function listCatalog(opts: { gender?: string | null; search?: string | null } = {}) {
  const admin = adminClient();
  await ensureCatalogFresh(admin);
  const { data, error } = await admin
    .from("thyrocare_lab_catalog")
    .select(
      "provider_item_id, sku_type, name, aliases, no_of_tests, currency, mrp, selling_price, discount_percentage, " +
        "beneficiaries_min, beneficiaries_multiple, beneficiaries_max, can_add_post_order, is_fasting_required, " +
        "is_postpaid, genders, is_featured, sort_order",
    )
    .eq("is_active", true)
    .not("selling_price", "is", null)
    .or(HOME_COLLECTIBLE)
    .order("is_featured", { ascending: false })
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .limit(2000);
  if (error) throw new Error(`catalog read failed: ${error.message}`);

  const gender = opts.gender?.toUpperCase() ?? null;
  const search = opts.search?.trim().toLowerCase() ?? "";
  return (data ?? [])
    .filter((r: JsonObject) => !(gender && r.genders?.length && (gender === "MALE" || gender === "FEMALE") && !r.genders.includes(gender)))
    .filter((r: JsonObject) =>
      !search || r.name.toLowerCase().includes(search) || (r.aliases ?? []).some((a: string) => a.toLowerCase().includes(search))
    )
    .map((r: JsonObject) => ({
      id: r.provider_item_id,
      type: r.sku_type,
      kind: KIND_BY_TYPE[r.sku_type] ?? "other",
      name: r.name,
      aliases: r.aliases ?? [],
      no_of_tests: r.no_of_tests,
      currency: r.currency,
      mrp: r.mrp,
      selling_price: r.selling_price,
      discount_percentage: r.discount_percentage,
      is_fasting_required: r.is_fasting_required,
      genders: r.genders,
      beneficiaries: { min: r.beneficiaries_min, multiple: r.beneficiaries_multiple, max: r.beneficiaries_max },
      is_featured: r.is_featured,
    }));
}

/** One SKU with its parameters grouped by groupName (for the "what's included" view). */
export async function getCatalogItemDetails(id: string, type?: string | null) {
  const admin = adminClient();
  await ensureCatalogFresh(admin);
  let q = admin
    .from("thyrocare_lab_catalog")
    .select("provider_item_id, sku_type, name, tests_included, no_of_tests")
    .eq("provider_item_id", id)
    .eq("is_active", true);
  if (type) q = q.eq("sku_type", type);
  const { data, error } = await q.limit(1).maybeSingle();
  if (error) throw new Error(`catalog item read failed: ${error.message}`);
  if (!data) return null;

  const groups = new Map<string, string[]>();
  for (const t of Array.isArray(data.tests_included) ? data.tests_included : []) {
    const name = str(t?.name);
    if (!name) continue;
    const group = str(t?.groupName) ?? "Tests included";
    groups.set(group, [...(groups.get(group) ?? []), name]);
  }
  return {
    id: data.provider_item_id,
    type: data.sku_type,
    name: data.name,
    no_of_tests: data.no_of_tests,
    groups: [...groups.entries()].map(([group, tests]) => ({ group, tests })),
  };
}

export type ResolvedItem = {
  id: string;
  type: string;
  name: string;
  genders: string[] | null;
  currency: string;
  mrp: number | null;
  selling_price: number | null;
  is_postpaid: boolean | null;
  beneficiaries: { min: number | null; multiple: number | null; max: number | null };
};

/**
 * Looks the browser's selections up in OUR catalogue so type, name and price come from the database,
 * never from the request. Items that don't exist (or are inactive / not home-collectible) are returned in `missing`.
 */
export async function resolveCatalogItems(selected: { id: string; type?: string | null }[]) {
  const admin = adminClient();
  await ensureCatalogFresh(admin);
  const ids = [...new Set(selected.map((s) => s.id))];
  const { data, error } = await admin
    .from("thyrocare_lab_catalog")
    .select("provider_item_id, sku_type, name, genders, currency, mrp, selling_price, is_postpaid, beneficiaries_min, beneficiaries_multiple, beneficiaries_max")
    .in("provider_item_id", ids)
    .eq("is_active", true)
    .or(HOME_COLLECTIBLE);
  if (error) throw new Error(`catalog resolve failed: ${error.message}`);

  const byId = new Map<string, JsonObject[]>();
  for (const r of data ?? []) byId.set(r.provider_item_id, [...(byId.get(r.provider_item_id) ?? []), r]);

  const found = new Map<string, ResolvedItem>();
  const missing: string[] = [];
  for (const s of selected) {
    const candidates = byId.get(s.id) ?? [];
    const row = s.type ? candidates.find((c) => c.sku_type === s.type) : candidates.length === 1 ? candidates[0] : undefined;
    if (!row) {
      missing.push(s.id);
      continue;
    }
    found.set(`${s.id}|${s.type ?? ""}`, {
      id: row.provider_item_id,
      type: row.sku_type,
      name: row.name,
      genders: row.genders ?? null,
      currency: row.currency ?? "INR",
      mrp: row.mrp,
      selling_price: row.selling_price,
      is_postpaid: row.is_postpaid ?? null,
      beneficiaries: { min: row.beneficiaries_min, multiple: row.beneficiaries_multiple, max: row.beneficiaries_max },
    });
  }
  return { found, missing };
}
