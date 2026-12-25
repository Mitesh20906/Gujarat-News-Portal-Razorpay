# Phase 0 Planning Document — Gujarat News Portal (Razorpay Payments)

> **Note:** This is the original Phase 0 planning document preserved as an architectural and design reference. For the current final implementation status, API endpoints, database migrations, test results, and developer setup instructions, see [`README.md`](../README.md).

## 1. Environment & Tool Inspection Summary

Inspected workspace: `C:\Users\User\Desktop\Internship Project\Rayzopay Task-3`

| Item | Result | Notes |
| --- | --- | --- |
| Workspace folder | Empty directory | **Spelling mismatch:** folder is `Rayzopay Task-3`, prompt wrote `Razorpay Task-3`. Confirm before `git init` / GitHub push. |
| Sibling projects | `CRM Task-1`, `Fitness Task-2` | Will **never** be modified; databases kept strictly isolated. |
| Node.js | `v24.22.3` | Modern LTS/current runtime. Use CommonJS in backend for clean Jest compatibility. |
| npm / npx | `11.19.1` | `npm.ps1` blocked by PowerShell execution policy; `npm.cmd` / `npx.cmd` work. |
| Git | `2.56.1.windows.1` | Not initialized yet; global `user.name` and `user.email` are unset. |
| PostgreSQL | `17.12` (`postgresql-x64-17`) | Service **Running**, listening on port `5432`. Credentials/DBs not probed yet. |
| Ports `3004` / `5004` | Free | Available for frontend (`3004`) and backend (`5004`). |
| Tunneling / extra CLIs | Not found | `ngrok`, `cloudflared`, `gh`, `docker` not installed. |

---

## 2. Official Requirements & Scope Evaluation

| Requirement | Minimum Implementation | Critical Evaluation |
| --- | --- | --- |
| Real third-party service in test mode | Razorpay Orders, Standard Checkout, Webhooks, Refunds using `rzp_test_*` keys | Verified against current official Razorpay docs (Orders, HMAC-SHA256 verification, raw-body webhooks, `x-razorpay-event-id`, `X-Refund-Idempotency`, test UPI/cards). |
| Server-side order creation | `POST /api/orders` accepts only `planId` (+ optional `idempotencyKey`); reads amount from `plans` table | Never accept `amount`, `currency`, or `durationDays` from client. Reuse unpaid open orders to prevent duplicates. |
| Payment signature verification | `POST /api/payments/verify` computes `HMAC-SHA256(stored_order_id + "|" + payment_id, KEY_SECRET)` | Always use the **server-stored** `razorpay_order_id` and `crypto.timingSafeEqual`. |
| Webhook with idempotency | `POST /api/webhooks/razorpay` uses `express.raw({ type: 'application/json' })` mounted before `express.json()` | Verify `X-Razorpay-Signature` on raw bytes, deduplicate via `x-razorpay-event-id` UNIQUE constraint, apply monotonic state transitions. |
| Refund flow | Admin-only `POST /api/admin/payments/:paymentId/refunds` (full or partial) | Lock payment row (`SELECT ... FOR UPDATE`), cap cumulative pending+processed refunds at `amount_paise`, pass `X-Refund-Idempotency` header. |
| Payment history & access control | `GET /api/payments/history` (own records) and `GET /api/admin/payments` (admin) | Minimal auth is **required** to satisfy *"prevent unauthorized refunds and payment history access"*. Use Node `crypto.scrypt` password hashing + HMAC-signed HTTP-only cookie (`USER` / `ADMIN`). No OAuth, no email verification, no password-reset flow. |
| Gujarati news portal UI | Minimal single-brand portal (**ગુજરાત સમાચાર પોર્ટલ**) | 3 static preview news cards (1 free, 2 locked previews), 2 one-time plans (Monthly ₹99 / Annual ₹499), login/register, payment history + retry button, minimal admin refund screen. Zero CMS, no live feeds, no comments, no recurring billing. |
| PostgreSQL constraints & migrations | Prisma migrations + raw SQL `CHECK` constraints + `ON DELETE RESTRICT` FKs | Prisma schema DSL omits SQL `CHECK` constraints — add them directly in the migration SQL. |

