"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useAuth } from "./AuthProvider";

export default function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const { user, loading, logout } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const navLinks = [
    { href: "/", label: "સમાચાર (Home)" },
    { href: "/history", label: "પેમેન્ટ ઇતિહાસ (History)" },
    ...(user?.role === "ADMIN"
      ? [{ href: "/admin/refunds", label: "Admin Refunds" }]
      : []),
  ];

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logout();
      setMenuOpen(false);
      router.push("/");
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <header className="sticky top-0 z-30 border-b border-stone-200 bg-[#fdfcf8]/95 backdrop-blur-sm">
      <div className="bg-slate-900 px-4 py-1 text-center text-xs font-medium text-amber-200">
        Razorpay Test Mode Demo — કોઈ વાસ્તવિક રકમ કપાશે નહીં (No real money charged)
      </div>

      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <Link
          href="/"
          className="group flex flex-col leading-tight focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2 rounded"
        >
          <span className="text-lg font-bold tracking-tight text-slate-900 sm:text-xl group-hover:text-amber-800 transition-colors">
            ગુજરાત સમાચાર પોર્ટલ
          </span>
          <span className="text-[11px] font-medium uppercase tracking-widest text-stone-500">
            Gujarat News Portal
          </span>
        </Link>

        {/* Desktop nav */}
        <nav aria-label="Main navigation" className="hidden items-center gap-1 md:flex">
          {navLinks.map((link) => {
            const active = pathname === link.href;
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                  active
                    ? "bg-amber-100 text-amber-950"
                    : "text-slate-700 hover:bg-stone-100 hover:text-slate-950"
                }`}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>

        <div className="hidden items-center gap-3 md:flex">
          {loading ? (
            <span className="h-8 w-24 animate-pulse rounded-lg bg-stone-200" aria-hidden="true" />
          ) : user ? (
            <div className="flex items-center gap-2.5">
              <div className="text-right leading-tight">
                <p className="text-sm font-semibold text-slate-900">{user.name}</p>
                <p className="text-[11px] font-medium text-stone-500">
                  {user.role === "ADMIN" ? "Admin" : "Subscriber"}
                </p>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                disabled={loggingOut}
                className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-stone-100 disabled:opacity-50 cursor-pointer"
              >
                {loggingOut ? "Exiting..." : "Logout"}
              </button>
            </div>
          ) : (
            <Link
              href="/auth"
              className="rounded-lg bg-slate-900 px-4 py-1.5 text-sm font-semibold text-white hover:bg-slate-800 transition-colors"
            >
              લોગિન / રજીસ્ટર
            </Link>
          )}
        </div>

        {/* Mobile menu button */}
        <button
          type="button"
          onClick={() => setMenuOpen((prev) => !prev)}
          aria-expanded={menuOpen}
          aria-controls="mobile-nav-menu"
          aria-label="Toggle navigation menu"
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-stone-300 bg-white text-slate-800 md:hidden cursor-pointer"
        >
          <span className="text-lg leading-none">{menuOpen ? "×" : "≡"}</span>
        </button>
      </div>

      {/* Mobile drawer */}
      {menuOpen && (
        <nav
          id="mobile-nav-menu"
          aria-label="Mobile navigation"
          className="border-t border-stone-200 bg-[#fdfcf8] px-4 py-3 md:hidden"
        >
          <div className="flex flex-col gap-1">
            {navLinks.map((link) => {
              const active = pathname === link.href;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setMenuOpen(false)}
                  className={`rounded-lg px-3 py-2 text-sm font-medium ${
                    active ? "bg-amber-100 text-amber-950" : "text-slate-800 hover:bg-stone-100"
                  }`}
                >
                  {link.label}
                </Link>
              );
            })}
          </div>
          <div className="mt-3 border-t border-stone-200 pt-3">
            {user ? (
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-slate-900">{user.name}</p>
                  <p className="text-xs text-stone-500">
                    {user.email} • {user.role}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  disabled={loggingOut}
                  className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 disabled:opacity-50"
                >
                  {loggingOut ? "..." : "Logout"}
                </button>
              </div>
            ) : (
              <Link
                href="/auth"
                onClick={() => setMenuOpen(false)}
                className="block rounded-lg bg-slate-900 px-4 py-2 text-center text-sm font-semibold text-white"
              >
                લોગિન / રજીસ્ટર (Login / Register)
              </Link>
            )}
          </div>
        </nav>
      )}
    </header>
  );
}
