import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

/**
 * Thyrocare B2C partner API client (server-side only).
 *
 * - Handles login, JWT caching (table: thyrocare_auth_tokens) and a single auto re-login on 401.
 * - Every call sends the common headers: Partner-Id, Request-Id (fresh UUID per call), User-Agent.
 * - Credentials never leave the server. The browser only ever talks to our edge functions.
 *
 * Secrets (Supabase > Edge Functions > Secrets):
 *   THYROCARE_PARTNER_ID   (required)
 *   THYROCARE_USERNAME     (required)  5-10 chars, uppercase letters + digits
 *   THYROCARE_PASSWORD     (required)  min 6 chars
 *   THYROCARE_BASE_URL     (optional)  host only; defaults to the SANDBOX host
 *   THYROCARE_USER_AGENT   (optional)
 */

// deno-lint-ignore no-explicit-any
export type JsonObject = Record<string, any>;

const PROVIDER_TIMEOUT_MS = 20_000;
// Treat a cached token as expired this long before its real expiry, so it never dies mid-request.
const TOKEN_SAFETY_MARGIN_MS = 5 * 60_000;

export const BASE_URL = (() => {
  const configured = Deno.env.get("THYROCARE_BASE_URL")?.trim();
  const url = configured && /^https:\/\//i.test(configured)
    ? configured.replace(/\/partners\/v1.*$/i, "")
    : "https://api-sandbox.thyrocare.com";
  return url.replace(/\/+$/, "");
})();
console.log("Thyrocare API host:", new URL(BASE_URL).host);

const ENV_KEY = new URL(BASE_URL).host; // sandbox and prod tokens are cached separately

export class ThyrocareError extends Error {
  status: number;
  code: string;
  providerBody: JsonObject;
  constructor(status: number, code: string, message: string, providerBody: JsonObject = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.providerBody = providerBody;
  }
}

function commonHeaders(): Record<string, string> {
  const partnerId = Deno.env.get("THYROCARE_PARTNER_ID")?.trim();
  if (!partnerId) throw new ThyrocareError(500, "not_configured", "Thyrocare is not configured.");
  return {
    "Partner-Id": partnerId,
    "Request-Id": crypto.randomUUID(),
    "User-Agent": Deno.env.get("THYROCARE_USER_AGENT")?.trim() || "iamgood-partner/1.0",
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function readJson(response: Response): Promise<JsonObject> {
  if (response.status === 204) return {};
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : { data: parsed };
  } catch {
    return { message: text };
  }
}

function jwtExpiryMs(token: string): number | null {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function adminClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new ThyrocareError(500, "not_configured", "Server is not configured.");
  return createClient(url, key);
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = PROVIDER_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  // Path only: never the query string or headers (no tokens, no personal data in logs).
  const where = `${init.method ?? "GET"} ${new URL(url).pathname}`;
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    const aborted = e instanceof DOMException && e.name === "AbortError";
    // These lines are what tells a slow Thyrocare apart from a blocked or unreachable one.
    console.error(
      aborted ? "Thyrocare request timed out" : "Thyrocare request failed to connect",
      { request: where, host: new URL(url).host, ms: Date.now() - started, error: aborted ? "timeout" : e instanceof Error ? e.message : String(e) },
    );
    throw new ThyrocareError(
      aborted ? 504 : 502,
      aborted ? "provider_timeout" : "provider_unreachable",
      aborted ? "Thyrocare took too long to respond." : "Could not reach Thyrocare.",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Calls the Login API and caches the JWT. */
async function login(): Promise<string> {
  const username = Deno.env.get("THYROCARE_USERNAME")?.trim();
  const password = Deno.env.get("THYROCARE_PASSWORD");
  if (!username || !password) throw new ThyrocareError(500, "not_configured", "Thyrocare is not configured.");

  const response = await fetchWithTimeout(`${BASE_URL}/partners/v1/auth/login`, {
    method: "POST",
    headers: commonHeaders(),
    body: JSON.stringify({ username, password }),
  }, 30_000);
  const body = await readJson(response);
  const token = typeof body.token === "string" ? body.token : null;
  if (!response.ok || !token) {
    console.error("Thyrocare login failed:", response.status, JSON.stringify(body).slice(0, 300));
    // Our own credentials are wrong or inactive: a server problem, not something the customer can fix.
    throw new ThyrocareError(502, "provider_auth_failed", "Lab service is temporarily unavailable.", body);
  }

  const expMs = jwtExpiryMs(token) ?? Date.now() + 2 * 60 * 60_000; // fallback: assume 2h
  const { error } = await adminClient().from("thyrocare_auth_tokens").upsert({
    env_key: ENV_KEY,
    token,
    expires_at: new Date(expMs).toISOString(),
    updated_at: new Date().toISOString(),
  });
  if (error) console.error("Could not cache Thyrocare token:", error.message);
  return token;
}

async function getToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const { data } = await adminClient()
      .from("thyrocare_auth_tokens")
      .select("token, expires_at")
      .eq("env_key", ENV_KEY)
      .maybeSingle();
    if (data?.token && new Date(data.expires_at).getTime() - TOKEN_SAFETY_MARGIN_MS > Date.now()) {
      return data.token;
    }
  }
  return await login();
}

/** Masks emails and long digit runs (phone numbers, ids) before anything from a provider body reaches the logs. */
function redactForLog(text: string): string {
  return text.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]").replace(/\d{8,}/g, "[number]");
}

