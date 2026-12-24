"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import StatusBadge from "@/components/StatusBadge";
import {
  apiFetch,
  formatDate,
  formatInr,
  generateIdempotencyKey,
} from "@/lib/api";
import { loadRazorpayCheckout } from "@/lib/razorpayCheckout";

export default function HistoryPage() {
  const { user, loading: authLoading } = useAuth();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryingOrderId, setRetryingOrderId] = useState(null);
  const [banner, setBanner] = useState(null);

  const loadHistory = useCallback(async () => {
    if (!user) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await apiFetch("/api/payments/history");
      setData(res);
    } catch (err) {
      setError(err.message || "Unable to load payment history.");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (authLoading) return;
    let active = true;
    if (!user) {
      Promise.resolve().then(() => {
        if (active) setLoading(false);
      });
      return () => {
        active = false;
      };
    }
    apiFetch("/api/payments/history")
      .then((res) => {
        if (!active) return;
        setData(res);
        setError("");
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message || "Unable to load payment history.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [authLoading, user]);

  async function retryOrder(order) {
    setRetryingOrderId(order.id);
    setBanner(null);

    try {
      // Backend automatically reuses the existing open unpaid razorpayOrderId.
      const orderRes = await apiFetch("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          planId: order.plan.id,
          idempotencyKey: generateIdempotencyKey("retry"),
        }),
      });
      const reusable = orderRes?.order;
      const checkoutKeyId = orderRes?.checkoutKeyId;
      if (!reusable?.razorpayOrderId || !checkoutKeyId) {
        throw new Error("Payment gateway test keys are not configured yet.");
      }

      const Razorpay = await loadRazorpayCheckout();
      let handled = false;
      const rzp = new Razorpay({
        key: checkoutKeyId,
        amount: reusable.amountPaise,
        currency: reusable.currency,
        name: "ગુજરાત સમાચાર પોર્ટલ",
        description: `Retry: ${order.plan.nameEn}`,
        order_id: reusable.razorpayOrderId,
        prefill: { name: user.name, email: user.email },
        theme: { color: "#0f172a" },
        handler: async (response) => {
          handled = true;
          try {
            const verifyRes = await apiFetch("/api/payments/verify", {
              method: "POST",
              body: JSON.stringify({
                orderId: reusable.id,
                razorpayOrderId: response.razorpay_order_id,
                razorpayPaymentId: response.razorpay_payment_id,
                razorpaySignature: response.razorpay_signature,
              }),
            });
            setBanner({
              tone: verifyRes?.subscriptionActivated ? "success" : "warning",
              message: verifyRes?.subscriptionActivated
                ? "Payment verified and subscription activated!"
                : "Payment authorized and awaiting capture.",
            });
            await loadHistory();
          } catch (verifyErr) {
            setBanner({ tone: "error", message: verifyErr.message });
          } finally {
            setRetryingOrderId(null);
          }
        },
        modal: {
          ondismiss: () => {
            if (!handled) {
              setBanner({ tone: "info", message: "Retry cancelled. Order remains open." });
              setRetryingOrderId(null);
            }
          },
        },
      });

      rzp.on("payment.failed", async (failureEvent) => {
        handled = true;
        const info = failureEvent?.error || {};
        try {
          await apiFetch("/api/payments/failure", {
            method: "POST",
            body: JSON.stringify({
              orderId: reusable.id,
              razorpayPaymentId: info.metadata?.payment_id || undefined,
              errorCode: info.code ? String(info.code).slice(0, 64) : undefined,
              errorDescription: info.description
                ? String(info.description).slice(0, 250)
                : undefined,
            }),
          });
        } catch {
          // Best-effort client report
        }
        setBanner({
          tone: "error",
          message: info.description || "Payment attempt failed again. You can retry anytime.",
        });
        await loadHistory();
        setRetryingOrderId(null);
      });

      rzp.open();
    } catch (err) {
      setBanner({ tone: "error", message: err.message });
      setRetryingOrderId(null);
    }
  }

  if (authLoading || loading) {
    return (
      <main className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
        <div className="h-8 w-56 animate-pulse rounded bg-stone-200" />
        <div className="mt-6 h-28 animate-pulse rounded-2xl bg-stone-200" />
        <div className="mt-4 h-44 animate-pulse rounded-2xl bg-stone-200" />
      </main>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto max-w-lg px-4 py-14 text-center sm:px-6">
        <div className="rounded-2xl border border-stone-200 bg-white p-8 shadow-xs">
          <h1 className="text-xl font-bold text-slate-900">પેમેન્ટ ઇતિહાસ (Payment History)</h1>
          <p className="mt-2 text-sm text-stone-600">
            Please sign in to view your subscription status, orders, and refund history.
          </p>
          <Link
            href="/auth"
            className="mt-5 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-slate-900 px-6 py-2.5 text-sm font-semibold text-white"
          >
            Login / Register
          </Link>
        </div>
      </main>
    );
  }

  const activeSub = data?.activeSubscription;
  const orders = data?.orders || [];

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            પેમેન્ટ ઇતિહાસ અને સબ્સ્ક્રિપ્શન
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            Your personal orders, payment verification statuses, and refunds.
          </p>
        </div>
        <Link
          href="/#plans"
          className="inline-flex min-h-[40px] items-center rounded-xl border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-stone-50"
        >
          View Plans
        </Link>
      </div>

      {banner && (
        <div
          role="status"
          aria-live="polite"
          className={`mt-5 rounded-xl border px-4 py-3 text-sm ${
            banner.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : banner.tone === "error"
                ? "border-rose-200 bg-rose-50 text-rose-900"
                : banner.tone === "warning"
                  ? "border-amber-200 bg-amber-50 text-amber-900"
                  : "border-sky-200 bg-sky-50 text-sky-900"
          }`}
        >
          {banner.message}
        </div>
      )}

      {/* Active Subscription Summary */}
      <section className="mt-6 rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-stone-500">
          Subscription Status
        </h2>
        {activeSub ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-lg font-bold text-slate-900">
                {activeSub.plan?.nameGu}{" "}
                <span className="text-sm font-normal text-stone-500">
                  ({activeSub.plan?.nameEn})
                </span>
              </p>
              <p className="mt-1 text-xs text-stone-600">
                Started: {formatDate(activeSub.startsAt)} • Expires: {formatDate(activeSub.expiresAt)}
              </p>
            </div>
            <StatusBadge status={activeSub.status} />
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-stone-600">
              તમારું હાલમાં કોઈ સક્રિય સબ્સ્ક્રિપ્શન નથી (No active subscription).
            </p>
            <Link
              href="/#plans"
              className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white"
            >
              Buy a Pass
            </Link>
          </div>
        )}
      </section>

      {error && (
        <div className="mt-6 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
          {error}
          <button
            type="button"
            onClick={loadHistory}
            className="ml-3 underline font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Orders List */}
      <section className="mt-8" aria-labelledby="orders-heading">
        <h2 id="orders-heading" className="text-lg font-bold text-slate-900">
          Orders &amp; Transactions ({orders.length})
        </h2>

        {orders.length === 0 ? (
          <div className="mt-4 rounded-2xl border border-stone-200 bg-white p-8 text-center text-sm text-stone-600 shadow-xs">
            No orders found yet. Choose a Monthly (₹99) or Annual (₹499) pass on the home page to get started.
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {orders.map((order) => (
              <article
                key={order.id}
                className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-bold text-slate-900">
                        {order.plan?.nameGu || order.plan?.nameEn}
                      </h3>
                      <StatusBadge status={order.status} />
                    </div>
                    <p className="mt-1 text-xs text-stone-500">
                      Order: <code className="text-stone-700">{order.razorpayOrderId || "Pending provider"}</code>{" "}
                      • Receipt: <code>{order.receipt}</code> • {formatDate(order.createdAt)}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-lg font-bold tabular-nums text-slate-900">
                      {formatInr(order.amountPaise)}
                    </span>
                    {order.retryEligible && (
                      <button
                        type="button"
                        onClick={() => retryOrder(order)}
                        disabled={retryingOrderId !== null}
                        className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
                      >
                        {retryingOrderId === order.id ? "Opening..." : "Retry Payment"}
                      </button>
                    )}
                  </div>
                </div>

                {order.subscription && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-stone-600">
                    <span className="font-semibold text-stone-700">Subscription:</span>
                    <StatusBadge status={order.subscription.status} />
                    {order.subscription.status === "REVOKED" ? (
                      <span>Revoked on {formatDate(order.subscription.revokedAt)}</span>
                    ) : (
                      <span>Valid until {formatDate(order.subscription.expiresAt)}</span>
                    )}
                  </div>
                )}

                {order.payments && order.payments.length > 0 ? (
                  <div className="mt-3 space-y-2">
                    {order.payments.map((pmt) => (
                      <div
                        key={pmt.id}
                        className="rounded-xl border border-stone-100 bg-stone-50/70 p-3 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge status={pmt.status} />
                            <code className="text-stone-700">{pmt.razorpayPaymentId}</code>
                            {pmt.method && (
                              <span className="uppercase text-stone-500">{pmt.method}</span>
                            )}
                          </div>
                          <span className="font-semibold tabular-nums text-slate-800">
                            {formatInr(pmt.amountPaise)}
                            {pmt.refundedAmountPaise > 0 && (
                              <span className="ml-2 text-indigo-700">
                                (Refunded: {formatInr(pmt.refundedAmountPaise)})
                              </span>
                            )}
                          </span>
                        </div>
                        {pmt.errorDescription && (
                          <p className="mt-1.5 text-rose-700">
                            Reason: {pmt.errorDescription}
                          </p>
                        )}
                        {pmt.refunds && pmt.refunds.length > 0 && (
                          <div className="mt-2 border-t border-stone-200 pt-2 space-y-1.5">
                            <p className="font-semibold text-stone-600">Refunds:</p>
                            {pmt.refunds.map((rfnd) => (
                              <div
                                key={rfnd.id}
                                className="flex flex-wrap items-center justify-between gap-2"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <StatusBadge status={rfnd.status} />
                                  <code className="text-stone-600">
                                    {rfnd.razorpayRefundId || "Pending ID"}
                                  </code>
                                  {rfnd.providerOutcomeUnknown && (
                                    <span className="text-orange-700 font-medium">
                                      (Awaiting confirmation)
                                    </span>
                                  )}
                                  {rfnd.reason && (
                                    <span className="text-stone-500">— {rfnd.reason}</span>
                                  )}
                                </div>
                                <span className="font-semibold tabular-nums text-slate-800">
                                  {formatInr(rfnd.amountPaise)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-stone-500">
                    No payment attempt recorded for this order yet.
                  </p>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
