# Gujarat News Portal — Razorpay Payments Integration (Test Mode)

> **Status:** Phase 3 Complete (Secure raw-body webhooks, idempotency, out-of-order safety, and failure/retry handling verified against PostgreSQL with mocked/synthetic signed events; live Razorpay sandbox delivery & tunnel deferred to Phase 5; refunds deferred to Phase 4)

Minimal regional Gujarati news portal (**ગુજરાત સમાચાર પોર્ટલ**) demonstrating **one-time** digital subscription payments using **Razorpay Test Mode**, **Express.js**, **Next.js (App Router, JS)**, **Tailwind CSS**, and **PostgreSQL + Prisma 6**.

## Official Task Deliverables

- Server-side Razorpay order creation (prices calculated strictly from PostgreSQL, never trusted from client)
- Payment signature verification (`HMAC-SHA256`, timing-safe)
- Verified webhook handling using the **raw request body** with idempotency and out-of-order safety
- Refund flow (admin-only, full and partial, capped to remaining captured amount, idempotent) and user-scoped payment history
- PostgreSQL schema with `ON DELETE RESTRICT` foreign keys, `CHECK` constraints, unique indexes, and Prisma migrations
- Developer setup guide, automated test suite (Jest + Supertest), and sandbox flow recording (final submission)

## Out of Scope

- Real/live payments (Test Mode `rzp_test_*` keys only; server hard-fails on `rzp_live_*`)
- Recurring billing / Razorpay Subscriptions / autopay
- Full news CMS, live news feeds, comments, or analytics dashboards
- Any changes to `CRM Task-1` or `Fitness Task-2` projects or databases

## Layout & Ports

| Component | Stack | Port |
| --- | --- | --- |
| Frontend | Next.js 16 App Router (JS) + Tailwind CSS 4 | `3004` |
| Backend | Node.js + Express 5 (CommonJS) + Prisma 6 + Razorpay SDK + Zod 4 | `5004` |
| Database | PostgreSQL 17 | `5432` |

```text
.
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma                         # 7 tables, enums, ON DELETE RESTRICT FKs
│   │   ├── sql/check_constraints.sql             # Mandatory PostgreSQL CHECK constraints
│   │   ├── migrations/                           # Initial + Phase 2 order idempotency migrations
│   │   └── seed.js                               # Idempotent plans + env-only demo accounts
│   ├── src/
│   │   ├── config/env.js                         # Zod env validation + rzp_live_ guardrail
│   │   ├── lib/                                  # prisma.js, crypto.js, razorpay.js, paymentState.js
│   │   ├── middleware/                           # auth.js (RBAC), csrf.js, errorHandler.js
│   │   ├── routes/                               # health.js, auth.js, plans.js, orders.js, payments.js, webhooks.js
│   │   ├── services/                             # paymentSettlement.js (shared transactional state updates)
│   │   ├── app.js
│   │   └── server.js
│   ├── tests/                                    # phase1, phase2, phase3 suites (PostgreSQL + mocked/synthetic Razorpay)
│   ├── .env.example
│   └── .env.test.example
├── frontend/
│   ├── src/app/                                  # Minimal Gujarati portal shell (port 3004)
│   ├── src/lib/api.js                            # Credentialed fetch + X-CSRF-Token helper
│   └── .env.example
├── docs/PHASE_0_PLAN.md
└── README.md
```

## Developer Setup (Windows PowerShell)

PowerShell blocks `npm.ps1` by default on this system — use `npm.cmd` and `npx.cmd`.

### 1. Provision Isolated PostgreSQL 17 Databases (Admin Required)

Run in `psql` as a PostgreSQL administrator (`postgres`), replacing `STRONG_PASSWORD` with a real local password:

```sql
CREATE ROLE media_payments_app WITH LOGIN PASSWORD 'STRONG_PASSWORD';

CREATE DATABASE media_payments_dev OWNER media_payments_app;
CREATE DATABASE media_payments_test OWNER media_payments_app;
CREATE DATABASE media_payments_shadow OWNER media_payments_app;

\c media_payments_dev
GRANT ALL ON SCHEMA public TO media_payments_app;

\c media_payments_test
GRANT ALL ON SCHEMA public TO media_payments_app;

\c media_payments_shadow
GRANT ALL ON SCHEMA public TO media_payments_app;
```

### 2. Configure Environment Files

- Copy `backend/.env.example` → `backend/.env`
- Copy `backend/.env.test.example` → `backend/.env.test`
- Copy `frontend/.env.example` → `frontend/.env.local`
- Set the `media_payments_app` password in both backend env files and generate a random `SESSION_SECRET`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 3. Install, Migrate, Seed & Verify

