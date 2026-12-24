const STYLES = {
  ACTIVE: "bg-emerald-50 text-emerald-800 border-emerald-200",
  PAID: "bg-emerald-50 text-emerald-800 border-emerald-200",
  CAPTURED: "bg-emerald-50 text-emerald-800 border-emerald-200",
  PROCESSED: "bg-emerald-50 text-emerald-800 border-emerald-200",
  PARTIALLY_REFUNDED: "bg-amber-50 text-amber-800 border-amber-200",
  AUTHORIZED: "bg-sky-50 text-sky-800 border-sky-200",
  CREATED: "bg-slate-100 text-slate-700 border-slate-200",
  ATTEMPTED: "bg-amber-50 text-amber-800 border-amber-200",
  PENDING: "bg-amber-50 text-amber-800 border-amber-200",
  CREATING: "bg-sky-50 text-sky-800 border-sky-200",
  PROVIDER_UNKNOWN: "bg-orange-50 text-orange-800 border-orange-200",
  FAILED: "bg-rose-50 text-rose-800 border-rose-200",
  REFUNDED: "bg-indigo-50 text-indigo-800 border-indigo-200",
  REVOKED: "bg-rose-50 text-rose-800 border-rose-200",
  EXPIRED: "bg-slate-100 text-slate-600 border-slate-200",
};

const LABELS = {
  PARTIALLY_REFUNDED: "Partially Refunded",
  PROVIDER_UNKNOWN: "Pending Reconciliation",
};

export default function StatusBadge({ status }) {
  const key = String(status || "").toUpperCase();
  const className = STYLES[key] || "bg-slate-100 text-slate-700 border-slate-200";
  const label = LABELS[key] || key.replace(/_/g, " ");

  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold tracking-wide whitespace-nowrap ${className}`}
    >
      {label}
    </span>
  );
}
