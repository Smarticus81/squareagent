import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { PricingTable, SignedIn, SignedOut, useClerk, useAuth as useClerkAuth } from "@clerk/clerk-react";
import { ArrowRight, Check, Loader2, Lock, Sparkles, AlertTriangle } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { withClerkBillingHeader } from "@/lib/clerk-session";

interface PlanBullet {
  text: string;
  emphasis?: boolean;
}

interface PlanResponse {
  id: string;
  name: string;
  tagline: string;
  monthlyPriceUsd: number;
  yearlyPriceUsdPerMonth: number;
  highlighted: boolean;
  ribbon: string | null;
  cta: string;
  trialDays: number | null;
  maxVenues: number;
  maxAssistants: number;
  includedVoiceMinutes: number;
  overagePerMinuteUsd: number;
  skillTiers: string[];
  allowedPipelines: string[];
  bullets: PlanBullet[];
  billingProvider: "clerk";
  clerkPlanId: string | null;
  clerkCheckoutMonthlyUrl: string | null;
  clerkCheckoutYearlyUrl: string | null;
  clerkReady: boolean;
}

type Cadence = "monthly" | "yearly";

/**
 * Renders the Clerk organization PricingTable only once an organization is
 * active on the Clerk session. `<PricingTable for="organization" />` silently
 * renders nothing without an active org, so we activate the linked org first
 * and surface a visible error instead of a blank space when that fails.
 */