**Skipped / rejected as unnecessary:** Redux/Zustand, React Query, Redis/queues, Docker, Swagger generator, i18n framework, OAuth, recurring billing, CMS tables, analytics dashboards.

---

## 3. Architecture Overview

```mermaid
flowchart LR
    U["Browser (Next.js :3004)"] -->|"API requests + HTTP-only cookie"| API["Express API (:5004)"]
    U -->|"Standard Checkout JS"| RZP["Razorpay Test Mode"]
    API -->|"Orders / Refunds SDK (test keys)"| RZP
    RZP -->|"Signed POST (raw JSON body)"| WH["/api/webhooks/razorpay"]
    WH --> API
    API -->|"Prisma + SQL transactions"| DB[("PostgreSQL 17 (:5432)\nmedia_payments_*")]
```

### Module Boundaries (Minimal)

- **Backend (`backend/`)**
  - `prisma/schema.prisma` + `prisma/migrations/` + `prisma/seed.js` (seeds 2 plans + 1 admin user from env)
  - `src/config/env.js` (Zod-validated env vars; fails fast if missing or if live Razorpay key `rzp_live_` is detected)
  - `src/lib/prisma.js`, `src/lib/razorpay.js`, `src/lib/crypto.js` (`scrypt`, signed cookie token, HMAC + `timingSafeEqual`)
  - `src/middleware/auth.js` (`requireAuth`, `requireAdmin`), `src/middleware/errorHandler.js`
  - `src/routes/`: `health.js`, `auth.js`, `plans.js`, `orders.js`, `payments.js`, `webhooks.js`, `admin.js`
  - `src/services/`: `orderService.js`, `paymentService.js`, `webhookService.js`, `refundService.js`
  - `tests/`: Jest + Supertest suites running against `media_payments_test`
- **Frontend (`frontend/`)**
  - Next.js App Router (JavaScript) + Tailwind CSS on port `3004`
  - Pages: `/` (Gujarati news previews + plans + checkout trigger), `/auth` (login/register), `/history` (user payment history, subscription status, retry failed order), `/admin/refunds` (admin-only refund table & form)
  - Note: Frontend receives only public `NEXT_PUBLIC_RAZORPAY_KEY_ID` (test mode) and `NEXT_PUBLIC_API_URL`. Never exposes secrets.

### Auth Design Decision

- Password hashing: Node built-in `crypto.scrypt` with random 16-byte salt (no native C++ addon issues on Windows/Node 24).
- Session token: HTTP-only, `SameSite=Lax` cookie (`Secure` in production) signed with `SESSION_SECRET` (`HMAC-SHA256`, includes `userId`, `role`, `exp`). Avoids extra auth libraries and extra session table while supporting CSRF-resistant browser flow and clean Supertest cookie testing.
- Demo admin account: seeded from env variables (`ADMIN_EMAIL`, `ADMIN_PASSWORD`) during setup — never hardcoded in source control.
- CORS configured strictly to `FRONTEND_URL` (`http://localhost:3004`) with `credentials: true`.

---

## 4. Database Schema Plan (PostgreSQL + Prisma)

All monetary columns are integer **paise** (`INR`, ₹1 = `100` paise). Financial foreign keys use `ON DELETE RESTRICT`.

