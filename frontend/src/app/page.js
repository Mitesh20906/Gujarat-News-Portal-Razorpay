"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import StatusBadge from "@/components/StatusBadge";
import {
  apiFetch,
  formatDate,
  formatInr,
  generateIdempotencyKey,
} from "@/lib/api";
import { loadRazorpayCheckout } from "@/lib/razorpayCheckout";

const SAMPLE_ARTICLES = [
  {
    id: "free-metro",
    category: "અમદાવાદ",
    dateLabel: "આજના મુખ્ય સમાચાર",
    locked: false,
    title: "અમદાવાદમાં મેટ્રો વિસ્તરણના નવા તબક્કાની કામગીરી ઝડપી બની",
    excerpt:
      "શહેરના પશ્ચિમ અને પૂર્વ વિસ્તારોને જોડતી મેટ્રો લાઇન પર દૈનિક મુસાફરોની સંખ્યામાં સતત વધારો જોવા મળી રહ્યો છે.",
    fullBody:
      "નવા સ્ટેશનો પર ટિકિટિંગ અને ફીડર બસ સેવાની સુવિધાઓ સુધારવાથી ઓફિસ જતા મુસાફરો અને વિદ્યાર્થીઓને મોટી રાહત મળી છે. આગામી મહિનાઓમાં સિગ્નલિંગ પરીક્ષણ પૂર્ણ થયા બાદ વધારાની ટ્રેનો દોડાવવામાં આવશે.",
  },
  {
    id: "sub-agri",
    category: "સૌરાષ્ટ્ર • અર્થતંત્ર",
    dateLabel: "વિશેષ અહેવાલ",
    locked: true,
    title: "સૌરાષ્ટ્રના કૃષિ નિકાસ ક્ષેત્રે આ વર્ષે નવો વિક્રમ સર્જાવાની શક્યતા",
    excerpt:
      "બંદરો પર લોજિસ્ટિક્સ સુવિધાઓ મજબૂત થતાં સ્થાનિક ખેડૂતો અને વેપારીઓને આંતરરાષ્ટ્રીય બજારમાં સીધો લાભ મળી રહ્યો છે.",
    fullBody:
      "સબ્સ્ક્રાઇબર વિશેષ: મગફળી, કપાસ અને જીરાની નિકાસ માટે કોલ્ડ સ્ટોરેજ અને ક્વિક ક્લિયરન્સ લેનની સુવિધા શરૂ થવાથી નિકાસ ખર્ચમાં ઘટાડો થયો છે. આ વર્ષે રાજકોટ, જામનગર અને પોરબંદર પટ્ટામાં ખેડૂતોને સારા ભાવ મળવાની ધારણા છે.",
  },
  {
    id: "sub-green",
    category: "ગુજરાત • ઊર્જા",
    dateLabel: "વિશેષ અહેવાલ",
    locked: true,
    title: "ગુજરાતના ગ્રીન એનર્જી પ્રોજેક્ટ્સમાં રોકાણનું વિસ્તરણ",
    excerpt:
      "સૌર અને પવન ઊર્જા ક્ષેત્રે નવી નીતિઓ હેઠળ રાજ્યમાં આગામી બે વર્ષમાં અનેક મહત્વપૂર્ણ એકમો કાર્યરત થશે.",
    fullBody:
      "સબ્સ્ક્રાઇબર વિશેષ: કચ્છ અને બનાસકાંઠામાં હાઇબ્રિડ રિન્યુએબલ પાર્ક માટે ગ્રીડ કનેક્ટિવિટીનું કામ ઝડપથી આગળ વધી રહ્યું છે. નવા પ્રોજેક્ટ્સથી સ્થાનિક સ્તરે ટેકનિકલ રોજગારીની તકોમાં પણ નોંધપાત્ર વધારો થશે.",
  },
];

