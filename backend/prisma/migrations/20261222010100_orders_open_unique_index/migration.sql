-- Phase 2: Prevent duplicate open/in-flight/ambiguous orders per (user_id, plan_id)
-- even under simultaneous concurrent POST /api/orders requests.
CREATE UNIQUE INDEX "orders_one_open_per_user_plan"
  ON "orders" ("user_id", "plan_id")
  WHERE "status" IN ('CREATING', 'PROVIDER_UNKNOWN', 'CREATED', 'ATTEMPTED');
