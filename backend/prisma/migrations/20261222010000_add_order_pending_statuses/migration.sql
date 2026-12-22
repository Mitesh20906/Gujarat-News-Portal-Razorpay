-- Phase 2: Support reservation and ambiguous-timeout states during order creation.
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'CREATING';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'PROVIDER_UNKNOWN';

ALTER TABLE "orders"
  ALTER COLUMN "razorpay_order_id" DROP NOT NULL;
