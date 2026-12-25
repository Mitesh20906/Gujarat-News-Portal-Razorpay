# Gujarat News Portal — Razorpay Payments Integration (Test Mode)

> **Status:** Complete & Submission-Ready (Test Mode verified end-to-end with real Razorpay orders, payment failure/retry, signature verification, real `payment.failed` webhook delivery via `zrok`, and `33/33` automated backend integration tests against PostgreSQL)

Minimal regional Gujarati news portal (**ગુજરાત સમાચાર પોર્ટલ**) demonstrating **one-time** digital subscription payments using **Razorpay Test Mode**, **Express.js 5**, **Next.js 16 (App Router, JS)**, **Tailwind CSS 4**, and **PostgreSQL 17 + Prisma 6**.

## Official Task Deliverables

- **Server-side order creation** (`POST /api/orders`) — prices/currency computed strictly from PostgreSQL, reservation row + partial unique index concurrency guard, stale `CREATING` (> 2 min) safe reconciliation via `PROVIDER_UNKNOWN`, and zero duplicate orders on retry
- **Checkout payment verification** (`POST /api/payments/verify`) — ownership check, timing-safe `HMAC-SHA256` verification using server-stored `razorpayOrderId`, server-to-server `payments.fetch` confirmation (`captured` required), and idempotent transactional subscription activation
- **Verified raw-body webhooks with idempotency** (`POST /api/webhooks/razorpay`) — `express.raw()` mounted before `express.json()` and CSRF, dedicated `RAZORPAY_WEBHOOK_SECRET`, `x-razorpay-event-id` transactional deduplication, PII stripping, monotonic out-of-order safety, and rollback-safe `500` retries for all 7 required events
- **Refund flow & payment history** (`POST /api/admin/payments/:paymentId/refunds`, `GET /api/admin/payments`, `GET /api/payments/history`) — `ADMIN`-only full/partial refunds with `FOR UPDATE` reservation lock, request fingerprinting, `X-Refund-Idempotency` header via Node built-in `fetch` (bounded timeout), ambiguous-outcome reconciliation, and strict user-scoped payment history
- **PostgreSQL integrity** — 7 tables, **10** `ON DELETE RESTRICT` foreign keys (`0` cascades), **10** `CHECK` constraints, **18** unique indexes, partial open-order unique index, and **4** Prisma migrations

## Out of Scope

- Real/live payments (Test Mode `rzp_test_*` keys only; server hard-fails on `rzp_live_*`)
- Recurring billing / Razorpay Subscriptions / autopay
- Full news CMS, live news feeds, comments, or analytics dashboards
- Any changes to `CRM Task-1` or `Fitness Task-2` projects or databases

## Layout & Ports

| Component | Stack | Port |
| --- | --- | --- |
| Frontend | Next.js 16 App Router (JS) + React 19 + Tailwind CSS 4 | `3004` |
| Backend | Node.js + Express 5 (CommonJS) + Prisma 6 + Razorpay SDK + Zod 4 | `5004` |
| Database | PostgreSQL 17 | `5432` |

```text
.
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma                         # 7 tables, enums, ON DELETE RESTRICT FKs
│   │   ├── sql/check_constraints.sql             # Reference copy of CHECK constraints (applied in init migration)
│   │   ├── migrations/                           # 4 applied migrations + migration_lock.toml
│   │   │   ├── 20261222000000_init/
│   │   │   ├── 20261222010000_add_order_pending_statuses/
│   │   │   ├── 20261222010100_orders_open_unique_index/
│   │   │   └── 20261222020000_phase4_refund_idempotency/
│   │   └── seed.js                               # Idempotent plans + optional env-only demo accounts
│   ├── src/
│   │   ├── config/env.js                         # Zod env validation + rzp_live_ guardrail
│   │   ├── lib/                                  # prisma.js, crypto.js, razorpay.js, paymentState.js
│   │   ├── middleware/                           # auth.js (RBAC), csrf.js, errorHandler.js
│   │   ├── routes/                               # health, auth, plans, orders, payments, webhooks, admin
│   │   ├── services/                             # paymentSettlement.js, refundSettlement.js
│   │   ├── app.js
│   │   └── server.js
│   ├── tests/                                    # phase1–phase4 Jest + Supertest integration suites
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
├── docs/
│   └── PHASE_0_PLAN.md                           # Original Phase 0 planning reference
└── README.md
```