| Table | Key Columns & Types | Keys / Constraints / Indexes |
| --- | --- | --- |
| `users` | `id` (UUID PK), `email`, `name`, `password_hash`, `role` (`USER`\|`ADMIN`), `created_at`, `updated_at` | `UNIQUE(email)` |
| `plans` | `id` (UUID PK), `code`, `name_gu`, `name_en`, `description_gu`, `amount_paise` (INT), `currency`, `duration_days` (INT), `is_active` (BOOL), `created_at`, `updated_at` | `UNIQUE(code)`, `CHECK(amount_paise > 0)`, `CHECK(duration_days > 0)`, `CHECK(currency = 'INR')` |
| `orders` | `id` (UUID PK), `user_id` (FK → `users`), `plan_id` (FK → `plans`), `razorpay_order_id`, `receipt`, `idempotency_key` (nullable), `amount_paise` (INT), `currency`, `status` (`CREATED`\|`ATTEMPTED`\|`PAID`\|`PARTIALLY_REFUNDED`\|`REFUNDED`\|`EXPIRED`), `created_at`, `updated_at` | `UNIQUE(razorpay_order_id)`, `UNIQUE(receipt)`, `UNIQUE(idempotency_key)`, `INDEX(user_id, created_at)`, `CHECK(amount_paise > 0)`, `CHECK(currency = 'INR')` |
| `payments` | `id` (UUID PK), `order_id` (FK → `orders`), `user_id` (FK → `users`), `razorpay_payment_id`, `amount_paise` (INT), `refunded_amount_paise` (INT default 0), `currency`, `method` (nullable), `status` (`CREATED`\|`AUTHORIZED`\|`CAPTURED`\|`FAILED`\|`PARTIALLY_REFUNDED`\|`REFUNDED`), `error_code` (nullable), `error_description` (nullable), `signature_verified` (BOOL), `captured_at` (nullable), `created_at`, `updated_at` | `UNIQUE(razorpay_payment_id)`, `INDEX(order_id)`, `INDEX(user_id, created_at)`, `CHECK(amount_paise > 0)`, `CHECK(refunded_amount_paise >= 0)`, `CHECK(refunded_amount_paise <= amount_paise)`, `CHECK(currency = 'INR')` |
| `subscriptions` | `id` (UUID PK), `user_id` (FK → `users`), `plan_id` (FK → `plans`), `order_id` (FK → `orders`), `status` (`ACTIVE`\|`REVOKED`\|`EXPIRED`), `starts_at`, `expires_at`, `revoked_at` (nullable), `created_at`, `updated_at` | `UNIQUE(order_id)` (guarantees one subscription per paid order even across verify + webhook race), `INDEX(user_id, status, expires_at)` |
| `refunds` | `id` (UUID PK), `payment_id` (FK → `payments`), `order_id` (FK → `orders`), `initiated_by_id` (FK → `users`), `razorpay_refund_id` (nullable while pending), `idempotency_key`, `amount_paise` (INT), `speed` (`normal`\|`optimum`), `status` (`PENDING`\|`CREATED`\|`PROCESSED`\|`FAILED`), `reason` (nullable), `error_message` (nullable), `processed_at` (nullable), `created_at`, `updated_at` | `UNIQUE(razorpay_refund_id)`, `UNIQUE(idempotency_key)`, `INDEX(payment_id)`, `CHECK(amount_paise > 0)` |
| `webhook_events` | `id` (UUID PK), `event_id`, `event_type`, `payload_sha256`, `payload_json` (JSONB), `status` (`RECEIVED`\|`PROCESSED`\|`IGNORED`\|`FAILED`), `error_message` (nullable), `processed_at` (nullable), `created_at` | `UNIQUE(event_id)`, `INDEX(event_type, created_at)` |

> **Note:** Prisma migrations will include an explicit raw SQL section for all `CHECK` constraints so PostgreSQL enforces invariants even outside application code.

---

## 5. Payment, Webhook & Refund Lifecycle

### State Machines (Monotonic — Never Regress on Out-of-Order Events)

- **Order status:** `CREATED` → `ATTEMPTED` → `PAID` → `PARTIALLY_REFUNDED` → `REFUNDED` (a `FAILED` payment attempt keeps order at `ATTEMPTED` so user can retry using the same `razorpay_order_id`).
- **Payment status:** `CREATED` → `AUTHORIZED` → `CAPTURED` → `PARTIALLY_REFUNDED` → `REFUNDED`; `FAILED` only applies from `CREATED`/`AUTHORIZED` and **never** overwrites `CAPTURED` or refunded states.
- **Refund status:** `PENDING` → `CREATED` → `PROCESSED` (or `FAILED`). `PROCESSED` is terminal and never reverts.
- **Subscription activation:** Idempotent upsert keyed by `order_id` (`UNIQUE`). Whichever arrives first (`POST /api/payments/verify`, `payment.captured`, or `order.paid`) creates the single `ACTIVE` subscription; later signals are no-ops.
- **Subscription on refund:** A **full** `PROCESSED` refund (`refunded_amount_paise === amount_paise`) marks the subscription `REVOKED` (`revoked_at = now()`). A **partial** refund keeps the subscription `ACTIVE`.

