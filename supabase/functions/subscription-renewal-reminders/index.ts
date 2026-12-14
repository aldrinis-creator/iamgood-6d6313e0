import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { requireCronOrAdmin, serviceClient } from "../_shared/guard.ts";
import { normalizeIndianPhone, sendWhatsAppTemplate, WA_NAMESPACE_V2 } from "../_shared/msg91Whatsapp.ts";
import {
  buildCheckoutUrls,
  classifyReminderStage,
  formatPlanLabel,
  formatReminderSummary,
  type ReminderStage,
  type SubscriptionRowLike,
} from "../_shared/subscriptionReminderRules.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const DAY_MS = 24 * 60 * 60 * 1000;

interface TargetRecipient {
  role: "user" | "guardian";
  name: string;
  email: string | null;
  phone: string | null;
  isGuardianCopy: boolean;
}

async function claimLogSlot(
  sb: ReturnType<typeof serviceClient>,
  row: {
    subscription_id: string;
    user_id: string;
    stage: ReminderStage;
    channel: "email" | "whatsapp";
    recipient_role: "user" | "guardian";
    recipient: string;
  },
): Promise<{ claimed: boolean; id?: string }> {
  const { data, error } = await sb
    .from("subscription_reminder_log")
    .insert({ ...row, status: "claimed" })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return { claimed: false };
    throw error;
  }
  return { claimed: true, id: data.id };
}