export default function HomePage() {
  const { user } = useAuth();
  const [plans, setPlans] = useState([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [plansError, setPlansError] = useState("");
  const [activeSub, setActiveSub] = useState(null);

  const [busyPlanId, setBusyPlanId] = useState(null);
  const [banner, setBanner] = useState(null); // { tone: 'success'|'info'|'warning'|'error', title, message, retryPlanId? }

  // Persist idempotency key per plan for safe retries if user clicks again after failure/cancel.
  const planIdemKeysRef = useRef({});

  const loadPlans = useCallback(async () => {
    setPlansLoading(true);
    setPlansError("");
    try {
      const data = await apiFetch("/api/plans");
      setPlans(Array.isArray(data?.plans) ? data.plans : []);
    } catch (err) {
      setPlansError(err.message || "Failed to load subscription plans.");
    } finally {
      setPlansLoading(false);
    }
  }, []);

  const loadSubscription = useCallback(async () => {
    if (!user) {
      setActiveSub(null);
      return;
    }
    try {
      const data = await apiFetch("/api/payments/history");
      setActiveSub(data?.activeSubscription || null);
    } catch {
      setActiveSub(null);
    }
  }, [user]);

  useEffect(() => {
    let active = true;
    apiFetch("/api/plans")
      .then((data) => {
        if (!active) return;
        setPlans(Array.isArray(data?.plans) ? data.plans : []);
        setPlansError("");
      })
      .catch((err) => {
        if (!active) return;
        setPlansError(err.message || "Failed to load subscription plans.");
      })
      .finally(() => {
        if (active) setPlansLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!user) {
      Promise.resolve().then(() => {
        if (active) setActiveSub(null);
      });
      return () => {
        active = false;
      };
    }
    apiFetch("/api/payments/history")
      .then((data) => {
        if (active) setActiveSub(data?.activeSubscription || null);
      })
      .catch(() => {
        if (active) setActiveSub(null);
      });
    return () => {
      active = false;
    };
  }, [user]);

  async function startCheckout(plan) {
    if (!user) {
      setBanner({
        tone: "info",
        title: "કૃપા કરીને પહેલા લોગિન કરો (Login Required)",
        message: "સબ્સ્ક્રિપ્શન ખરીદવા માટે લોગિન અથવા રજીસ્ટર કરો.",
        showAuthLink: true,
      });
      return;
    }

    setBusyPlanId(plan.id);
    setBanner(null);

    try {
      if (!planIdemKeysRef.current[plan.id]) {
        planIdemKeysRef.current[plan.id] = generateIdempotencyKey("ord");
      }

      const orderRes = await apiFetch("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          planId: plan.id,
          idempotencyKey: planIdemKeysRef.current[plan.id],
        }),
      });

      const order = orderRes?.order;
      const checkoutKeyId = orderRes?.checkoutKeyId;

      if (orderRes?.alreadyPaid) {
        delete planIdemKeysRef.current[plan.id];
        await loadSubscription();
        setBanner({
          tone: "success",
          title: "ઓર્ડર પહેલેથી જ પૂર્ણ થયો છે",
          message: "તમારું સબ્સ્ક્રિપ્શન પહેલેથી સક્રિય છે.",
        });
        setBusyPlanId(null);
        return;
      }

      if (!order?.razorpayOrderId || !checkoutKeyId) {
        throw new Error(
          "Payment gateway test keys are not configured yet on the backend."
        );
      }

      const Razorpay = await loadRazorpayCheckout();
      let paymentHandled = false;

      const rzp = new Razorpay({
        key: checkoutKeyId,
        amount: order.amountPaise,
        currency: order.currency,
        name: "ગુજરાત સમાચાર પોર્ટલ",
        description: `${plan.nameEn} (${plan.durationDays} days, one-time)`,
        order_id: order.razorpayOrderId,
        prefill: {
          name: user.name,
          email: user.email,
        },
        theme: {
          color: "#0f172a",
        },
        handler: async (response) => {
          paymentHandled = true;
          try {
            const verifyRes = await apiFetch("/api/payments/verify", {
              method: "POST",
              body: JSON.stringify({
                orderId: order.id,
                razorpayOrderId: response.razorpay_order_id,
                razorpayPaymentId: response.razorpay_payment_id,
                razorpaySignature: response.razorpay_signature,
              }),
            });

            if (verifyRes?.subscriptionActivated) {
              delete planIdemKeysRef.current[plan.id];
              await loadSubscription();
              setBanner({
                tone: "success",
                title: "ચુકવણી સફળ! (Payment Verified & Active)",
                message: `${plan.nameGu} હવે સક્રિય છે. Payment ID: ${verifyRes.payment?.razorpayPaymentId || "—"}`,
              });
            } else {
              // Authorized / pending capture — do NOT claim active subscription.
              setBanner({
                tone: "warning",
                title: "ચુકવણી પ્રક્રિયામાં છે (Pending Capture)",
                message:
                  verifyRes?.message ||
                  "Payment is authorized and awaiting capture. Your subscription will activate once confirmed.",
              });
            }
          } catch (verifyErr) {
            setBanner({
              tone: "error",
              title: "ચુકવણી ચકાસણીમાં સમસ્યા (Verification Failed)",
              message:
                verifyErr.message ||
                "Could not confirm payment yet. Please check Payment History before retrying.",
            });
          } finally {
            setBusyPlanId(null);
          }
        },
        modal: {
          ondismiss: () => {
            if (!paymentHandled) {
              setBanner({
                tone: "info",
                title: "ચુકવણી રદ કરવામાં આવી (Payment Cancelled)",
                message:
                  "No money was deducted. You can resume or retry this unpaid order anytime.",
                retryPlan: plan,
              });
              setBusyPlanId(null);
            }
          },
        },
      });

      rzp.on("payment.failed", async (failureEvent) => {
        paymentHandled = true;
        const errInfo = failureEvent?.error || {};
        try {
          await apiFetch("/api/payments/failure", {
            method: "POST",
            body: JSON.stringify({
              orderId: order.id,
              razorpayPaymentId: errInfo.metadata?.payment_id || undefined,
              errorCode: errInfo.code ? String(errInfo.code).slice(0, 64) : undefined,
              errorDescription: errInfo.description
                ? String(errInfo.description).slice(0, 250)
                : undefined,
            }),
          });
        } catch {
          // Non-fatal: client failure reporting is best-effort/untrusted anyway.
        }

        setBanner({
          tone: "error",
          title: "ચુકવણી નિષ્ફળ ગઈ (Payment Failed)",
          message:
            errInfo.description ||
            "Your payment attempt failed. Your order remains open so you can retry safely.",
          retryPlan: plan,
        });
        setBusyPlanId(null);
      });

      rzp.open();
    } catch (err) {
      if (err.code === "ORDER_EXPIRED") {
        delete planIdemKeysRef.current[plan.id];
      }
      if (err.code === "ACTIVE_SUBSCRIPTION_EXISTS") {
        await loadSubscription();
      }
      setBanner({
        tone: err.code === "ORDER_STATUS_UNKNOWN" ? "warning" : "error",
        title:
          err.code === "PAYMENTS_NOT_CONFIGURED"
            ? "Razorpay Test Keys Not Configured"
            : err.code === "ORDER_STATUS_UNKNOWN"
              ? "Order Pending Reconciliation"
              : err.code === "ORDER_EXPIRED"
                ? "Previous Order Closed"
                : "Order Error",
        message: err.message || "Unable to start checkout right now.",
        retryPlan: err.code === "ACTIVE_SUBSCRIPTION_EXISTS" ? null : plan,
      });
      setBusyPlanId(null);
    }
  }

  const bannerToneClasses = {
    success: "border-emerald-200 bg-emerald-50 text-emerald-950",
    info: "border-sky-200 bg-sky-50 text-sky-950",
    warning: "border-amber-200 bg-amber-50 text-amber-950",
    error: "border-rose-200 bg-rose-50 text-rose-950",
  };

  const hasActivePass = Boolean(activeSub && activeSub.status === "ACTIVE");

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
      {/* Masthead hero */}
      <section className="rounded-2xl border border-stone-200 bg-[#fdfcf8] p-6 shadow-xs sm:p-8">
        <div className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
          <div className="max-w-2xl">
            <p className="text-xs font-semibold uppercase tracking-widest text-amber-800">
              ગુજરાતનું વિશ્વસનીય ડિજિટલ અખબાર
            </p>
            <h1 className="mt-2 text-2xl font-bold leading-tight text-slate-900 sm:text-4xl">
              ગુજરાત સમાચાર પોર્ટલ
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-stone-600 sm:text-base">
              સૌરાષ્ટ્ર, મધ્ય ગુજરાત અને દક્ષિણ ગુજરાતના પસંદગીના વિશેષ અહેવાલો — એક-વખતના
              ડિજિટલ પાસ સાથે કોઈ પણ ઓટો-રિન્યુઅલ વગર વાંચો.
            </p>
          </div>

          {hasActivePass ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-4 text-sm md:min-w-[260px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-emerald-950">તમારો પાસ સક્રિય છે</span>
                <StatusBadge status={activeSub.status} />
              </div>
              <p className="mt-1 font-medium text-emerald-900">
                {activeSub.plan?.nameGu || activeSub.plan?.nameEn}
              </p>
              <p className="mt-1 text-xs text-emerald-800">
                Valid until: {formatDate(activeSub.expiresAt)}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row md:flex-col">
              <a
                href="#plans"
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 transition-colors"
              >
                સબ્સ્ક્રિપ્શન પ્લાન જુઓ
              </a>
              <Link
                href="/history"
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-stone-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-stone-50"
              >
                પેમેન્ટ ઇતિહાસ
              </Link>
            </div>
          )}
        </div>
      </section>

      {/* News preview section */}
      <section className="mt-10" aria-labelledby="news-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-stone-200 pb-3">
          <h2 id="news-heading" className="text-xl font-bold text-slate-900">
            મુખ્ય સમાચાર
          </h2>
          <span className="text-xs font-medium text-stone-500">
            Sample regional news previews (static demo content)
          </span>
        </div>

        <div className="mt-5 grid gap-5 md:grid-cols-3">
          {SAMPLE_ARTICLES.map((article) => {
            const unlocked = !article.locked || hasActivePass;
            return (
              <article
                key={article.id}
                className="flex flex-col rounded-2xl border border-stone-200 bg-white p-5 shadow-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-800">
                    {article.category}
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      unlocked
                        ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                        : "border-amber-200 bg-amber-50 text-amber-900"
                    }`}
                  >
                    {article.locked
                      ? hasActivePass
                        ? "અનલૉક કરેલ"
                        : "પ્રીમિયમ"
                      : "મફત"}
                  </span>
                </div>

                <h3 className="mt-3 text-base font-bold leading-snug text-slate-900">
                  {article.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-stone-600">
                  {article.excerpt}
                </p>

                {unlocked ? (
                  <p className="mt-3 border-t border-stone-100 pt-3 text-sm leading-relaxed text-slate-700">
                    {article.fullBody}
                  </p>
                ) : (
                  <div className="mt-auto pt-4">
                    <a
                      href="#plans"
                      className="block rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-center text-xs font-semibold text-amber-950 hover:bg-amber-100 transition-colors"
                    >
                      સંપૂર્ણ અહેવાલ વાંચવા માટે પાસ ખરીદો →
                    </a>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      {/* Subscription plans section */}
      <section id="plans" className="mt-12 scroll-mt-24" aria-labelledby="plans-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-stone-200 pb-3">
          <div>
            <h2 id="plans-heading" className="text-xl font-bold text-slate-900">
              ડિજિટલ સબ્સ્ક્રિપ્શન પ્લાન (One-Time Payment)
            </h2>
            <p className="mt-1 text-sm text-stone-600">
              Server-verified pricing via Razorpay Standard Checkout • No recurring billing
            </p>
          </div>
          <span className="rounded-full border border-stone-300 bg-white px-3 py-1 text-xs font-medium text-stone-600">
            INR • Test Mode
          </span>
        </div>

        {/* Checkout status/error feedback displayed directly above plan cards */}
        {banner && (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`mt-5 rounded-xl border p-4 ${bannerToneClasses[banner.tone] || bannerToneClasses.info}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold">{banner.title}</p>
                <p className="mt-1 text-sm opacity-90">{banner.message}</p>
              </div>
              <div className="flex items-center gap-2">
                {banner.showAuthLink && (
                  <Link
                    href="/auth"
                    className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white"
                  >
                    Login / Register
                  </Link>
                )}
                {banner.retryPlan && (
                  <button
                    type="button"
                    onClick={() => startCheckout(banner.retryPlan)}
                    disabled={busyPlanId !== null}
                    className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                  >
                    ફરી પ્રયાસ કરો (Retry)
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setBanner(null)}
                  aria-label="Dismiss notification"
                  className="rounded-lg px-2 py-1 text-xs font-semibold opacity-70 hover:opacity-100 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>
          </div>
        )}

        {plansLoading ? (
          <div className="mt-5 grid gap-5 sm:grid-cols-2" aria-label="Loading plans">
            <div className="h-48 animate-pulse rounded-2xl border border-stone-200 bg-stone-100" />
            <div className="h-48 animate-pulse rounded-2xl border border-stone-200 bg-stone-100" />
          </div>
        ) : plansError ? (
          <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-900">
            <p className="font-semibold">Failed to load subscription plans</p>
            <p className="mt-1">{plansError}</p>
            <button
              type="button"
              onClick={loadPlans}
              className="mt-3 rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : plans.length === 0 ? (
          <div className="mt-5 rounded-xl border border-stone-200 bg-white p-6 text-center text-sm text-stone-600">
            No active subscription plans are currently available.
          </div>
        ) : (
          <div className="mt-5 grid gap-5 sm:grid-cols-2">
            {plans.map((plan) => {
              const isCurrentPlan =
                hasActivePass && activeSub?.plan?.code === plan.code;
              const isAnnual = plan.code === "ANNUAL_PASS";
              const isBusy = busyPlanId === plan.id;

              return (
                <article
                  key={plan.id}
                  className={`flex flex-col rounded-2xl border bg-white p-6 shadow-xs ${
                    isAnnual ? "border-amber-400 ring-1 ring-amber-200" : "border-stone-200"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      {isAnnual && (
                        <span className="mb-2 inline-block rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                          Best Value • 365 Days
                        </span>
                      )}
                      <h3 className="text-lg font-bold text-slate-900">
                        {plan.nameGu}
                      </h3>
                      <p className="text-xs font-medium text-stone-500">{plan.nameEn}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-3xl font-bold tabular-nums text-slate-900">
                        {formatInr(plan.amountPaise)}
                      </p>
                      <p className="text-[11px] text-stone-500">one-time</p>
                    </div>
                  </div>

                  <p className="mt-3 text-sm leading-relaxed text-stone-600">
                    {plan.descriptionGu}
                  </p>
                  <p className="mt-1 text-xs text-stone-500">
                    Duration: {plan.durationDays} days • Currency: {plan.currency}
                  </p>

                  <div className="mt-auto pt-5">
                    {isCurrentPlan ? (
                      <div className="flex min-h-[44px] items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 text-sm font-semibold text-emerald-800">
                        હાલમાં સક્રિય (Active Plan)
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => startCheckout(plan)}
                        disabled={busyPlanId !== null}
                        className="min-h-[44px] w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 transition-colors disabled:opacity-60 cursor-pointer"
                      >
                        {isBusy
                          ? "Razorpay ખુલી રહ્યું છે..."
                          : user
                            ? `Pay ${formatInr(plan.amountPaise)} (One-Time)`
                            : `Login to Pay ${formatInr(plan.amountPaise)}`}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}
