-- Phase 4: Store request fingerprint for strict idempotency payload checks
-- and track ambiguous provider refund outcomes without releasing reservations.
ALTER TABLE "refunds"
  ADD COLUMN "request_fingerprint" TEXT NOT NULL,
  ADD COLUMN "provider_outcome_unknown" BOOLEAN NOT NULL DEFAULT false;