### Handled Razorpay Webhook Events

| Event | Action |
| --- | --- |
| `payment.authorized` | Upsert payment as `AUTHORIZED`, order as `ATTEMPTED` (if lower rank). |
| `payment.captured` | Upsert payment as `CAPTURED`, order as `PAID`, upsert `ACTIVE` subscription for `order_id`. |
| `order.paid` | Ensure order is `PAID`, payment `CAPTURED` (if present in payload), upsert `ACTIVE` subscription. |
| `payment.failed` | Upsert payment as `FAILED` with error code/description; keep order `ATTEMPTED` for retry (never regress `PAID`). |
| `refund.created` | Upsert refund row (match by `razorpay_refund_id` or `notes.local_refund_id`) as `CREATED`. |
| `refund.processed` | Mark refund `PROCESSED`, recompute `payments.refunded_amount_paise` from all `PROCESSED` refunds, update payment/order to `PARTIALLY_REFUNDED`/`REFUNDED`; revoke subscription if full refund. |
| `refund.failed` | Mark refund `FAILED` with reason; do **not** add to `refunded_amount_paise` (releases reserved amount). |
| Any other event | Log in `webhook_events` as `IGNORED` and return `200 OK`. |

### Webhook Processing Flow & Out-of-Order Safety

1. Mount `express.raw({ type: 'application/json', limit: '1mb' })` on `POST /api/webhooks/razorpay` **before** `express.json()`.
2. Validate `X-Razorpay-Signature` header via `HMAC-SHA256(rawBodyBuffer, RAZORPAY_WEBHOOK_SECRET)` using `crypto.timingSafeEqual`. Missing/invalid → `401 Unauthorized` (do not process).
3. Require `x-razorpay-event-id` header (reject missing with `400`).
4. Check/insert `webhook_events(event_id)` in a transaction:
   - Duplicate `event_id` with `status IN ('PROCESSED', 'IGNORED')` → return `200 OK { status: 'duplicate' }`.
   - New event → apply monotonic state update + mark `PROCESSED` (or `IGNORED`) atomically inside the same DB transaction.
5. Return `200 OK` quickly (Razorpay treats non-`2xx` or >5s timeout as failure and retries exponentially for up to 24h).
6. If a `refund.*` event arrives before the corresponding `payments` row exists (rare race), throw to roll back and return `500` so Razorpay retries after `payment.captured` lands.

### Safe Failure & Retry Flows

- **Order creation retry:** Client may send `idempotencyKey` (UUID). Backend also checks for an existing `CREATED`/`ATTEMPTED` order for `(user_id, plan_id)` with matching amount so repeated clicks reuse the same `razorpay_order_id`.
- **Payment failure retry:** Failed attempt records `FAILED` in `payments`, leaves `orders.status = 'ATTEMPTED'`. User clicks **Retry Payment** on `/history`, reopening Razorpay Standard Checkout with the **same `razorpay_order_id`**.
- **Refund retry:** Backend inserts `PENDING` refund with unique `idempotency_key` inside a `SELECT ... FOR UPDATE` transaction verifying `amountPaise <= (payment.amount_paise - sum(PENDING + CREATED + PROCESSED refunds))`, then calls Razorpay Refunds API with header `X-Refund-Idempotency: <idempotency_key>`.
  - Definitive 4xx from Razorpay → mark local refund `FAILED`.
  - Timeout / 5xx → leave local refund `PENDING` so a retry with the same `idempotency_key` (or webhook reconciliation) resolves it without double-refunding.

> **Implementation note for Phase 1:** Inspect the installed `razorpay` npm package source/types to confirm whether `razorpay.payments.refund()` forwards custom headers (`X-Refund-Idempotency`). If it does not, send the refund request via Node 24's built-in `fetch` using Basic Auth (`key_id:key_secret`) + `X-Refund-Idempotency` header (still zero extra libraries).

---

