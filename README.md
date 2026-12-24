# Gujarat News Portal — Razorpay Payments Integration (Test Mode)

> **Status:** Phase 5 Frontend Complete (Gujarati news portal UI, Auth, Razorpay Standard Checkout integration, Payment History + Retry, and Admin Refunds console verified via lint, build, and responsive browser checks; awaiting manual Razorpay Test Mode keys & webhook setup before live sandbox verification)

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
│   │   ├── routes/                               # health, auth, plans, orders, payments, webhooks, admin
│   │   ├── services/                             # paymentSettlement.js, refundSettlement.js
│   │   ├── app.js
│   │   └── server.js
│   ├── tests/                                    # phase1–phase4 suites (PostgreSQL + mocked/synthetic Razorpay)
│   ├── .env.example
│   └── .env.test.example
├── frontend/
│   ├── src/app/
│   │   ├── page.js                               # Gujarati portal previews, live plans & Razorpay Checkout
│   │   ├── auth/page.js                          # Login / Register (USER role)
│   │   ├── history/page.js                       # User subscription status, history, refunds & Retry Payment
│   │   └── admin/refunds/page.js                 # ADMIN-only paginated payments & full/partial refund modal
│   ├── src/components/                           # AuthProvider, Navbar, StatusBadge
│   ├── src/lib/                                  # api.js (CSRF + formatting), razorpayCheckout.js (SDK loader)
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

## Implemented API Endpoints (Through Phase 4)

- `GET /api/health` and `GET /api/health/db` — liveness and PostgreSQL connectivity checks
- `GET /api/auth/csrf`, `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/admin-check` — minimal auth, CSRF, rate limiting, and `USER`/`ADMIN` RBAC
- `GET /api/plans` — active subscription plans (`MONTHLY_PASS`, `ANNUAL_PASS`) from PostgreSQL
- `POST /api/orders` — server-priced Razorpay order creation with reservation row, partial unique index concurrency guard, idempotency replay, and ambiguous-timeout receipt reconciliation
- `POST /api/payments/verify` — ownership check, timing-safe HMAC-SHA256 verification using server-stored `razorpayOrderId`, server-to-server `payments.fetch` confirmation (`captured` required), and transactional idempotent subscription activation
- `POST /api/payments/failure` — untrusted client failure logging (never overwrites `AUTHORIZED`/`CAPTURED`/`PAID`) keeping unpaid orders eligible for retry
- `GET /api/payments/history` — strictly user-scoped orders, payments, refund records, pending/refundable balances, and active subscription summary
- `POST /api/webhooks/razorpay` — raw-body HMAC-SHA256 webhook receiver (`express.raw()` mounted before `express.json()` and CSRF) using dedicated `RAZORPAY_WEBHOOK_SECRET`, `x-razorpay-event-id` transactional idempotency, PII stripping, and monotonic handling for `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, and `refund.failed`
- `GET /api/admin/payments` — `ADMIN`-only paginated payment listing (`page`, `limit`, optional `status`) with refund balances and minimal subscriber/order fields
- `POST /api/admin/payments/:paymentId/refunds` — `ADMIN`-only full/partial refund initiation with short `FOR UPDATE` reservation transaction (no open DB transaction during HTTP call), SHA-256 request fingerprint check, `X-Refund-Idempotency` header via Node built-in `fetch` with Basic Auth & bounded timeout, safe ambiguous reconciliation via `GET /payments/:id/refunds`, and monotonic state updates

## Refund Policy & Limitations

- **Demo subscription policy:** Only a **full** `PROCESSED` refund (`refunded_amount_paise === amount_paise`) revokes the subscription (`status = REVOKED`). **Partial** refunds, pending/created refunds, and failed refunds leave the subscription `ACTIVE`.
- **Balance protection:** Refundable balance subtracts `PENDING` (including ambiguous outcomes), `CREATED`, and `PROCESSED` refunds inside a `FOR UPDATE` payment lock. Only confirmed `PROCESSED` refunds increment `payments.refunded_amount_paise` (recomputed via SQL `SUM`).
- **Ambiguous timeouts / `409 Conflict`:** Reservation remains locked (`provider_outcome_unknown = true`). Retrying with the identical `idempotencyKey` and payload triggers safe lookup reconciliation before releasing or issuing another refund.
- **Dashboard-initiated external refunds:** Refunds created outside this API (with no matching local reservation row) are logged as `IGNORED` (`refund_not_found`) because `refunds.initiated_by_id` requires an authorized internal admin user.
- **Deferred:** Live Razorpay Test Mode API key configuration, optional public HTTPS webhook tunnel (`ngrok` or `cloudflared`), and end-to-end live sandbox recording.

## Manual Razorpay Test Mode & Webhook Setup (Before Live Sandbox Testing)

1. Sign in to the [Razorpay Dashboard](https://dashboard.razorpay.com/) and switch to **Test Mode** (never use Live keys).
2. Go to **Account & Settings → API Keys → Generate Test Key**:
   - Put `rzp_test_...` into `backend/.env` (`RAZORPAY_KEY_ID`) **and** `frontend/.env.local` (`NEXT_PUBLIC_RAZORPAY_KEY_ID`).
   - Put the Key Secret into `backend/.env` (`RAZORPAY_KEY_SECRET`) **only** — never expose it in `frontend/`.
3. Go to **Account & Settings → Webhooks → Add New Webhook**:
   - Generate a **separate** random Webhook Secret (must differ from `RAZORPAY_KEY_SECRET`) and save it in `backend/.env` (`RAZORPAY_WEBHOOK_SECRET`).
   - Subscribe to events: `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`.
   - Point the Webhook URL to `https://<your-approved-https-tunnel>/api/webhooks/razorpay` once you approve installing/running a tunnel (`ngrok` or `cloudflared`).
4. *(Optional)* To test the Admin Refunds UI locally, add `SEED_ADMIN_EMAIL`, `SEED_ADMIN_NAME`, and `SEED_ADMIN_PASSWORD` in `backend/.env` and run `npm.cmd run prisma:seed`.
5. Restart backend (`:5004`) and frontend (`:3004`). Test UPI success (`success@razorpay`), failure (`failure@razorpay`), or Visa test card `4100 2800 0000 1007`.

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