```powershell
cd backend
npm.cmd install
npx.cmd prisma generate
npx.cmd prisma migrate deploy
npm.cmd run prisma:seed
npm.cmd test

cd ..\frontend
npm.cmd install
npm.cmd run lint
npm.cmd run build
```

To apply the same migration to the isolated test DB:

```powershell
cd backend
$env:DATABASE_URL="postgresql://media_payments_app:STRONG_PASSWORD@localhost:5432/media_payments_test?schema=public"
npx.cmd prisma migrate deploy
```

### 4. Run Locally

```powershell
# Terminal 1 (Backend on :5004)
cd backend
npm.cmd run dev

# Terminal 2 (Frontend on :3004)
cd frontend
npm.cmd run dev
```

Health checks: `http://localhost:5004/api/health` and `http://localhost:5004/api/health/db`.

## Implemented API Endpoints (Through Phase 3)

- `GET /api/health` and `GET /api/health/db` — liveness and PostgreSQL connectivity checks
- `GET /api/auth/csrf`, `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/admin-check` — minimal auth, CSRF, rate limiting, and `USER`/`ADMIN` RBAC
- `GET /api/plans` — active subscription plans (`MONTHLY_PASS`, `ANNUAL_PASS`) from PostgreSQL
- `POST /api/orders` — server-priced Razorpay order creation with reservation row, partial unique index concurrency guard, idempotency replay, and ambiguous-timeout receipt reconciliation
- `POST /api/payments/verify` — ownership check, timing-safe HMAC-SHA256 verification using server-stored `razorpayOrderId`, server-to-server `payments.fetch` confirmation (`captured` required), and transactional idempotent subscription activation
- `POST /api/payments/failure` — untrusted client failure logging (never overwrites `AUTHORIZED`/`CAPTURED`/`PAID`) keeping unpaid orders eligible for retry
- `GET /api/payments/history` — strictly user-scoped orders, attempts, and active subscription summary
- `POST /api/webhooks/razorpay` — raw-body HMAC-SHA256 webhook receiver (`express.raw()` mounted before `express.json()` and CSRF) using dedicated `RAZORPAY_WEBHOOK_SECRET`, `x-razorpay-event-id` transactional idempotency, monotonic state updates for `payment.authorized`, `payment.captured`, `payment.failed`, and `order.paid`, PII stripping before persistence, and safe `PROVIDER_UNKNOWN` order reconciliation

## Webhook Configuration & Retry Behavior

- Configure a **separate** `RAZORPAY_WEBHOOK_SECRET` in `backend/.env` (the server returns `503` if it is blank, placeholder, or matches `RAZORPAY_KEY_SECRET`).
- **Response semantics:**
  - `401` — missing/invalid `X-Razorpay-Signature` (verified over exact raw bytes with `crypto.timingSafeEqual`).
  - `400` — missing `x-razorpay-event-id`, malformed JSON, or non-raw body.
  - `200` — event committed (`processed`), duplicate replay (`duplicate_ignored`), or unrelated/unknown/mismatched event (`ignored`, prevents endless retries and webhook auto-disable).
  - `500` — transient processing/DB error (entire PostgreSQL transaction including `webhook_events` insert is rolled back so Razorpay retries under exponential backoff for up to 24 hours).
- **Deferred:** Refund APIs and `refund.*` webhook events are deferred to Phase 4. Public HTTPS tunnel setup (`ngrok`/`cloudflared`) for live Razorpay Test Mode delivery is deferred to Phase 5.

## Phase 1–3 Implementation Notes

- **Razorpay SDK check:** In `razorpay@2.9.9`, `razorpay.payments.refund(paymentId, params, callback)` does **not** forward custom HTTP headers. In Phase 3, refunds will send `X-Refund-Idempotency` via Node 24's built-in `fetch` with Basic Auth.
- **No `ON DELETE CASCADE`:** All 10 foreign keys in the initial migration use `ON DELETE RESTRICT`.
- **Auth & CSRF:** `crypto.scrypt` password hashing, HMAC-signed `HttpOnly` `SameSite=Lax` session cookie (`gnp_session`), double-submit CSRF cookie/header (`gnp_csrf` / `X-CSRF-Token`) + `Origin` check, and login/register rate limiting (`express-rate-limit`).
- **Webhook tunnel:** Deferred until Phase 5 live sandbox webhook testing.

## Planning Document

- Architecture, state machines, API contract, security controls, and sandbox test plan: [`docs/PHASE_0_PLAN.md`](docs/PHASE_0_PLAN.md)
