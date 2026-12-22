const crypto = require('node:crypto');

const REFUND_STATUS_RANK = Object.freeze({
  PENDING: 0,
  CREATED: 1,
  PROCESSED: 2,
  FAILED: 2,
});

const ACTIVE_RESERVATION_STATUSES = Object.freeze(['PENDING', 'CREATED', 'PROCESSED']);

function canAdvanceRefundStatus(current, next) {
  if (!current) return true;
  // Terminal states never regress.
  if (current === 'PROCESSED' || current === 'FAILED') {
    return false;
  }
  return (REFUND_STATUS_RANK[next] ?? -1) > (REFUND_STATUS_RANK[current] ?? -1);
}

function computeRefundFingerprint({ paymentId, requestedAmountPaise, speed, reason }) {
  const canonical = JSON.stringify({
    paymentId,
    amountPaise: requestedAmountPaise === undefined ? 'FULL_REMAINING' : requestedAmountPaise,
    speed: speed || 'normal',
    reason: reason ? reason.trim() : '',
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function computeRefundTotals(refunds, paymentAmountPaise) {
  let processedPaise = 0;
  let pendingPaise = 0;
  for (const r of refunds || []) {
    if (r.status === 'PROCESSED') {
      processedPaise += r.amountPaise;
    } else if (r.status === 'PENDING' || r.status === 'CREATED') {
      pendingPaise += r.amountPaise;
    }
  }
  const reservedPaise = processedPaise + pendingPaise;
  const remainingPaise = Math.max(0, paymentAmountPaise - reservedPaise);
  return {
    processedPaise,
    pendingPaise,
    reservedPaise,
    remainingPaise,
  };
}

async function lockPayment(tx, paymentId) {
  const rows = await tx.$queryRaw`
    SELECT id, order_id, user_id, razorpay_payment_id, amount_paise, refunded_amount_paise, currency, status
    FROM payments
    WHERE id = ${paymentId}::uuid
    FOR UPDATE
  `;
  return rows[0] || null;
}

/**
 * Shared transactional refund state transition used by BOTH the Refund API
 * response handler (TX #2 / reconciliation) and Razorpay refund webhooks.
 *
 * Recomputes payments.refunded_amount_paise strictly from SUM of PROCESSED
 * refunds inside a FOR UPDATE lock on the payment row, preventing double
 * counting under duplicates or races. Revokes subscription ONLY on a full
 * PROCESSED refund; partial refunds leave subscription ACTIVE.
 */
async function applyRefundUpdate(
  tx,
  {
    refundId,
    paymentId,
    razorpayRefundId = null,
    targetStatus,
    errorMessage = null,
    processedAt = null,
    clearUnknown = true,
  }
) {
  const lockedPayment = await lockPayment(tx, paymentId);
  if (!lockedPayment) {
    return { notFound: true };
  }

  const existingRefund = await tx.refund.findUnique({
    where: { id: refundId },
  });
  if (!existingRefund || existingRefund.paymentId !== lockedPayment.id) {
    return { notFound: true };
  }

  const nextStatus = canAdvanceRefundStatus(existingRefund.status, targetStatus)
    ? targetStatus
    : existingRefund.status;

  const updateData = {
    status: nextStatus,
  };

  if (razorpayRefundId && !existingRefund.razorpayRefundId) {
    updateData.razorpayRefundId = razorpayRefundId;
  }

  if (clearUnknown) {
    updateData.providerOutcomeUnknown = false;
  }

  if (nextStatus === 'PROCESSED') {
    updateData.processedAt = existingRefund.processedAt || processedAt || new Date();
    updateData.errorMessage = null;
  } else if (nextStatus === 'FAILED') {
    updateData.errorMessage = errorMessage
      ? String(errorMessage).slice(0, 250)
      : existingRefund.errorMessage || 'Refund failed';
  }

  const updatedRefund = await tx.refund.update({
    where: { id: existingRefund.id },
    data: updateData,
  });

  // Recompute total strictly from confirmed PROCESSED refunds.
  const agg = await tx.refund.aggregate({
    where: { paymentId: lockedPayment.id, status: 'PROCESSED' },
    _sum: { amountPaise: true },
  });
  const processedTotal = agg._sum.amountPaise || 0;

  let nextPaymentStatus = lockedPayment.status;
  let nextOrderStatus = null;
  let subscriptionRevoked = false;

  if (processedTotal >= lockedPayment.amount_paise) {
    nextPaymentStatus = 'REFUNDED';
    nextOrderStatus = 'REFUNDED';
  } else if (processedTotal > 0) {
    nextPaymentStatus = 'PARTIALLY_REFUNDED';
    nextOrderStatus = 'PARTIALLY_REFUNDED';
  }

  const updatedPayment = await tx.payment.update({
    where: { id: lockedPayment.id },
    data: {
      refundedAmountPaise: processedTotal,
      status: nextPaymentStatus,
    },
  });

  if (nextOrderStatus) {
    await tx.order.update({
      where: { id: lockedPayment.order_id },
      data: { status: nextOrderStatus },
    });
  }

  // Policy: revoke subscription ONLY after a full PROCESSED refund.
  if (processedTotal >= lockedPayment.amount_paise) {
    const rev = await tx.subscription.updateMany({
      where: { orderId: lockedPayment.order_id, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    subscriptionRevoked = rev.count > 0;
  }

  return {
    refund: updatedRefund,
    payment: updatedPayment,
    processedTotal,
    subscriptionRevoked,
    statusChanged: nextStatus !== existingRefund.status,
  };
}

function mapProviderRefundStatus(providerStatus) {
  const s = String(providerStatus || '').toLowerCase();
  if (s === 'processed') return 'PROCESSED';
  if (s === 'failed') return 'FAILED';
  return 'CREATED';
}

module.exports = {
  REFUND_STATUS_RANK,
  ACTIVE_RESERVATION_STATUSES,
  canAdvanceRefundStatus,
  computeRefundFingerprint,
  computeRefundTotals,
  lockPayment,
  applyRefundUpdate,
  mapProviderRefundStatus,
};
