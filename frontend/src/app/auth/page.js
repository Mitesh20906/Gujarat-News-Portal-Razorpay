"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import { apiFetch } from "@/lib/api";

export default function AuthPage() {
  const router = useRouter();
  const { user, setUser } = useAuth();

  const [mode, setMode] = useState("login"); // 'login' | 'register'
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  function switchMode(nextMode) {
    setMode(nextMode);
    setError("");
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setSubmitting(true);

    try {
      const payload =
        mode === "register"
          ? { name: name.trim(), email: email.trim(), password }
          : { email: email.trim(), password };

      const endpoint = mode === "register" ? "/api/auth/register" : "/api/auth/login";
      const data = await apiFetch(endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });

      setUser(data?.user || null);
      router.push(data?.user?.role === "ADMIN" ? "/admin/refunds" : "/");
    } catch (err) {
      const detailMsg = Array.isArray(err.details) && err.details[0]?.message;
      setError(detailMsg || err.message || "Authentication failed.");
    } finally {
      setSubmitting(false);
    }
  }

  if (user) {
    return (
      <main className="mx-auto max-w-md px-4 py-12 sm:px-6">
        <div className="rounded-2xl border border-stone-200 bg-white p-6 text-center shadow-xs">
          <h1 className="text-xl font-bold text-slate-900">તમે લોગિન છો</h1>
          <p className="mt-2 text-sm text-stone-600">
            Signed in as <span className="font-semibold text-slate-900">{user.email}</span> ({user.role})
          </p>
          <button
            type="button"
            onClick={() => router.push(user.role === "ADMIN" ? "/admin/refunds" : "/")}
            className="mt-5 min-h-[44px] w-full rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white cursor-pointer"
          >
            Go to {user.role === "ADMIN" ? "Admin Refunds" : "Portal Home"}
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-md px-4 py-10 sm:px-6">
      <div className="rounded-2xl border border-stone-200 bg-white p-6 shadow-xs sm:p-7">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-slate-900">
            {mode === "login" ? "લોગિન કરો (Sign In)" : "નવું ખાતું બનાવો (Register)"}
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            Access your Gujarat News Portal subscription &amp; payment history.
          </p>
        </div>

        {/* Tab switch */}
        <div className="mt-6 grid grid-cols-2 gap-1 rounded-xl bg-stone-100 p-1">
          <button
            type="button"
            onClick={() => switchMode("login")}
            aria-pressed={mode === "login"}
            className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors cursor-pointer ${
              mode === "login"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-stone-600 hover:text-slate-900"
            }`}
          >
            Login
          </button>
          <button
            type="button"
            onClick={() => switchMode("register")}
            aria-pressed={mode === "register"}
            className={`min-h-[40px] rounded-lg text-sm font-semibold transition-colors cursor-pointer ${
              mode === "register"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-stone-600 hover:text-slate-900"
            }`}
          >
            Register
          </button>
        </div>

        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="mt-5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-900"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {mode === "register" && (
            <div>
              <label
                htmlFor="auth-name"
                className="mb-1 block text-sm font-medium text-slate-800"
              >
                Full Name <span className="text-rose-600">*</span>
              </label>
              <input
                id="auth-name"
                name="name"
                type="text"
                autoComplete="name"
                required
                minLength={2}
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="min-h-[48px] w-full rounded-xl border border-stone-300 bg-white px-3.5 text-base text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="auth-email"
              className="mb-1 block text-sm font-medium text-slate-800"
            >
              Email Address <span className="text-rose-600">*</span>
            </label>
            <input
              id="auth-email"
              name="email"
              type="email"
              autoComplete="email"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="min-h-[48px] w-full rounded-xl border border-stone-300 bg-white px-3.5 text-base text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
            />
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="mb-1 block text-sm font-medium text-slate-800"
            >
              Password <span className="text-rose-600">*</span>
            </label>
            <div className="relative">
              <input
                id="auth-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                required
                minLength={mode === "register" ? 8 : 1}
                aria-describedby={mode === "register" ? "password-hint" : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="min-h-[48px] w-full rounded-xl border border-stone-300 bg-white pl-3.5 pr-16 text-base text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-pressed={showPassword}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute inset-y-1 right-1 rounded-lg px-3 text-xs font-semibold text-stone-600 hover:bg-stone-100 cursor-pointer"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
            {mode === "register" && (
              <p id="password-hint" className="mt-1 text-xs text-stone-500">
                Minimum 8 characters. New accounts receive the standard Subscriber (USER) role.
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="min-h-[48px] w-full rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 transition-colors disabled:opacity-60 cursor-pointer"
          >
            {submitting
              ? "Please wait..."
              : mode === "login"
                ? "Sign In"
                : "Create Account"}
          </button>
        </form>
      </div>
    </main>
  );
}