function OrgPricingTable() {
  const clerk = useClerk();
  const { isLoaded, orgId } = useClerkAuth();
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoaded || orgId || activating || activationError) return;
    let cancelled = false;

    (async () => {
      setActivating(true);
      try {
        const token = localStorage.getItem("voycelab_token");
        if (!token) throw new Error("You are signed in to billing but not to VoyceLab. Please log in again.");
        const res = await fetch("/api/auth/clerk-link", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if (!data?.clerkOrgId) throw new Error("No billing organization is linked to this workspace yet.");
        await clerk.setActive({ organization: data.clerkOrgId });
      } catch (e) {
        if (!cancelled) setActivationError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setActivating(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isLoaded, orgId, activating, activationError, clerk]);

  if (!isLoaded || (!orgId && !activationError)) {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-black/10 bg-white/55 p-6 text-[13px]" style={{ color: "var(--color-vl-ink-muted)" }}>
        <Loader2 className="h-4 w-4 animate-spin" style={{ color: "var(--color-vl-coral)" }} />
        Activating your billing workspace…
      </div>
    );
  }

  if (!orgId) {
    return (
      <div className="rounded-2xl border border-red-200 bg-red-50/55 p-6 text-[13px] text-red-800 space-y-2">
        <div className="flex items-center gap-2 font-black text-red-950">
          <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" />
          <span>Could not activate billing workspace</span>
        </div>
        <p className="leading-relaxed">{activationError}</p>
        <button
          type="button"
          className="vl-btn-ghost text-[12px] mt-1"
          onClick={() => setActivationError(null)}
        >
          Try again
        </button>
      </div>
    );
  }

  return (
    <>
      <PricingTable for="organization" />
      <p className="mt-3 text-[11px]" style={{ color: "var(--color-vl-ink-faint)" }}>
        If no plans appear above, the administrator needs to create organization plans under Billing in the Clerk Dashboard.
      </p>
    </>
  );
}

export default function Pricing() {
  const [, navigate] = useLocation();
  const { data: auth } = useAuth();
  const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;
  const clerkBillingEnabled = Boolean(clerkPublishableKey);
  const [plans, setPlans] = useState<PlanResponse[]>([]);
  const [cadence, setCadence] = useState<Cadence>("monthly");
  const [loading, setLoading] = useState(true);
  const [checkoutLoading, setCheckoutLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedCheckout, setSelectedCheckout] = useState<{ planId: string; cadence: Cadence } | null>(null);
  const [checkoutTimeout, setCheckoutTimeout] = useState(false);
  const [clerkError, setClerkError] = useState<string | null>(null);

  useEffect(() => {
    let timer: any = null;

    if (auth?.user && clerkBillingEnabled) {
      timer = setTimeout(() => {
        setCheckoutTimeout(true);
      }, 8000);

      const token = localStorage.getItem("voycelab_token");
      if (token) {
        fetch("/api/auth/clerk-link", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` }
        })
          .then(async (r) => {
            if (!r.ok) {
              const body = await r.json().catch(() => null);
              setClerkError(body?.error || `HTTP Status ${r.status}`);
            }
          })
          .catch((err) => {
            setClerkError(err.message || String(err));
          });
      }
    }

    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [auth?.user, clerkBillingEnabled]);

  useEffect(() => {
    fetch("/api/subscriptions/plans")
      .then((r) => r.json())
      .then((d) => setPlans(d.plans ?? []))
      .catch(() => setError("Could not load pricing. Try again in a moment."))
      .finally(() => setLoading(false));
  }, []);

  async function handleSelect(plan: PlanResponse, cadenceOverride: Cadence = cadence) {
    if (plan.id === "trial") {
      if (auth?.user) navigate("/assistants/new");
      else navigate("/signup");
      return;
    }
    // Enterprise plan removed — no longer needed
    if (!auth?.user) {
      sessionStorage.setItem("voycelab.pending_plan", plan.id);
      sessionStorage.setItem("voycelab.pending_cadence", cadenceOverride);
      navigate("/signup");
      return;
    }
    if (clerkBillingEnabled) {
      setSelectedCheckout({ planId: plan.id, cadence: cadenceOverride });
      const checkout = document.getElementById("clerk-checkout");
      checkout?.scrollIntoView({ behavior: "smooth", block: "start" });
      requestAnimationFrame(() => document.getElementById("clerk-checkout")?.scrollIntoView({ behavior: "smooth", block: "start" }));
      return;
    }

    const checkoutUrl = cadenceOverride === "yearly" ? plan.clerkCheckoutYearlyUrl : plan.clerkCheckoutMonthlyUrl;
    if (!checkoutUrl) {
      setError(
        `Clerk Billing is not configured yet for "${plan.name}". Set VITE_CLERK_PUBLISHABLE_KEY for the embedded checkout, or configure ${
          cadenceOverride === "yearly" ? "CLERK_CHECKOUT_*_YEARLY_URL" : "CLERK_CHECKOUT_*_MONTHLY_URL"
        } on the server.`,
      );
      return;
    }
    setError(null);
    setCheckoutLoading(plan.id);
    try {
      const token = localStorage.getItem("voycelab_token") ?? "";
      const headers = await withClerkBillingHeader({
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      });
      const res = await fetch("/api/subscriptions/checkout", {
        method: "POST",
        headers,
        body: JSON.stringify({ planId: plan.id, cadence: cadenceOverride }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `Checkout failed (${res.status})`);
      }
      const data = await res.json();
      if (data.url) window.location.href = data.url;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start checkout.");
    } finally {
      setCheckoutLoading(null);
    }
  }

  useEffect(() => {
    if (loading || !auth?.user || plans.length === 0) return;
    const pendingPlan = sessionStorage.getItem("voycelab.pending_plan");
    if (!pendingPlan) return;
    const pendingCadence = sessionStorage.getItem("voycelab.pending_cadence") === "yearly" ? "yearly" : "monthly";
    const plan = plans.find((p) => p.id === pendingPlan);
    sessionStorage.removeItem("voycelab.pending_plan");
    sessionStorage.removeItem("voycelab.pending_cadence");
    setCadence(pendingCadence);
    if (plan) {
      setSelectedCheckout({ planId: plan.id, cadence: pendingCadence });
      void handleSelect(plan, pendingCadence);
    }
  }, [loading, auth?.user, plans]);

  const selectedCheckoutPlan = selectedCheckout
    ? plans.find((plan) => plan.id === selectedCheckout.planId)
    : null;

  return (
    <div className="vl-page-shell plan-studio flex-1 pb-24 pt-14">
      <div className="w-full max-w-295 mx-auto px-5 sm:px-6 lg:px-10">
        <div className="library-heading text-center">
          <p className="vl-eyebrow">Pricing</p>
          <h1 className="vl-display">Find your <em>plan.</em></h1>
          <p className="text-[15px] text-vl-ink-muted">Start with 100 minutes over 14 days. No card required.</p>
          <CadenceToggle value={cadence} onChange={setCadence} />
        </div>

        {error && (
          <div className="mt-6 vl-panel p-4 text-[13px]" style={{ color: "var(--color-vl-danger)" }}>
            {error}
          </div>
        )}


        {/* Plan grid */}
        {loading ? (
          <div className="mt-12 vl-panel p-12 flex items-center justify-center gap-3">
            <Loader2 className="w-5 h-5 animate-spin" style={{ color: "var(--color-vl-coral)" }} />
            <span className="text-[14px]" style={{ color: "var(--color-vl-ink-muted)" }}>Loading plans…</span>
          </div>
        ) : (
          <div className="price-choices">
            {plans.map((p) => (
              <PlanCard
                key={p.id}
                plan={p}
                cadence={cadence}
                onSelect={() => handleSelect(p)}
                loading={checkoutLoading === p.id}
              />
            ))}
          </div>
        )}

        {!loading && plans.length > 0 && <Estimate plans={plans} cadence={cadence}/>}

        {clerkBillingEnabled && selectedCheckout && (
          <section id="clerk-checkout" className="mt-10 vl-panel p-5 md:p-7">
            <div className="mb-5 flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
              <div>
                <p className="vl-eyebrow">Secure checkout</p>
                <h2 className="vl-display mt-2 text-[28px] md:text-[34px]" style={{ color: "var(--color-vl-ink)" }}>
                  Subscribe with Clerk Billing.
                </h2>
                <p className="mt-2 max-w-2xl text-[13px] leading-relaxed" style={{ color: "var(--color-vl-ink-muted)" }}>
                  Clerk manages checkout, payment methods, invoices, and plan changes. Your VoyceLab account is linked automatically, so the plan you choose here activates instantly across your workspace.
                </p>
              </div>
              {!auth?.user && (
                <Link href="/signup" className="vl-btn-primary text-[13px] inline-flex items-center gap-2">
                  Start free trial <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              )}
            </div>
            {selectedCheckoutPlan && (
              <div
                className="mb-5 rounded-2xl border bg-white/70 p-4 text-[13px]"
                style={{ borderColor: "rgba(207,225,255,0.24)", color: "var(--color-vl-ink-muted)" }}
              >
                <span className="font-semibold" style={{ color: "var(--color-vl-ink)" }}>
                  Selected: {selectedCheckoutPlan.name} · {selectedCheckout?.cadence === "yearly" ? "Yearly" : "Monthly"}
                </span>
                <span className="ml-1">
                  Choose the matching plan below to link billing to this organization.
                </span>
              </div>
            )}
            <SignedIn>
              <OrgPricingTable />
              <div className="mt-4 flex items-center gap-2 text-[12px]" style={{ color: "var(--color-vl-ink-faint)" }}>
                <Lock className="h-3.5 w-3.5" />
                Payments are processed securely by Stripe. Cancel or change your plan anytime.
              </div>
            </SignedIn>
            <SignedOut>
              {auth?.user ? (
                clerkError ? (
                  <div className="rounded-2xl border border-red-200 bg-red-50/55 p-6 text-[13px] text-red-800 space-y-2">
                    <div className="flex items-center gap-2 font-black text-red-950">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" />
                      <span>Billing Sync Failed</span>
                    </div>
                    <p className="leading-relaxed">
                      The system could not link your VoyceLab workspace with Clerk Billing: <strong>{clerkError}</strong>
                    </p>
                    <p className="text-red-700/80 leading-relaxed text-[12px]">
                      If you are the administrator, verify the Railway Clerk keys point to the same Clerk instance, Organizations and Billing are enabled in Clerk, and this workspace was not previously linked to a different Clerk environment.
                    </p>
                  </div>
                ) : checkoutTimeout ? (
                  <div className="rounded-2xl border border-amber-200 bg-amber-50/55 p-6 text-[13px] text-amber-800 space-y-2">
                    <div className="flex items-center gap-2 font-black text-amber-950">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                      <span>Establishing Connection taking longer than expected</span>
                    </div>
                    <p className="leading-relaxed">
                      We are still trying to link your workspace session to Clerk Billing. This can happen if Clerk's servers are experiencing high latency.
                    </p>
                    <p className="text-amber-700/80 leading-relaxed text-[12px]">
                      Please refresh the page. If this issue persists, verify that your Clerk environment keys are correctly configured and active on Railway.
                    </p>
                  </div>
                ) : (
                  <div className="flex items-center gap-3 rounded-2xl border border-black/10 bg-white/55 p-6 text-[13px]" style={{ color: "var(--color-vl-ink-muted)" }}>
                    <Loader2 className="h-4 w-4 animate-spin" style={{ color: "var(--color-vl-coral)" }} />
                    Preparing your secure checkout…
                  </div>
                )
              ) : (
                <div className="rounded-2xl border border-black/10 bg-white/55 p-6 text-[13px]" style={{ color: "var(--color-vl-ink-muted)" }}>
                  <p>Log in or start a free trial to subscribe — your plan links to your workspace automatically.</p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <Link href="/signup" className="vl-btn-primary text-[13px] inline-flex items-center gap-2">
                      Start free trial <ArrowRight className="w-3.5 h-3.5" />
                    </Link>
                    <Link href="/login" className="vl-btn-ghost text-[13px]">Log in</Link>
                  </div>
                </div>
              )}
            </SignedOut>
          </section>
        )}

        <section className="mt-16 border-y py-8" style={{ borderColor: "var(--vl-line)" }}>
          <div className="grid gap-6 md:grid-cols-2"><div><p className="vl-eyebrow">A clear view of your usage</p><h2 className="mt-3 text-[24px] font-normal tracking-tight">Conversation time, included.</h2></div><div className="space-y-3 text-[13px] leading-6 text-vl-ink-muted"><p>Minutes count while your assistant is listening, replying or working during an active session. Dashboard time and a disconnected assistant use no voice minutes.</p><p>Extra minutes use your plan’s rate, up to a monthly cap of 1.5 times your included minutes. Track usage from Account and upgrade before reaching the cap.</p></div></div>
        </section>

        {/* FAQ */}
        <section className="mt-20">
          <p className="vl-eyebrow">FAQ</p>
          <h2 className="vl-display text-[28px] md:text-[36px] mt-3" style={{ color: "var(--color-vl-ink)" }}>
            Common questions.
          </h2>
          <div className="mt-6 grid md:grid-cols-2 gap-4">
            <Faq
              q="Can I change my assistant's voice?"
              a="Yes. Choose a different voice or speaking pace from your assistant settings. Your new preferences take effect the next time you start a conversation."
            />
            <Faq
              q="What happens if my POS goes down?"
              a="Reconnect Square from Connections. Your assistant shows the connection issue so your team can return to the POS while service is restored."
            />
            <Faq
              q="Is the trial really 14 days, no card?"
              a="Yes. 100 voice minutes and core POS commands. Card is collected only if you upgrade."
            />
            <Faq
              q="What if I'm a chain or hospitality group?"
              a="Business covers unlimited venues and assistants. If you need SSO, custom audit, or a dedicated regional relay, contact sales@voycelab.com."
            />
          </div>
        </section>
      </div>
    </div>
  );
}

function Estimate({plans, cadence}: {plans: PlanResponse[]; cadence: Cadence}) {
  const [minutes, setMinutes] = useState(1500);
  const paid = plans.filter(p => p.id !== "trial" && p.includedVoiceMinutes > 0);
  if (!paid.length) return null;
  const max = Math.max(...paid.map(p => p.includedVoiceMinutes)) * 1.5;
  return <details className="cost-estimate">
    <summary>Estimate my monthly cost <span aria-hidden="true">+</span></summary>
    <div>
      <label htmlFor="minutes">Active voice minutes per month</label>
      <output htmlFor="minutes">{minutes.toLocaleString("en-US")}</output>
      <input type="range" id="minutes" min={0} max={max} step={50} value={minutes} onChange={e => setMinutes(e.target.valueAsNumber)}/>
      {paid.map(plan => {
        const base = cadence === "monthly" ? plan.monthlyPriceUsd : plan.yearlyPriceUsdPerMonth;
        const over = Math.max(0,minutes-plan.includedVoiceMinutes);
        return <div className="cost-row" key={plan.id}>
          <span>{plan.name}</span>
          <span>{minutes > plan.includedVoiceMinutes * 1.5 ? "Above monthly cap" : <>${(base + over * plan.overagePerMinuteUsd).toFixed(2)} / mo</>}</span>
        </div>;
      })}
      <p className="mt-4 text-[13px] text-vl-ink-muted">Includes extra minutes at your plan’s rate. {cadence === "yearly" ? "The yearly subscription is shown as a monthly average. " : ""}Taxes excluded.</p>
    </div>
  </details>;
}

function CadenceToggle({ value, onChange }: { value: Cadence; onChange: (v: Cadence) => void }) {
  return <div className="plan-switch" role="group" aria-label="Billing schedule" data-cadence={value}>
    {(["monthly","yearly"] as const).map(opt => <button key={opt} aria-pressed={value===opt} onClick={() => onChange(opt)}>
      {opt === "monthly" ? "Monthly" : "Yearly"}
    </button>)}
  </div>;
}

function PlanCard({
  plan,
  cadence,
  onSelect,
  loading,
}: {
  plan: PlanResponse;
  cadence: Cadence;
  onSelect: () => void;
  loading: boolean;
}) {
  const monthly = plan.monthlyPriceUsd;
  const yearly = plan.yearlyPriceUsdPerMonth;
  const price = cadence === "yearly" ? yearly : monthly;
  const isContact = false;
  const isFree = plan.id === "trial";

  return (
    <article
      className="vl-panel flex flex-col overflow-hidden p-7"
      style={{
        borderColor: plan.highlighted ? "#958DE4" : undefined,
      }}
    >

      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[19px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
          {plan.name}
        </h3>
        {plan.ribbon && (
          <span
            className="vl-chip"
            style={{ color: "var(--color-vl-ink-soft)", borderColor: "rgba(207,225,255,0.45)", fontSize: 10 }}
          >
            {plan.ribbon}
          </span>
        )}
      </div>
      <p className="mt-1.5 min-h-9 text-[13px] leading-snug" style={{ color: "var(--color-vl-ink-muted)" }}>
        {plan.tagline}
      </p>

      <div className="mt-5 mb-1 flex items-baseline gap-2">
        {isContact ? (
          <span className="text-[28px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
            Custom
          </span>
        ) : isFree ? (
          <span className="text-[28px] font-semibold" style={{ color: "var(--color-vl-ink)" }}>
            Free
          </span>
        ) : (
          <>
            <span key={cadence} className="vl-rise text-[44px] font-normal tracking-[-.05em] tabular-nums" style={{ color: "var(--color-vl-ink)" }}>
              ${price}
            </span>
            <span className="text-[13px]" style={{ color: "var(--color-vl-ink-muted)" }}>
              / mo {cadence === "yearly" ? "(billed yearly)" : ""}
            </span>
          </>
        )}
      </div>
      {!isContact && !isFree && cadence === "yearly" && monthly > yearly && (
        <p className="text-[11.5px]" style={{ color: "var(--color-vl-success)" }}>
          Save ${(monthly - yearly) * 12}/yr vs. monthly
        </p>
      )}
      {isFree && plan.trialDays && (
        <p className="text-[11.5px] mt-0.5" style={{ color: "var(--color-vl-ink-faint)" }}>
          {plan.trialDays}-day trial · No card required
        </p>
      )}

      <div className="my-5 h-px" style={{ background: "var(--vl-surface)" }} />

      <ul className="space-y-2.5 flex-1">
        {plan.bullets.map((b, i) => (
          <li
            key={i}
            className="flex items-start gap-2 text-[13px]"
            style={{
              color: b.emphasis ? "var(--color-vl-ink)" : "var(--color-vl-ink-soft)",
            }}
          >
            <Check
              className="w-3.5 h-3.5 mt-0.5 shrink-0"
              style={{ color: b.emphasis ? "var(--color-vl-coral-deep)" : "var(--color-vl-success)" }}
            />
            <span style={{ fontWeight: b.emphasis ? 600 : 400 }}>{b.text}</span>
          </li>
        ))}
        {!isContact && !isFree && plan.includedVoiceMinutes > 0 && (
          <li className="flex items-start gap-2 text-[12px]" style={{ color: "var(--color-vl-ink-muted)" }}>
            <span className="w-3.5" aria-hidden />
            <span>
              Overage at ${plan.overagePerMinuteUsd.toFixed(2)} / extra minute. Native voice styles included with your plan.
            </span>
          </li>
        )}
      </ul>

      <button
        onClick={onSelect}
        disabled={loading}
        className={
          plan.highlighted
            ? "vl-btn-primary inline-flex items-center justify-center gap-2 text-[13px] mt-6"
            : "vl-btn-ghost inline-flex items-center justify-center gap-2 text-[13px] mt-6"
        }
      >
        {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
        {plan.cta}
        <ArrowRight className="w-3.5 h-3.5" />
      </button>
    </article>
  );
}


function Faq({ q, a }: { q: string; a: string }) {
  return <details className="border-b py-5" style={{ borderColor: "var(--vl-line)" }}>
    <summary className="flex min-h-6 items-center justify-between gap-4 text-[14px] font-medium">{q}<span aria-hidden="true" className="text-vl-ink-muted">+</span></summary>
    <p className="mt-3 max-w-2xl text-[13px] leading-6 text-vl-ink-muted">{a}</p>
  </details>;
}