## 6. Planned API Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Public | Health + DB connectivity check |
| `POST` | `/api/auth/register` | Public | Register subscriber (`USER` role only) |
| `POST` | `/api/auth/login` | Public | Login, set signed HTTP-only cookie |
| `POST` | `/api/auth/logout` | Public | Clear session cookie |
| `GET` | `/api/auth/me` | `USER`\|`ADMIN` | Current user + active subscription summary |
| `GET` | `/api/plans` | Public | List active one-time plans (INR & paise) |
| `POST` | `/api/orders` | `USER`\|`ADMIN` | Create or reuse server-priced Razorpay order (`{ planId, idempotencyKey? }`) |
| `POST` | `/api/payments/verify` | `USER`\|`ADMIN` | Verify checkout signature (timing-safe) using server-stored `razorpay_order_id`; idempotent activation |
| `POST` | `/api/payments/failure` | `USER`\|`ADMIN` | Record client-reported failure metadata on an owned order (never marks `PAID`, never overwrites `CAPTURED`) |
| `GET` | `/api/payments/history` | `USER`\|`ADMIN` | Current user's own orders, attempts, refunds & retryable orders |
| `POST` | `/api/webhooks/razorpay` | HMAC Raw Body | Signed Razorpay webhook receiver (`express.raw`) |
| `GET` | `/api/admin/payments` | `ADMIN` | List captured/refunded payments for refund management |
| `POST` | `/api/admin/payments/:paymentId/refunds` | `ADMIN` | Initiate idempotent full/partial refund (`{ amountPaise?, speed?, reason?, idempotencyKey? }`) |

---

## 7. Security Controls Checklist

- **Test-mode guardrail:** Server refuses to start if `RAZORPAY_KEY_ID` starts with `rzp_live_` or fails `^rzp_test_` validation.
- **No secret leakage:** `.env` files ignored by Git; provide `.env.example` with placeholders only; never log secrets, auth cookies, or full card/PII details.
- **Server-side pricing:** `orders.amount_paise` strictly copied from `plans` table inside backend.
- **Signature security:** `crypto.timingSafeEqual` (after length check) for both checkout signature verification and webhook raw-body HMAC verification.
- **Webhook integrity:** Raw body preserved on `/api/webhooks/razorpay` before `express.json()`; reject missing/bad signatures before touching business tables.
- **Authorization:** Every user-scoped route filters by `req.user.id` (prevents IDOR); refund and global payment endpoints strictly require `ADMIN` role (`403` for `USER`).
- **Validation & hardening:** Zod validation on all inputs and env vars; parameterized Prisma queries; strict CORS (`FRONTEND_URL`); basic `helmet` headers; simple rate limiting on auth/order endpoints (or `express-rate-limit`).
- **Refund concurrency guard:** PostgreSQL row lock (`FOR UPDATE`) + `CHECK(refunded_amount_paise <= amount_paise)` + `X-Refund-Idempotency`.

---

## 8. Sandbox Testing Plan & Acceptance Criteria

### Automated Tests (Jest + Supertest on `media_payments_test`)

1. **Auth & RBAC:** Registration cannot self-assign `ADMIN`; unauthenticated requests get `401`; `USER` calling admin endpoints gets `403`; user A cannot view or verify user B's orders.
2. **Server-side Order Creation:** Extra client `amount` field ignored/rejected; amount matches DB plan; duplicate request with same `idempotencyKey` or open unpaid order reuses `razorpay_order_id`.
3. **Signature Verification:** Valid HMAC activates subscription once; tampered `payment_id`/`signature` returns `400`; repeated valid verify is idempotent; verifying with wrong order owner returns `403`/`404`.
4. **Webhook Security & Idempotency:** Invalid/missing signature returns `401`; whitespace/key-reordered JSON fails verification against original signature; duplicate `x-razorpay-event-id` returns `200` with no duplicate side effects; out-of-order `payment.failed` after `payment.captured` does **not** regress state; `order.paid` + `payment.captured` create exactly one subscription.
5. **Refund Flow:** Non-admin returns `403`; refund on `FAILED`/`CREATED` payment returns `400`; partial refund + second partial refund within cap succeeds; refund exceeding remaining amount returns `400`; concurrent refund requests respect row lock so total never exceeds captured amount; `refund.processed` updates refunded total & revokes subscription only on full refund; `refund.failed` releases reserved amount.

### Live Sandbox Manual Verification (for final recording)