## Developer Setup (Windows PowerShell)

PowerShell blocks `npm.ps1` by default on this machine — use `npm.cmd` and `npx.cmd`.

### 1. Provision Isolated PostgreSQL 17 Databases (Admin Required)

Run in `psql -U postgres`, replacing `STRONG_PASSWORD` with a real local password:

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

### 2. Configure Environment Files (Never Commit Secrets)

- Copy `backend/.env.example` → `backend/.env`
- Copy `backend/.env.test.example` → `backend/.env.test`
- Copy `frontend/.env.example` → `frontend/.env.local`
- Generate random secrets locally (do **not** reuse `RAZORPAY_KEY_SECRET` for `RAZORPAY_WEBHOOK_SECRET`):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

- Add your Razorpay **Test Mode** credentials:
  - `backend/.env`: `RAZORPAY_KEY_ID` (`rzp_test_...`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (separate random secret)
  - `frontend/.env.local`: `NEXT_PUBLIC_RAZORPAY_KEY_ID` (same `rzp_test_...` value — **never** put secrets here)
  - *(Optional)* Set `SEED_ADMIN_EMAIL`, `SEED_ADMIN_NAME`, and `SEED_ADMIN_PASSWORD` in `backend/.env` to seed an `ADMIN` account for `/admin/refunds`.

### 3. Install Dependencies, Apply Migrations & Seed

```powershell
cd backend
npm.cmd ci
npx.cmd prisma generate
npx.cmd prisma migrate deploy
npx.cmd run prisma:seed

# Apply migrations to isolated test DB
$env:DATABASE_URL="postgresql://media_payments_app:STRONG_PASSWORD@localhost:5432/media_payments_test?schema=public"
npx.cmd prisma migrate deploy
npx.cmd prisma migrate status

cd ..\frontend
npm.cmd ci
```

The seed script is idempotent and inserts `MONTHLY_PASS` (₹99 / `9900` paise / 30 days) and `ANNUAL_PASS` (₹499 / `49900` paise / 365 days).

### 4. Run Locally

```powershell
# Terminal 1 — Backend API on http://localhost:5004
cd backend
npm.cmd start

# Terminal 2 — Frontend on http://localhost:3004
cd frontend
npm.cmd run build
npm.cmd start
```

Health checks: `http://localhost:5004/api/health` and `http://localhost:5004/api/health/db`.

### 5. Local Webhook Testing with `zrok` (Official Razorpay Recommendation)

Razorpay cannot deliver webhooks to `localhost` and officially **blacklists** common tunneling domains such as `ngrok.io` and `loca.lt` (and in testing, `*.trycloudflare.com` quick tunnels also received zero deliveries from Razorpay). Razorpay's official documentation recommends **`zrok`** for local webhook testing:

1. Install the official **`zrok2`** CLI for Windows (`openziti/zrok` release, verify SHA-256).
2. Create a free account at [myzrok.io](https://myzrok.io/) and enable your environment locally with `zrok2 enable <YOUR_TOKEN>` (never commit or share your token).
3. Run a minimal local webhook-only forwarding proxy (e.g., on `127.0.0.1:5005`) that forwards **only** exact `POST /api/webhooks/razorpay` raw bytes + `Content-Type`, `X-Razorpay-Signature`, and `x-razorpay-event-id` headers to `127.0.0.1:5004`, returning `404` for every other route/method.
4. Expose only that proxy with `zrok2 share public http://127.0.0.1:5005`.
5. In **Razorpay Dashboard → Test Mode → Account & Settings → Webhooks**, configure:
   - **URL:** `https://<your-zrok-share>/api/webhooks/razorpay` (no trailing slash)
   - **Secret:** your local `RAZORPAY_WEBHOOK_SECRET` (distinct from `RAZORPAY_KEY_SECRET`)
   - **Events:** `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`

## Implemented API Endpoints

- `GET /api/health`, `GET /api/health/db` — liveness and PostgreSQL connectivity checks
- `GET /api/auth/csrf`, `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/admin-check` — minimal auth (`scrypt` + signed `HttpOnly` `SameSite=Lax` cookie), double-submit CSRF + `Origin` check, rate limiting, and `USER`/`ADMIN` RBAC
- `GET /api/plans` — active subscription plans (`MONTHLY_PASS`, `ANNUAL_PASS`)
- `POST /api/orders` — server-priced Razorpay order creation with reservation row, partial unique index concurrency guard, idempotency replay, stale `CREATING` (> 2 min) safe reconciliation (`PROVIDER_UNKNOWN` → reconcile or `EXPIRED` only after Razorpay confirms absence)
- `POST /api/payments/verify` — ownership check, timing-safe HMAC-SHA256 verification using server-stored `razorpayOrderId`, server-to-server `payments.fetch` confirmation (`captured` required), and idempotent transactional subscription activation
- `POST /api/payments/failure` — untrusted client failure logging (never overwrites `AUTHORIZED`/`CAPTURED`/`PAID`) keeping unpaid orders eligible for retry
- `GET /api/payments/history` — strictly user-scoped orders, payments, refund records, pending/refundable balances, and active subscription summary
- `POST /api/webhooks/razorpay` — raw-body HMAC-SHA256 webhook receiver (`express.raw()` mounted before `express.json()` and CSRF), dedicated `RAZORPAY_WEBHOOK_SECRET`, `x-razorpay-event-id` idempotency, PII stripping, monotonic state guards for all 7 events, and rollback-safe `500` retries
- `GET /api/admin/payments` — `ADMIN`-only paginated listing (`page`, `limit` ≤ 50, optional `status`) with refund balances
- `POST /api/admin/payments/:paymentId/refunds` — `ADMIN`-only full/partial refund initiation with short `FOR UPDATE` reservation transaction (no DB transaction held open during external HTTP call), request fingerprint check, `X-Refund-Idempotency` via Node built-in `fetch`, bounded timeout, and safe ambiguous reconciliation

## Policy & Limitations

- **Subscription refund policy:** Only a **full** `PROCESSED` refund (`refunded_amount_paise === amount_paise`) revokes the subscription (`status = REVOKED`). Partial, pending, and failed refunds leave the subscription `ACTIVE`.
- **Balance protection:** Available refundable balance subtracts `PENDING` (including ambiguous outcomes), `CREATED`, and `PROCESSED` refunds inside a `FOR UPDATE` lock. Only confirmed `PROCESSED` refunds increment `payments.refunded_amount_paise`.
- **External Dashboard refunds:** Refunds created directly outside this API (no local reservation row) are safely recorded as `IGNORED` (`refund_not_found`) because `refunds.initiated_by_id` requires an authorized internal admin user.
- **Razorpay SDK note:** `razorpay@2.9.9` `payments.refund()` does not forward custom HTTP headers, so refunds use Node 24's built-in `fetch` with Basic Auth and `X-Refund-Idempotency`.

## Verification & Testing Results

```powershell
# Backend integration tests (runs against isolated media_payments_test PostgreSQL DB)
cd backend
npm.cmd test

# Frontend lint & production build
cd ..\frontend
npm.cmd run lint
npm.cmd run build
```

- **Backend Automated Tests:** **4/4 suites, 33/33 passed** (`phase1.test.js` auth/RBAC/CSRF/env guardrails, `phase2.test.js` orders/concurrency/stale `CREATING` recovery/verify/failure/history, `phase3.test.js` raw-body HMAC/idempotency/out-of-order/rollback/reconciliation, `phase4.test.js` refunds/concurrency/fingerprint/`X-Refund-Idempotency`/webhook-before-API race/revocation).
- **Frontend Lint & Build:** ESLint **0 errors, 0 warnings**; Next.js `16.5.3` Turbopack production build passed (`/`, `/auth`, `/history`, `/admin/refunds`).
- **Live Razorpay Test Mode Verification:** Confirmed real `MONTHLY_PASS` (₹99) orders, multi-attempt failure & retry on the same order, `CAPTURED` verification via Razorpay API, `ACTIVE` subscription unlock, and a genuine Razorpay-delivered `payment.failed` webhook through **`zrok`** verified by HMAC signature and persisted as `PROCESSED` in `media_payments_dev.webhook_events`. *(Refund execution against real Razorpay API uses the same verified endpoints; live sandbox refund walkthrough can be run anytime with a seeded `ADMIN` account.)*

## Planning Reference

- Original Phase 0 architectural & design plan: [`docs/PHASE_0_PLAN.md`](docs/PHASE_0_PLAN.md)
