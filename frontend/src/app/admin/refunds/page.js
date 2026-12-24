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
  parseInrToPaise,
} from "@/lib/api";

const STATUS_FILTERS = [
  { value: "", label: "All Statuses" },
  { value: "CAPTURED", label: "Captured" },
  { value: "PARTIALLY_REFUNDED", label: "Partially Refunded" },
  { value: "REFUNDED", label: "Refunded" },
  { value: "AUTHORIZED", label: "Authorized" },
  { value: "FAILED", label: "Failed" },
];

export default function AdminRefundsPage() {
  const { user, loading: authLoading } = useAuth();
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);
  const [payments, setPayments] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState(null);

  // Native <dialog> state for issuing full/partial refunds
  const dialogRef = useRef(null);
  const [selectedPayment, setSelectedPayment] = useState(null);
  const [refundMode, setRefundMode] = useState("full"); // 'full' | 'partial'
  const [partialRupees, setPartialRupees] = useState("");
  const [speed, setSpeed] = useState("normal");
  const [reason, setReason] = useState("");
  const [refundIdemKey, setRefundIdemKey] = useState("");
  const [refundError, setRefundError] = useState("");
  const [refundSubmitting, setRefundSubmitting] = useState(false);

  const loadPayments = useCallback(async () => {
    if (!user || user.role !== "ADMIN") {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ page: String(page), limit: "10" });
      if (statusFilter) params.set("status", statusFilter);
      const res = await apiFetch(`/api/admin/payments?${params.toString()}`);
      setPayments(res?.payments || []);
      setPagination(res?.pagination || { page: 1, totalPages: 1, total: 0 });
    } catch (err) {
      setError(err.message || "Failed to load admin payments.");
    } finally {
      setLoading(false);
    }
  }, [user, page, statusFilter]);

  useEffect(() => {
    if (authLoading) return;
    let active = true;
    if (!user || user.role !== "ADMIN") {
      Promise.resolve().then(() => {
        if (active) setLoading(false);
      });
      return () => {
        active = false;
      };
    }
    const params = new URLSearchParams({ page: String(page), limit: "10" });
    if (statusFilter) params.set("status", statusFilter);
    apiFetch(`/api/admin/payments?${params.toString()}`)
      .then((res) => {
        if (!active) return;
        setPayments(res?.payments || []);
        setPagination(res?.pagination || { page: 1, totalPages: 1, total: 0 });
        setError("");
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message || "Failed to load admin payments.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [authLoading, user, page, statusFilter]);

  function openRefundDialog(payment) {
    setSelectedPayment(payment);
    setRefundMode("full");
    setPartialRupees("");
    setSpeed("normal");
    setReason("");
    setRefundError("");
    // Keep one stable idempotency key for this refund attempt so retries reconcile safely.
    setRefundIdemKey(generateIdempotencyKey("rfnd"));
    if (dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }

  function closeRefundDialog() {
    if (dialogRef.current?.open) {
      dialogRef.current.close();
    }
    setSelectedPayment(null);
    setRefundError("");
  }

  async function submitRefund(e) {
    e.preventDefault();
    if (!selectedPayment) return;
    setRefundError("");

    let amountPaise;
    if (refundMode === "partial") {
      const parsed = parseInrToPaise(partialRupees);
      if (!parsed) {
        setRefundError("Enter a valid positive amount in INR (up to 2 decimal places).");
        return;
      }
      if (parsed > selectedPayment.refundableAmountPaise) {
        setRefundError(
          `Amount exceeds remaining refundable balance (${formatInr(
            selectedPayment.refundableAmountPaise
          )}).`
        );
        return;
      }
      amountPaise = parsed;
    }

    setRefundSubmitting(true);
    try {
      const body = {
        speed,
        idempotencyKey: refundIdemKey,
        ...(amountPaise !== undefined ? { amountPaise } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      };

      const res = await apiFetch(
        `/api/admin/payments/${selectedPayment.id}/refunds`,
        {
          method: "POST",
          body: JSON.stringify(body),
        }
      );

      setFeedback({
        tone: "success",
        message: res?.reconciled
          ? `Refund reconciled (${res.refund?.status}). Refunded total: ${formatInr(
              res.refundedAmountPaise ?? 0
            )}.`
          : res?.subscriptionRevoked
            ? `Full refund processed. Subscription has been revoked.`
            : `Refund submitted (${res?.refund?.status || "PENDING"}).`,
      });
      closeRefundDialog();
      await loadPayments();
    } catch (err) {
      if (err.code === "REFUND_STATUS_UNKNOWN") {
        setRefundError(
          `${err.message} Keep this dialog open and click Submit again to reconcile safely with the same idempotency key.`
        );
        await loadPayments();
      } else {
        setRefundError(err.message || "Refund request failed.");
      }
    } finally {
      setRefundSubmitting(false);
    }
  }

  if (authLoading) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
        <div className="h-8 w-64 animate-pulse rounded bg-stone-200" />
        <div className="mt-6 h-56 animate-pulse rounded-2xl bg-stone-200" />
      </main>
    );
  }

  if (!user || user.role !== "ADMIN") {
    return (
      <main className="mx-auto max-w-lg px-4 py-14 text-center sm:px-6">
        <div className="rounded-2xl border border-stone-200 bg-white p-8 shadow-xs">
          <h1 className="text-xl font-bold text-slate-900">Admin Access Required</h1>
          <p className="mt-2 text-sm text-stone-600">
            This page is restricted to authorized <code>ADMIN</code> accounts for payment inspection and refunds.
          </p>
          <Link
            href={user ? "/" : "/auth"}
            className="mt-5 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-slate-900 px-6 py-2.5 text-sm font-semibold text-white"
          >
            {user ? "Back to Portal" : "Sign In"}
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Admin Refunds &amp; Payments</h1>
          <p className="mt-1 text-sm text-stone-600">
            Minimal refund console • Only <strong>full processed refunds</strong> revoke subscription access; partial refunds leave subscriptions active.
          </p>
        </div>

        <search>
          <form
            onSubmit={(e) => e.preventDefault()}
            className="flex items-center gap-2"
          >
            <label htmlFor="admin-status-filter" className="text-xs font-semibold text-stone-600">
              Filter:
            </label>
            <select
              id="admin-status-filter"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="min-h-[40px] rounded-xl border border-stone-300 bg-white px-3 text-sm text-slate-800"
            >
              {STATUS_FILTERS.map((opt) => (
                <option key={opt.value || "all"} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </form>
        </search>
      </div>

      {feedback && (
        <div
          role="status"
          aria-live="polite"
          className={`mt-5 rounded-xl border px-4 py-3 text-sm ${
            feedback.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-rose-200 bg-rose-50 text-rose-900"
          }`}
        >
          {feedback.message}
        </div>
      )}

      {error && (
        <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
          {error}
          <button
            type="button"
            onClick={loadPayments}
            className="ml-3 underline font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      <section className="mt-6 rounded-2xl border border-stone-200 bg-white shadow-xs overflow-hidden">
        {loading ? (
          <div className="space-y-3 p-6">
            <div className="h-12 animate-pulse rounded bg-stone-100" />
            <div className="h-12 animate-pulse rounded bg-stone-100" />
            <div className="h-12 animate-pulse rounded bg-stone-100" />
          </div>
        ) : payments.length === 0 ? (
          <div className="p-8 text-center text-sm text-stone-600">
            No payments match the selected filter.
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="admin-payments-caption"
            className="admin-table-wrap p-3 sm:p-0"
          >
            <table className="admin-table text-left text-sm">
              <caption id="admin-payments-caption" className="sr-only">
                Captured and historical payments available for refund management
              </caption>
              <thead className="bg-stone-50 text-xs font-semibold uppercase tracking-wider text-stone-600 border-b border-stone-200">
                <tr>
                  <th scope="col" className="px-4 py-3">Payment / Subscriber</th>
                  <th scope="col" className="px-4 py-3">Plan &amp; Sub</th>
                  <th scope="col" className="px-4 py-3">Status</th>
                  <th scope="col" className="px-4 py-3">Captured</th>
                  <th scope="col" className="px-4 py-3">Refunded / Pending</th>
                  <th scope="col" className="px-4 py-3">Refundable</th>
                  <th scope="col" className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {payments.map((pmt) => {
                  const canRefund =
                    (pmt.status === "CAPTURED" || pmt.status === "PARTIALLY_REFUNDED") &&
                    pmt.refundableAmountPaise > 0;
                  return (
                    <tr key={pmt.id} className="hover:bg-stone-50/60">
                      <th scope="row" className="px-4 py-3 font-normal text-left">
                        <p className="font-semibold text-slate-900">
                          {pmt.user?.name || "—"}
                        </p>
                        <p className="text-xs text-stone-500">{pmt.user?.email}</p>
                        <code className="mt-0.5 block text-[11px] text-stone-600">
                          {pmt.razorpayPaymentId}
                        </code>
                        <span className="text-[11px] text-stone-400">
                          {formatDate(pmt.capturedAt || pmt.createdAt)}
                        </span>
                      </th>
                      <td data-label="Plan & Sub" className="px-4 py-3 align-top">
                        <p className="text-xs font-semibold text-slate-800">
                          {pmt.order?.plan?.nameEn || "—"}
                        </p>
                        {pmt.order?.subscription && (
                          <div className="mt-1">
                            <StatusBadge status={pmt.order.subscription.status} />
                          </div>
                        )}
                      </td>
                      <td data-label="Status" className="px-4 py-3 align-top">
                        <StatusBadge status={pmt.status} />
                      </td>
                      <td data-label="Captured" className="px-4 py-3 align-top font-semibold tabular-nums text-slate-900">
                        {formatInr(pmt.amountPaise)}
                      </td>
                      <td data-label="Refunded / Pending" className="px-4 py-3 align-top text-xs tabular-nums">
                        <p className="text-indigo-800 font-semibold">
                          Refunded: {formatInr(pmt.refundedAmountPaise)}
                        </p>
                        {pmt.pendingRefundAmountPaise > 0 && (
                          <p className="text-amber-800">
                            Pending: {formatInr(pmt.pendingRefundAmountPaise)}
                          </p>
                        )}
                      </td>
                      <td data-label="Refundable" className="px-4 py-3 align-top font-semibold tabular-nums text-emerald-800">
                        {formatInr(pmt.refundableAmountPaise)}
                      </td>
                      <td data-label="Action" className="px-4 py-3 align-top text-right">
                        {canRefund ? (
                          <button
                            type="button"
                            onClick={() => openRefundDialog(pmt)}
                            className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 cursor-pointer"
                          >
                            Issue Refund
                          </button>
                        ) : (
                          <span className="text-xs text-stone-400">Not refundable</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        <div className="flex items-center justify-between border-t border-stone-200 bg-stone-50 px-4 py-3 text-xs text-stone-600">
          <span>
            Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1 || loading}
              className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium text-slate-700 disabled:opacity-40 cursor-pointer"
            >
              Previous
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
              disabled={page >= pagination.totalPages || loading}
              className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-medium text-slate-700 disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      </section>

      {/* Native accessible modal <dialog> for Full/Partial Refund */}
      <dialog
        ref={dialogRef}
        aria-labelledby="refund-dialog-title"
        onCancel={closeRefundDialog}
        className="w-[min(92vw,480px)] rounded-2xl border border-stone-200 bg-white p-0 shadow-xl"
      >
        <div className="border-b border-stone-200 px-6 py-4">
          <h1 id="refund-dialog-title" className="text-lg font-bold text-slate-900">
            Issue Refund
          </h1>
          {selectedPayment && (
            <p className="mt-1 text-xs text-stone-600">
              <code>{selectedPayment.razorpayPaymentId}</code> • Remaining refundable:{" "}
              <strong className="tabular-nums text-emerald-800">
                {formatInr(selectedPayment.refundableAmountPaise)}
              </strong>
            </p>
          )}
        </div>

        <form onSubmit={submitRefund} className="space-y-4 px-6 py-5">
          {refundError && (
            <div
              role="alert"
              aria-live="polite"
              className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-900"
            >
              {refundError}
            </div>
          )}

          <fieldset>
            <legend className="text-sm font-medium text-slate-800 mb-2">
              Refund Type
            </legend>
            <div className="flex flex-wrap gap-4">
              <label className="inline-flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                <input
                  type="radio"
                  name="refundMode"
                  value="full"
                  checked={refundMode === "full"}
                  onChange={() => setRefundMode("full")}
                  className="accent-slate-900"
                />
                Full Remaining (
                {selectedPayment ? formatInr(selectedPayment.refundableAmountPaise) : "—"})
              </label>
              <label className="inline-flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                <input
                  type="radio"
                  name="refundMode"
                  value="partial"
                  checked={refundMode === "partial"}
                  onChange={() => setRefundMode("partial")}
                  className="accent-slate-900"
                />
                Partial Amount
              </label>
            </div>
          </fieldset>

          {refundMode === "partial" && (
            <div>
              <label
                htmlFor="refund-amount-inr"
                className="mb-1 block text-sm font-medium text-slate-800"
              >
                Amount in INR (₹) <span className="text-rose-600">*</span>
              </label>
              <input
                id="refund-amount-inr"
                type="text"
                inputMode="decimal"
                placeholder="e.g. 40 or 49.50"
                required
                value={partialRupees}
                onChange={(e) => setPartialRupees(e.target.value)}
                className="min-h-[48px] w-full rounded-xl border border-stone-300 bg-white px-3.5 text-base tabular-nums text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
            </div>
          )}

          <fieldset>
            <legend className="text-sm font-medium text-slate-800 mb-2">
              Processing Speed
            </legend>
            <div className="flex gap-4">
              <label className="inline-flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                <input
                  type="radio"
                  name="speed"
                  value="normal"
                  checked={speed === "normal"}
                  onChange={() => setSpeed("normal")}
                  className="accent-slate-900"
                />
                Normal (5–7 days)
              </label>
              <label className="inline-flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                <input
                  type="radio"
                  name="speed"
                  value="optimum"
                  checked={speed === "optimum"}
                  onChange={() => setSpeed("optimum")}
                  className="accent-slate-900"
                />
                Instant (Optimum)
              </label>
            </div>
          </fieldset>

          <div>
            <label
              htmlFor="refund-reason"
              className="mb-1 block text-sm font-medium text-slate-800"
            >
              Reason (optional)
            </label>
            <input
              id="refund-reason"
              type="text"
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Customer request"
              className="min-h-[48px] w-full rounded-xl border border-stone-300 bg-white px-3.5 text-base text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
            />
          </div>

          <p className="rounded-lg bg-stone-50 px-3 py-2 text-[11px] text-stone-600">
            Idempotency key: <code>{refundIdemKey}</code>. Full processed refunds revoke the subscription; partial refunds keep it active.
          </p>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              autoFocus
              onClick={closeRefundDialog}
              disabled={refundSubmitting}
              className="min-h-[42px] rounded-xl border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-stone-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={refundSubmitting}
              className="min-h-[42px] rounded-xl bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
            >
              {refundSubmitting ? "Submitting..." : "Confirm Refund"}
            </button>
          </div>
        </form>
      </dialog>
    </main>
  );
}