/** Pulls human-readable reasons out of whatever shape an error body has (message, error, errors[], nested objects). */
function extractProviderMessage(body: JsonObject): string {
  const collect = (value: unknown, depth = 0): string[] => {
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (depth > 3 || value === null || typeof value !== "object") return [];
    if (Array.isArray(value)) return value.flatMap((v) => collect(v, depth + 1)).slice(0, 5);
    const o = value as JsonObject;
    const parts = [
      ...["message", "error", "errorMessage", "detail", "description", "title", "defaultMessage"].flatMap((k) => collect(o[k], depth + 1)),
      ...["errors", "details", "data", "violations", "fieldErrors"].flatMap((k) => collect(o[k], depth + 1)),
    ];
    const field = typeof o.field === "string" ? o.field : typeof o.path === "string" ? o.path : null;
    if (field && parts.length) parts[0] = `${field}: ${parts[0]}`;
    return parts;
  };
  return [...new Set(collect(body))].slice(0, 3).join("; ").slice(0, 300);
}

/**
 * Authenticated call to a Thyrocare endpoint, e.g. thyrocareRequest("GET", "/partners/v1/catalog").
 * Retries once with a fresh token on 401. Returns the parsed JSON body; throws ThyrocareError otherwise.
 */
export async function thyrocareRequest(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  options: { query?: Record<string, string | number | undefined>; body?: JsonObject; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<JsonObject> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(options.query ?? {})) {
    if (v !== undefined && v !== "") qs.set(k, String(v));
  }
  const url = `${BASE_URL}${path}${qs.toString() ? `?${qs}` : ""}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken(attempt > 0);
    const response = await fetchWithTimeout(url, {
      method,
      headers: { ...commonHeaders(), ...(options.headers ?? {}), Authorization: `Bearer ${token}` },
      body: options.body && method !== "GET" ? JSON.stringify(options.body) : undefined,
    }, options.timeoutMs);
    if (response.status === 401 && attempt === 0) continue; // token expired or revoked: re-login once
    const body = await readJson(response);
    if (!response.ok) {
      // Thyrocare's error bodies come in several shapes, so the real reason was being lost. Log what it said
      // (emails and long digit runs masked, length capped) so a failed call can be diagnosed from the function logs.
      console.error("Thyrocare API error", {
        request: `${method} ${path}`,
        status: response.status,
        detail: redactForLog(JSON.stringify(body)).slice(0, 600),
      });
      const detail = extractProviderMessage(body);
      throw new ThyrocareError(
        response.status >= 500 ? 502 : response.status,
        typeof body.code === "string" ? body.code : "provider_error",
        // Server-side failures can carry internal text (stack traces, index errors): never show those.
        response.status >= 500 ? "Thyrocare is having trouble right now. Please try again." : detail || "Thyrocare could not process this request.",
        body,
      );
    }
    return body;
  }
  throw new ThyrocareError(502, "provider_auth_failed", "Lab service is temporarily unavailable.");
}
