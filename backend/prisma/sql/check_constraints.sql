-- Mandatory PostgreSQL CHECK constraints for Gujarat News Portal payments.
-- Prisma schema DSL does not natively emit CHECK constraints; append these
-- to the generated initial migration SQL before deploying.

ALTER TABLE "plans"
  ADD CONSTRAINT "plans_amount_paise_positive" CHECK ("amount_paise" > 0),
  ADD CONSTRAINT "plans_duration_days_positive" CHECK ("duration_days" > 0),
  ADD CONSTRAINT "plans_currency_inr" CHECK ("currency" = 'INR');

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_amount_paise_positive" CHECK ("amount_paise" > 0),
  ADD CONSTRAINT "orders_currency_inr" CHECK ("currency" = 'INR');

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_amount_paise_positive" CHECK ("amount_paise" > 0),
  ADD CONSTRAINT "payments_refunded_non_negative" CHECK ("refunded_amount_paise" >= 0),
  ADD CONSTRAINT "payments_refunded_lte_amount" CHECK ("refunded_amount_paise" <= "amount_paise"),
  ADD CONSTRAINT "payments_currency_inr" CHECK ("currency" = 'INR');

ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_amount_paise_positive" CHECK ("amount_paise" > 0);
