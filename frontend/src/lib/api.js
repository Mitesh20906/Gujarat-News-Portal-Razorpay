const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL || "http://localhost:5004"
).replace(/\/+$/, "");

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function readCookie(name) {
  if (typeof document === "undefined") return null;
  const prefix = `${name}=`;
  const match = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return match ? decodeURIComponent(match.slice(prefix.length)) : null;
}

async function ensureCsrfToken() {
  const existing = readCookie("gnp_csrf");
  if (existing) return existing;
  try {
    const res = await fetch(`${API_BASE_URL}/api/auth/csrf`, {
      method: "GET",
      credentials: "include",
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data?.csrfToken || readCookie("gnp_csrf");
  } catch {
    return null;
  }
}

export async function apiFetch(path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const headers = {
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.headers || {}),
  };

  if (MUTATING_METHODS.has(method) && !headers["X-CSRF-Token"]) {
    const csrfToken = await ensureCsrfToken();
    if (csrfToken) {
      headers["X-CSRF-Token"] = csrfToken;
    }
  }

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      method,
      headers,
      credentials: "include",
    });
  } catch {
    const err = new Error(
      "Unable to reach the server. Please verify the backend API is running on port 5004."
    );
    err.status = 0;
    err.code = "NETWORK_ERROR";
    throw err;
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(
      data?.error || `Request failed with status ${response.status}`
    );
    err.status = response.status;
    err.code = data?.code;
    err.details = data?.details;
    err.data = data;
    throw err;
  }

  return data;
}

const inrFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export function formatInr(paise) {
  if (typeof paise !== "number" || Number.isNaN(paise)) return "₹0";
  return inrFormatter.format(paise / 100);
}

export function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

export function generateIdempotencyKey(prefix = "gnp") {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 14)}`;
}

/**
 * Convert a rupee decimal string (e.g. "49.50") to integer paise without floating-point errors.
 * Returns null if invalid, zero, negative, or more than 2 decimal places.
 */
export function parseInrToPaise(raw) {
  const trimmed = String(raw || "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [rupeesPart, paisePart = ""] = trimmed.split(".");
  const rupees = Number(rupeesPart);
  const paise = Number(paisePart.padEnd(2, "0"));
  const total = rupees * 100 + paise;
  if (!Number.isSafeInteger(total) || total <= 0) return null;
  return total;
}
