const ORDER_STATUS_RANK = Object.freeze({
  CREATING: 0,
  PROVIDER_UNKNOWN: 1,
  CREATED: 2,
  ATTEMPTED: 3,
  EXPIRED: 3,
  PAID: 4,
  PARTIALLY_REFUNDED: 5,
  REFUNDED: 6,
});

const PAYMENT_STATUS_RANK = Object.freeze({
  CREATED: 1,
  FAILED: 1,
  AUTHORIZED: 2,
  CAPTURED: 3,
  PARTIALLY_REFUNDED: 4,
  REFUNDED: 5,
});

const OPEN_ORDER_STATUSES = Object.freeze([
  'CREATING',
  'PROVIDER_UNKNOWN',
  'CREATED',
  'ATTEMPTED',
]);

const SETTLED_ORDER_STATUSES = Object.freeze([
  'PAID',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

const SETTLED_PAYMENT_STATUSES = Object.freeze([
  'CAPTURED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
]);

function canAdvanceOrderStatus(current, next) {
  if (!current) return true;
  if (SETTLED_ORDER_STATUSES.includes(current) && !SETTLED_ORDER_STATUSES.includes(next)) {
    return false;
  }
  return (ORDER_STATUS_RANK[next] ?? -1) > (ORDER_STATUS_RANK[current] ?? -1);
}

function canAdvancePaymentStatus(current, next) {
  if (!current) return true;
  // Never regress a captured/refunded payment to failed, created, or authorized.
  if (SETTLED_PAYMENT_STATUSES.includes(current) && !SETTLED_PAYMENT_STATUSES.includes(next)) {
    return false;
  }
  // Never overwrite AUTHORIZED with FAILED/CREATED from untrusted client reports.
  if (current === 'AUTHORIZED' && (next === 'FAILED' || next === 'CREATED')) {
    return false;
  }
  return (PAYMENT_STATUS_RANK[next] ?? -1) > (PAYMENT_STATUS_RANK[current] ?? -1);
}

function isRetryEligibleOrder(order) {
  return (
    Boolean(order) &&
    Boolean(order.razorpayOrderId) &&
    (order.status === 'CREATED' || order.status === 'ATTEMPTED')
  );
}

module.exports = {
  ORDER_STATUS_RANK,
  PAYMENT_STATUS_RANK,
  OPEN_ORDER_STATUSES,
  SETTLED_ORDER_STATUSES,
  SETTLED_PAYMENT_STATUSES,
  canAdvanceOrderStatus,
  canAdvancePaymentStatus,
  isRetryEligibleOrder,
};