async function sendReminderEmail(opts: {
  supabaseUrl: string;
  serviceKey: string;
  sub: SubscriptionRowLike;
  stage: ReminderStage;
  target: TargetRecipient;
  wardName: string;
  planLabel: string;
  urls: ReturnType<typeof buildCheckoutUrls>;
}): Promise<void> {
  const res = await fetch(`${opts.supabaseUrl}/functions/v1/send-transactional-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${opts.serviceKey}`,
    },
    body: JSON.stringify({
      templateName: "subscription-reminder",
      recipientEmail: opts.target.email,
      idempotencyKey: `sub-reminder-${opts.sub.id}-${opts.stage}-${opts.target.role}-${opts.target.email}`,
      templateData: {
        recipientName: opts.target.name,
        wardName: opts.wardName,
        isGuardianCopy: opts.target.isGuardianCopy,
        stage: opts.stage,
        planLabel: opts.planLabel,
        expiresAt: opts.sub.expires_at,
        portalUrl: opts.urls.portalUrl,
        basicUrl: opts.urls.basicUrl,
        premiumUrl: opts.urls.premiumUrl,
      },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`send-transactional-email ${res.status}: ${errText}`);
  }
  await res.text().catch(() => "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const denied = await requireCronOrAdmin(req, corsHeaders);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    /* empty body allowed for cron */
  }
  const dryRun = body?.dryRun === true;
  const maxRows = typeof body?.limit === "number" && body.limit > 0 ? Math.min(body.limit, 500) : 200;

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const waTemplateName = (Deno.env.get("WA_SUBSCRIPTION_TEMPLATE_NAME") || "").trim();
  const sb = serviceClient();

  const now = new Date();
  const nowMs = now.getTime();
  const windowStartIso = new Date(nowMs - 7 * DAY_MS).toISOString();
  const windowEndIso = new Date(nowMs + 7 * DAY_MS).toISOString();

  // Fetch all currently active unexpired subscriptions to prevent reminding users who already renewed.
  const { data: liveSubs, error: liveErr } = await sb
    .from("subscriptions")
    .select("user_id")
    .eq("status", "active")
    .neq("plan_type", "vitals-storage")
    .gt("expires_at", now.toISOString());

  if (liveErr) {
    console.error("Failed loading active subscriptions:", liveErr);
    return json({ error: "Could not load active subscriptions" }, 500);
  }
  const activeUserIds = new Set<string>((liveSubs || []).map((r: { user_id: string }) => r.user_id));

  // Fetch candidate subscriptions in the [-7d, +7d] window
  const { data: candidates, error: candErr } = await sb
    .from("subscriptions")
    .select("id, user_id, plan_type, billing_cycle, status, is_trial, expires_at")
    .neq("plan_type", "vitals-storage")
    .in("status", ["active", "expired"])
    .gte("expires_at", windowStartIso)
    .lte("expires_at", windowEndIso)
    .order("expires_at", { ascending: false })
    .limit(maxRows);

  if (candErr) {
    console.error("Failed loading candidate subscriptions:", candErr);
    return json({ error: "Could not load candidate subscriptions" }, 500);
  }

  let emailsSent = 0;
  let whatsappSent = 0;
  let whatsappSkippedNoTemplate = 0;
  const results: Array<Record<string, unknown>> = [];
  const seenUserStage = new Set<string>();

  for (const sub of (candidates || []) as SubscriptionRowLike[]) {
    const stage = classifyReminderStage(sub, nowMs, activeUserIds);
    if (!stage) continue;

    // Never send duplicate reminders for the same user+stage in a single run
    const dedupeKey = `${sub.user_id}:${stage}`;
    if (seenUserStage.has(dedupeKey)) continue;
    seenUserStage.add(dedupeKey);

    const { data: profile } = await sb
      .from("profiles")
      .select("full_name, phone")
      .eq("id", sub.user_id)
      .maybeSingle();

    const wardName = profile?.full_name?.trim() || "there";
    let userEmail: string | null = null;
    try {
      const { data: authData } = await sb.auth.admin.getUserById(sub.user_id);
      const rawEmail = authData?.user?.email?.trim() || null;
      if (rawEmail && !rawEmail.endsWith("@phone.checkin.app")) {
        userEmail = rawEmail;
      }
    } catch (err) {
      console.error(`auth lookup failed for ${sub.user_id}:`, err);
    }

    const userPhone = normalizeIndianPhone(profile?.phone);

    // Primary accepted guardian (often the adult child managing billing)
    const { data: guardians } = await sb
      .from("guardians")
      .select("guardian_name, guardian_email, guardian_phone, is_primary")
      .eq("user_id", sub.user_id)
      .eq("status", "accepted")
      .order("is_primary", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(1);

    const primaryGuardian = guardians?.[0] || null;
    const targets: TargetRecipient[] = [
      {
        role: "user",
        name: wardName,
        email: userEmail,
        phone: userPhone,
        isGuardianCopy: false,
      },
    ];

    if (primaryGuardian) {
      const gEmail = primaryGuardian.guardian_email?.trim() || null;
      const gPhone = normalizeIndianPhone(primaryGuardian.guardian_phone);
      const distinctEmail = gEmail && gEmail.toLowerCase() !== userEmail?.toLowerCase() ? gEmail : null;
      const distinctPhone = gPhone && gPhone !== userPhone ? gPhone : null;
      if (distinctEmail || distinctPhone) {
        targets.push({
          role: "guardian",
          name: primaryGuardian.guardian_name?.trim() || "Guardian",
          email: distinctEmail,
          phone: distinctPhone,
          isGuardianCopy: true,
        });
      }
    }

    if (dryRun) {
      results.push({
        subscriptionId: sub.id,
        userId: sub.user_id,
        stage,
        targets: targets.map((t) => ({ role: t.role, hasEmail: !!t.email, hasPhone: !!t.phone })),
      });
      continue;
    }

    const planLabel = sub.is_trial ? "Premium (7-Day Trial)" : formatPlanLabel(sub.plan_type);
    const urls = buildCheckoutUrls(sub.user_id);
    const expiresDateLabel = new Date(sub.expires_at).toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
    });

    for (const target of targets) {
      // 1. Email delivery
      if (target.email) {
        const claim = await claimLogSlot(sb, {
          subscription_id: sub.id,
          user_id: sub.user_id,
          stage,
          channel: "email",
          recipient_role: target.role,
          recipient: target.email.toLowerCase(),
        });
        if (claim.claimed && claim.id) {
          try {
            await sendReminderEmail({
              supabaseUrl,
              serviceKey,
              sub,
              stage,
              target,
              wardName,
              planLabel,
              urls,
            });
            await sb.from("subscription_reminder_log").update({ status: "sent" }).eq("id", claim.id);
            emailsSent++;
          } catch (err) {
            console.error(`Email reminder failed (${sub.id}, ${target.role}):`, err);
            // Release claim so transient failures retry on next cron run
            await sb.from("subscription_reminder_log").delete().eq("id", claim.id);
          }
        }
      }

      // 2. WhatsApp delivery via MSG91 approved template
      if (target.phone) {
        if (!waTemplateName) {
          whatsappSkippedNoTemplate++;
          continue;
        }
        const claim = await claimLogSlot(sb, {
          subscription_id: sub.id,
          user_id: sub.user_id,
          stage,
          channel: "whatsapp",
          recipient_role: target.role,
          recipient: target.phone,
        });
        if (claim.claimed && claim.id) {
          const summary = formatReminderSummary({
            stage,
            wardName,
            planLabel,
            expiresDateLabel,
            isGuardianCopy: target.isGuardianCopy,
          });
          const wa = await sendWhatsAppTemplate({
            templateName: waTemplateName,
            languageCode: "en",
            namespace: WA_NAMESPACE_V2,
            recipients: [
              {
                to: [target.phone],
                components: {
                  body_1: target.name,
                  body_2: summary,
                  body_3: "Basic ₹99/mo or Premium ₹199/mo",
                  body_4: urls.portalUrl,
                },
              },
            ],
          });
          if (wa.ok) {
            const reqId = (wa.body as Record<string, Record<string, string>>)?.data?.request_id ?? null;
            await sb
              .from("subscription_reminder_log")
              .update({ status: "sent", provider_ref: reqId })
              .eq("id", claim.id);
            whatsappSent++;
          } else {
            await sb.from("subscription_reminder_log").delete().eq("id", claim.id);
          }
        }
      }
    }

    results.push({ subscriptionId: sub.id, userId: sub.user_id, stage });
  }

  return json({
    success: true,
    dryRun,
    processed: results.length,
    emailsSent,
    whatsappSent,
    whatsappTemplateConfigured: !!waTemplateName,
    whatsappSkippedNoTemplate,
    results,
  });
});
