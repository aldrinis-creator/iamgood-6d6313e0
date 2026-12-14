export type ReminderStage =
  | "trial_2d"
  | "trial_last_day"
  | "trial_expired"
  | "renewal_7d"
  | "renewal_1d"
  | "renewal_expired";

export interface SubscriptionRowLike {
  id: string;
  user_id: string;
  plan_type: string;
  billing_cycle: string;
  status: string;
  is_trial: boolean | null;
  expires_at: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Maps internal plan keys (including legacy 'pro') to user-facing labels. */
export function formatPlanLabel(planType: string | null | undefined): string {
  switch ((planType || "").toLowerCase()) {
    case "pro":
    case "premium":
      return "Premium";
    case "basic":
      return "Basic";
    case "premium-plus":
      return "Premium Plus";
    default:
      return "Check-iN";
  }
}

/**
 * Determines which reminder stage (if any) applies to a subscription at `nowMs`.
 * Expects `activePaidOrLiveUserIds` to contain users who currently have an active
 * unexpired subscription so expired old rows are skipped once a user renews.
 */
export function classifyReminderStage(
  sub: SubscriptionRowLike,
  nowMs: number,
  activeUserIds: Set<string>,
): ReminderStage | null {
  if (!sub || sub.plan_type === "vitals-storage") return null;

  const expiresMs = new Date(sub.expires_at).getTime();
  if (!Number.isFinite(expiresMs)) return null;

  const isTrial = !!sub.is_trial || sub.billing_cycle === "trial";
  const diffMs = expiresMs - nowMs;

  if (sub.status === "active" && diffMs > 0) {
    if (isTrial) {
      if (diffMs <= DAY_MS) return "trial_last_day";
      if (diffMs <= 2 * DAY_MS) return "trial_2d";
      return null;
    }
    if (diffMs <= 2 * DAY_MS) return "renewal_1d";
    if (diffMs <= 7 * DAY_MS) return "renewal_7d";
    return null;
  }

  // Expired recently (either status='expired' or active row just past expires_at)
  const expiredAgeMs = nowMs - expiresMs;
  if (expiredAgeMs >= 0 && expiredAgeMs <= 7 * DAY_MS) {
    if (activeUserIds.has(sub.user_id)) return null;
    return isTrial ? "trial_expired" : "renewal_expired";
  }

  return null;
}

/** Builds external web portal & direct Razorpay checkout URLs for Email / WhatsApp reminders. */
export function buildCheckoutUrls(userId: string) {
  const portalUrl = "https://iamgood.lovable.app/subscription";
  const successCallback = encodeURIComponent(portalUrl);
  const basicUrl = `https://futurewave.in/pay?plan=basic&billing=monthly&user_id=${encodeURIComponent(userId)}&app_callback=${successCallback}`;
  const premiumUrl = `https://futurewave.in/pay?plan=premium&billing=monthly&user_id=${encodeURIComponent(userId)}&app_callback=${successCallback}`;
  return { portalUrl, basicUrl, premiumUrl };
}

/** Short single-line summary suited for WhatsApp template variables. */
export function formatReminderSummary(opts: {
  stage: ReminderStage;
  wardName: string;
  planLabel: string;
  expiresDateLabel: string;
  isGuardianCopy: boolean;
}): string {
  const subject = opts.isGuardianCopy ? `${opts.wardName}'s` : "your";
  switch (opts.stage) {
    case "trial_2d":
      return `${subject} 7-day Check-iN Premium trial ends in 2 days (${opts.expiresDateLabel})`;
    case "trial_last_day":
      return `${subject} 7-day Check-iN Premium trial ends today (${opts.expiresDateLabel})`;
    case "trial_expired":
      return `${subject} 7-day Check-iN Premium trial ended on ${opts.expiresDateLabel}`;
    case "renewal_7d":
      return `${subject} Check-iN ${opts.planLabel} plan renews on ${opts.expiresDateLabel}`;
    case "renewal_1d":
      return `${subject} Check-iN ${opts.planLabel} plan expires tomorrow (${opts.expiresDateLabel})`;
    case "renewal_expired":
      return `${subject} Check-iN ${opts.planLabel} plan expired on ${opts.expiresDateLabel}`;
  }
}
