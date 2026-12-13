import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Crown, Gift, Loader2, Shield, Star } from "lucide-react";
import { toast } from "sonner";
import AppLayout from "@/components/AppLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/contexts/AuthContext";
import { useSubscription } from "@/hooks/useSubscription";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";

const ACCOUNT_TIERS = [
  {
    key: "free",
    name: "Free",
    icon: Shield,
    features: [
      "SOS Emergency Alert",
      "1 Guardian",
      "Emergency Profile",
      "Basic Vitals",
      "Digital Life Certificate",
    ],
  },
  {
    key: "basic",
    name: "Basic",
    icon: Shield,
    features: [
      "Everything in Free",
      "Up to 3 Guardians",
      "Daily Check-iNs & Medication Manager",
      "Activity Tracking & Medical Vault",
      "Appointments & Messaging",
    ],
  },
  {
    key: "premium",
    name: "Premium",
    icon: Star,
    features: [
      "Everything in Basic",
      "Up to 5 Guardians",
      "AI Health Tools & Symptom Checker",
      "Safe Zones & Geofence Alerts",
      "Advanced Vitals, Wellness & PDF Reports",
    ],
  },
  {
    key: "premium-plus",
    name: "Premium Plus",
    icon: Crown,
    features: [
      "Everything in Premium",
      "Up to 10 Guardians",
      "Financial Healthcare & Expense Reports",
      "Priority Family Care Features",
    ],
  },
] as const;

/**
 * Pure read-only account tier status view used in mobile store builds.
 * Contains zero pricing tables, promo codes, or external payment flows.
 */
const AccountPlan = () => {
  const { user, profile } = useAuth();
  const { subscription, isActive, isTrial, trialDaysLeft, plan } = useSubscription();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [trialLoading, setTrialLoading] = useState(false);

  const trialUsed = !!(profile as { trial_started_at?: string | null } | null)?.trial_started_at;
  const isGuardian = profile?.role === "guardian";
  const showTrialBanner = !isActive && !trialUsed && !isGuardian;
  const activeTierKey = isActive ? (plan ?? "basic") : "free";

  const handleStartTrial = async () => {
    if (!user) {
      navigate("/register");
      return;
    }
    if (isActive) {
      toast.info("Your account already has an active plan.");
      return;
    }
    if (trialUsed) {
      toast.info("Free trial has already been used on this account.");
      return;
    }
    setTrialLoading(true);
    try {
      const { data, error } = await supabase.functions.invoke("start-trial", { body: {} });
      if (error || (data && (data as { error?: string }).error)) {
        toast.error(((data as { error?: string })?.error) || error?.message || "Could not start trial");
        return;
      }
      toast.success("Your 7-day Premium trial is active!");
      queryClient.invalidateQueries({ queryKey: ["subscription"] });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : "Could not start trial";
      toast.error(message);
    } finally {
      setTrialLoading(false);
    }
  };

  const activeTier = ACCOUNT_TIERS.find((t) => t.key === activeTierKey) ?? ACCOUNT_TIERS[0];

  return (
    <AppLayout>
      <div className="p-4 space-y-6 pb-20 max-w-2xl mx-auto">
        {showTrialBanner && (
          <div className="bg-gradient-to-r from-primary to-primary/80 rounded-2xl p-6 text-primary-foreground shadow-lg relative overflow-hidden">
            <div className="absolute top-0 right-0 -mr-8 -mt-8 opacity-10">
              <Gift className="w-48 h-48" />
            </div>
            <div className="relative z-10 flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="space-y-1 text-center sm:text-left">
                <h2 className="text-xl font-bold tracking-tight">Try Premium Free for 7 Days</h2>
                <p className="text-sm text-primary-foreground/90">
                  Explore all family safety and health tracking features at no cost.
                </p>
              </div>
              <Button
                variant="secondary"
                className="font-bold py-5 px-6 shadow-md"
                onClick={handleStartTrial}
                disabled={trialLoading}
              >
                {trialLoading ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Starting…</>
                ) : (
                  "Start 7-Day Free Trial"
                )}
              </Button>
            </div>
          </div>
        )}

        <div className="text-center space-y-1.5">
          <h1 className="text-xl font-bold">Your Account Plan</h1>
          <p className="text-sm text-muted-foreground">
            View the active tier and features enabled on your Check-iN account.
          </p>
        </div>

        <Card className={cn("border-2", isTrial ? "border-primary bg-primary/5" : isActive ? "border-success bg-success/5" : "border-border")}>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-lg">
                <activeTier.icon className="w-5 h-5 text-primary" />
                {isTrial ? "Premium (Free Trial)" : `${activeTier.name} Plan`}
              </CardTitle>
              <Badge variant="secondary" className={isTrial ? "bg-primary/15 text-primary border-0" : isActive ? "bg-success/20 text-success border-0" : ""}>
                {isTrial ? "Trial" : isActive ? "Active" : "Standard"}
              </Badge>
            </div>
            {isActive && subscription?.expires_at && (
              <p className="text-xs text-muted-foreground">
                {isTrial
                  ? `Trial ends in ${trialDaysLeft} day${trialDaysLeft === 1 ? "" : "s"} · ${new Date(subscription.expires_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`
                  : `Valid until ${new Date(subscription.expires_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`}
              </p>
            )}
          </CardHeader>
          <CardContent className="space-y-2.5 pt-2">
            {activeTier.features.map((feature) => (
              <div key={feature} className="flex items-start gap-2 text-sm">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" />
                <span>{feature}</span>
              </div>
            ))}
          </CardContent>
        </Card>

        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide px-1">
            Available Account Tiers
          </h2>
          <div className="grid grid-cols-1 gap-3">
            {ACCOUNT_TIERS.map((tier) => {
              const isCurrent = tier.key === activeTierKey;
              return (
                <Card key={tier.key} className={cn(isCurrent ? "border-primary/60" : "")}>
                  <CardHeader className="py-3 px-4">
                    <div className="flex items-center justify-between">
                      <CardTitle className="text-base flex items-center gap-2">
                        <tier.icon className="w-4 h-4 text-primary" />
                        {tier.name}
                      </CardTitle>
                      {isCurrent && (
                        <Badge variant="outline" className="text-xs">Current</Badge>
                      )}
                    </div>
                  </CardHeader>
                  <CardContent className="pt-0 pb-3 px-4 space-y-1.5">
                    {tier.features.map((f) => (
                      <div key={f} className="flex items-start gap-2 text-xs text-muted-foreground">
                        <Check className="w-3.5 h-3.5 text-success shrink-0 mt-0.5" />
                        <span>{f}</span>
                      </div>
                    ))}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </div>

        <p className="text-xs text-center text-muted-foreground px-4">
          Your account tier and enabled features sync automatically across your devices.
        </p>
      </div>
    </AppLayout>
  );
};

export default AccountPlan;