1. Test UPI success: `success@razorpay` → order `PAID`, subscription `ACTIVE`, webhook received & logged.
2. Test UPI failure & retry: `failure@razorpay` → attempt `FAILED`, order stays `ATTEMPTED`, retry with same `razorpay_order_id` succeeds using `success@razorpay`.
3. Test Card success/failure: Visa test card `4100 2800 0000 1007`, random CVV & future expiry (OTP 4–10 digits = success, ≤3 digits = failure; or mock bank page buttons).
4. Test duplicate webhook replay (same `x-razorpay-event-id` and raw payload) → `200 duplicate`, DB unchanged.
5. Test Admin partial refund (e.g., ₹49 on ₹99 plan) → subscription stays `ACTIVE`, remaining refundable = ₹50; attempt ₹60 refund → rejected; final ₹50 refund → `REFUNDED`, subscription `REVOKED`.

### Acceptance Criteria

- All automated tests pass against `media_payments_test` with zero modifications to Task-1 / Task-2.
- Clean Prisma migrations apply from scratch onto empty `media_payments_dev` and `media_payments_test` (including raw SQL `CHECK` constraints).
- End-to-end Razorpay test-mode checkout, signature verification, failure + retry, raw-body webhook (with idempotency), partial + full refund, and payment history demonstrated and recorded.
- Concise setup README lets another developer clone, configure `.env`, migrate DB, run tests, and replay sandbox flows.

---

## 9. Blockers & Required Manual Setup

| # | Item | Blocks Phase 1? | Action Needed |
| --- | --- | --- | --- |
| 1 | **Workspace folder spelling** (`Rayzopay Task-3` vs `Razorpay Task-3`) | No (confirm before `git init`) | Confirm whether to keep `Rayzopay Task-3` or rename folder to `Razorpay Task-3`. |
| 2 | **PostgreSQL credentials / DBs** | Yes (before migrations) | Confirm Postgres role/credentials (service is running on port `5432`) and whether to create `media_payments_dev`, `media_payments_test`, and `media_payments_shadow` in Phase 1. |
| 3 | **Razorpay Test Mode keys** | No for coding/tests; **Yes** for live sandbox | Generate `rzp_test_*` Key ID, Key Secret, and Webhook Secret in Razorpay Dashboard (Test Mode) and place locally in `backend/.env` and `frontend/.env.local`. Never paste secrets in chat or commit them. |
| 4 | **HTTPS webhook tunnel** (`ngrok` or `cloudflared`) | No for unit tests; **Yes** for live webhook recording | Install `ngrok` or `cloudflared` so Razorpay can deliver webhooks to `http://localhost:5004/api/webhooks/razorpay` during sandbox testing/recording. |
| 5 | **Git identity & GitHub repo** | No for coding; **Yes** for submission | Set `git config --global user.name` and `user.email`, and create the GitHub repository when ready to push. |
| 6 | **PowerShell `npm.ps1` policy** | No | Use `npm.cmd` / `npx.cmd` in scripts/docs (no system policy change required). |

---

## 10. Proposed Phased Implementation Plan

- **Phase 1 — Foundation & Database:** `.gitignore`, `.env.example`, backend Express skeleton, Zod env validation, Prisma schema + initial migration (with raw SQL `CHECK` constraints) + seed script (2 plans + admin).
- **Phase 2 — Core Payment & Auth Backend:** Auth (scrypt + signed HTTP-only cookie), server-side order creation/reuse, checkout signature verification, failure logging, payment history API.
- **Phase 3 — Webhooks, Refunds & Automated Tests:** Raw-body webhook receiver + idempotency + monotonic state machine, admin refunds API (`FOR UPDATE` + `X-Refund-Idempotency`), Jest + Supertest integration tests.
- **Phase 4 — Minimal Gujarati News Portal Frontend:** Next.js App Router (JS) + Tailwind CSS on port `3004` (home/previews/plans, Razorpay Checkout modal, auth, history + retry, admin refund view).
- **Phase 5 — Sandbox E2E, Final Docs & Submission Prep:** Live Razorpay test-mode verification via tunnel, developer setup guide polish, GitHub push readiness, sandbox flow recording checklist.
