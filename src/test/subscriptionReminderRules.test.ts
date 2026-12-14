import { describe, it, expect } from "vitest";
import {
  buildCheckoutUrls,
  classifyReminderStage,
  formatPlanLabel,
  formatReminderSummary,
} from "../../supabase/functions/_shared/subscriptionReminderRules";

const NOW = new Date("2026-12-14T04:30:00.000Z").getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("subscriptionReminderRules", () => {
  it("classifies trial reminders cleanly across 2d, last day, and expired", () => {
    const emptyActive = new Set<string>();
    expect(
      classifyReminderStage(
        {
          id: "s1",
          user_id: "u1",
          plan_type: "pro",
          billing_cycle: "trial",
          status: "active",
          is_trial: true,
          expires_at: new Date(NOW + 36 * HOUR).toISOString(),
        },
        NOW,
        emptyActive,
      ),
    ).toBe("trial_2d");

    expect(
      classifyReminderStage(
        {
          id: "s1",
          user_id: "u1",
          plan_type: "pro",
          billing_cycle: "trial",
          status: "active",
          is_trial: true,
          expires_at: new Date(NOW + 12 * HOUR).toISOString(),
        },
        NOW,
        emptyActive,
      ),
    ).toBe("trial_last_day");

    expect(
      classifyReminderStage(
        {
          id: "s1",
          user_id: "u1",
          plan_type: "pro",
          billing_cycle: "trial",
          status: "expired",
          is_trial: true,
          expires_at: new Date(NOW - 2 * DAY).toISOString(),
        },
        NOW,
        emptyActive,
      ),
    ).toBe("trial_expired");
  });

  it("skips expired reminders if user already renewed to an active subscription", () => {
    const activeUsers = new Set(["u1"]);
    expect(
      classifyReminderStage(
        {
          id: "s-old",
          user_id: "u1",
          plan_type: "pro",
          billing_cycle: "trial",
          status: "expired",
          is_trial: true,
          expires_at: new Date(NOW - DAY).toISOString(),
        },
        NOW,
        activeUsers,
      ),
    ).toBeNull();
  });

  it("classifies paid renewal reminders and ignores vitals-storage add-on", () => {
    const emptyActive = new Set<string>();
    expect(
      classifyReminderStage(
        {
          id: "s2",
          user_id: "u2",
          plan_type: "basic",
          billing_cycle: "monthly",
          status: "active",
          is_trial: false,
          expires_at: new Date(NOW + 5 * DAY).toISOString(),
        },
        NOW,
        emptyActive,
      ),
    ).toBe("renewal_7d");

    expect(
      classifyReminderStage(
        {
          id: "s3",
          user_id: "u3",
          plan_type: "vitals-storage",
          billing_cycle: "monthly",
          status: "active",
          is_trial: false,
          expires_at: new Date(NOW + DAY).toISOString(),
        },
        NOW,
        emptyActive,
      ),
    ).toBeNull();
  });

  it("formats plan labels, external checkout URLs, and WhatsApp summaries", () => {
    expect(formatPlanLabel("pro")).toBe("Premium");
    expect(formatPlanLabel("basic")).toBe("Basic");

    const urls = buildCheckoutUrls("user-123");
    expect(urls.portalUrl).toBe("https://iamgood.lovable.app/subscription");
    expect(urls.basicUrl).toContain("https://futurewave.in/pay?plan=basic");
    expect(urls.premiumUrl).toContain("https://futurewave.in/pay?plan=premium");

    const guardianMsg = formatReminderSummary({
      stage: "trial_2d",
      wardName: "Asha",
      planLabel: "Premium",
      expiresDateLabel: "16 Dec",
      isGuardianCopy: true,
    });
    expect(guardianMsg).toContain("Asha's 7-day Check-iN Premium trial ends in 2 days (16 Dec)");
  });
});
