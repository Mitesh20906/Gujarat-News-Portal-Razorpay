const {
  SETTLED_ORDER_STATUSES,
  SETTLED_PAYMENT_STATUSES,
  canAdvanceOrderStatus,
  canAdvancePaymentStatus,
  isRetryEligibleOrder,
} = require('../lib/paymentState');

function sanitizeMethod(method) {
  if (typeof method !== 'string' || !method) return null;
  const allowed = ['card', 'upi', 'netbanking', 'wallet', 'emi', 'paylater'];
  return allowed.includes(method.toLowerCase()) ? method.toLowerCase() : 'other';
}

function addDays(baseDate, days) {
  return new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
}

function truncate(value, maxLen) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return str ? str.slice(0, maxLen) : null;
}

async function lockOrder(tx, orderId) {
  const rows = await tx.$queryRaw`
    SELECT id, user_id, plan_id, razorpay_order_id, receipt, amount_paise, currency, status
    FROM orders
    WHERE id = ${orderId}::uuid
    FOR UPDATE
  `;
  return rows[0] || null;
}

/**
 * Shared transactional & idempotent captured-payment settlement.
 * Used by BOTH POST /api/payments/verify and Razorpay webhooks
 * (payment.captured, order.paid) so concurrent delivery can never
 * create duplicate subscriptions or regress refunded states.
 */
async function settleCapturedPayment(
  tx,
  {
    orderId,
    expectedUserId = null,
    planDurationDays,
    razorpayOrderId = null,
    razorpayPaymentId,
    method = null,
    signatureVerified = false,
    capturedAt = new Date(),
  }
) {
  const lockedOrder = await lockOrder(tx, orderId);
  if (!lockedOrder || (expectedUserId && lockedOrder.user_id !== expectedUserId)) {
    return { notFound: true };
  }

  const existingPayment = await tx.payment.findUnique({
    where: { razorpayPaymentId },
  });
  if (existingPayment && existingPayment.orderId !== lockedOrder.id) {
    return { paymentConflict: true };
  }

  const safeMethod = sanitizeMethod(method);
  let payment;
  if (!existingPayment) {
    payment = await tx.payment.create({
      data: {
        orderId: lockedOrder.id,
        userId: lockedOrder.user_id,
        razorpayPaymentId,
        amountPaise: lockedOrder.amount_paise,
        currency: lockedOrder.currency,
        method: safeMethod,
        status: 'CAPTURED',
        signatureVerified: Boolean(signatureVerified),
        capturedAt,
      },
    });
  } else {
    const nextStatus = canAdvancePaymentStatus(existingPayment.status, 'CAPTURED')
      ? 'CAPTURED'
      : existingPayment.status;
    payment = await tx.payment.update({
      where: { id: existingPayment.id },
      data: {
        status: nextStatus,
        method: safeMethod || existingPayment.method,
        signatureVerified: existingPayment.signatureVerified || Boolean(signatureVerified),
        capturedAt: existingPayment.capturedAt || capturedAt,
        errorCode: nextStatus === 'CAPTURED' ? null : existingPayment.errorCode,
        errorDescription: nextStatus === 'CAPTURED' ? null : existingPayment.errorDescription,
      },
    });
  }

  const nextOrderStatus = canAdvanceOrderStatus(lockedOrder.status, 'PAID')
    ? 'PAID'
    : lockedOrder.status;

  const orderUpdateData = { status: nextOrderStatus };
  if (!lockedOrder.razorpay_order_id && razorpayOrderId) {
    orderUpdateData.razorpayOrderId = razorpayOrderId;
  }

  const updatedOrder = await tx.order.update({
    where: { id: lockedOrder.id },
    data: orderUpdateData,
  });

  const existingSub = await tx.subscription.findUnique({
    where: { orderId: lockedOrder.id },
  });

  let subscription = existingSub;
  const alreadyProcessed = Boolean(existingSub);
  if (!existingSub) {
    const startsAt = new Date();
    subscription = await tx.subscription.create({
      data: {
        userId: lockedOrder.user_id,
        planId: lockedOrder.plan_id,
        orderId: lockedOrder.id,
        status: 'ACTIVE',
        startsAt,
        expiresAt: addDays(startsAt, planDurationDays),
      },
    });
  }

  return {
    alreadyProcessed,
    order: updatedOrder,
    payment,
    subscription,
  };
}

/**
 * Shared monotonic handler for authorized (NOT captured) payments.
 * Never activates a subscription.
 */
async function recordAuthorizedPayment(
  tx,
  {
    orderId,
    expectedUserId = null,
    razorpayOrderId = null,
    razorpayPaymentId,
    method = null,
    signatureVerified = false,
  }
) {
  const lockedOrder = await lockOrder(tx, orderId);
  if (!lockedOrder || (expectedUserId && lockedOrder.user_id !== expectedUserId)) {
    return { notFound: true };
  }

  const existingPayment = await tx.payment.findUnique({
    where: { razorpayPaymentId },
  });
  if (existingPayment && existingPayment.orderId !== lockedOrder.id) {
    return { paymentConflict: true };
  }

  const safeMethod = sanitizeMethod(method);
  let payment;
  if (!existingPayment) {
    payment = await tx.payment.create({
      data: {
        orderId: lockedOrder.id,
        userId: lockedOrder.user_id,
        razorpayPaymentId,
        amountPaise: lockedOrder.amount_paise,
        currency: lockedOrder.currency,
        method: safeMethod,
        status: 'AUTHORIZED',
        signatureVerified: Boolean(signatureVerified),
      },
    });
  } else {
    const nextStatus = canAdvancePaymentStatus(existingPayment.status, 'AUTHORIZED')
      ? 'AUTHORIZED'
      : existingPayment.status;
    payment = await tx.payment.update({
      where: { id: existingPayment.id },
      data: {
        status: nextStatus,
        method: safeMethod || existingPayment.method,
        signatureVerified: existingPayment.signatureVerified || Boolean(signatureVerified),
      },
    });
  }

  const nextOrderStatus = canAdvanceOrderStatus(lockedOrder.status, 'ATTEMPTED')
    ? 'ATTEMPTED'
    : lockedOrder.status;

  const orderUpdateData = { status: nextOrderStatus };
  if (!lockedOrder.razorpay_order_id && razorpayOrderId) {
    orderUpdateData.razorpayOrderId = razorpayOrderId;
  }

  const updatedOrder = await tx.order.update({
    where: { id: lockedOrder.id },
    data: orderUpdateData,
  });

  return {
    order: updatedOrder,
    payment,
    alreadyCaptured: SETTLED_PAYMENT_STATUSES.includes(payment.status),
  };
}

/**
 * Shared monotonic handler for failed payments.
 * Never overwrites AUTHORIZED, CAPTURED, PAID, or refunded states.
 */
async function recordFailedPayment(
  tx,
  {
    orderId,
    expectedUserId = null,
    razorpayOrderId = null,
    razorpayPaymentId = null,
    method = null,
    errorCode = null,
    errorDescription = null,
    signatureVerified = false,
  }
) {
  const lockedOrder = await lockOrder(tx, orderId);
  if (!lockedOrder || (expectedUserId && lockedOrder.user_id !== expectedUserId)) {
    return { notFound: true };
  }

  if (SETTLED_ORDER_STATUSES.includes(lockedOrder.status)) {
    return {
      recorded: false,
      reason: 'order_already_settled',
      orderId: lockedOrder.id,
      orderStatus: lockedOrder.status,
      retryEligible: false,
    };
  }

  const safeMethod = sanitizeMethod(method);
  const safeCode = truncate(errorCode, 64);
  const safeDesc = truncate(errorDescription, 250);

  if (razorpayPaymentId) {
    const existingPayment = await tx.payment.findUnique({
      where: { razorpayPaymentId },
    });
    if (existingPayment && existingPayment.orderId !== lockedOrder.id) {
      return { paymentConflict: true };
    }
    if (
      existingPayment &&
      (SETTLED_PAYMENT_STATUSES.includes(existingPayment.status) ||
        existingPayment.status === 'AUTHORIZED')
    ) {
      return {
        recorded: false,
        reason: 'payment_already_progressed',
        orderId: lockedOrder.id,
        orderStatus: lockedOrder.status,
        retryEligible: false,
      };
    }

    if (!existingPayment) {
      await tx.payment.create({
        data: {
          orderId: lockedOrder.id,
          userId: lockedOrder.user_id,
          razorpayPaymentId,
          amountPaise: lockedOrder.amount_paise,
          currency: lockedOrder.currency,
          method: safeMethod,
          status: 'FAILED',
          errorCode: safeCode,
          errorDescription: safeDesc,
          signatureVerified: Boolean(signatureVerified),
        },
      });
    } else {
      await tx.payment.update({
        where: { id: existingPayment.id },
        data: {
          method: safeMethod || existingPayment.method,
          errorCode: safeCode || existingPayment.errorCode,
          errorDescription: safeDesc || existingPayment.errorDescription,
          signatureVerified: existingPayment.signatureVerified || Boolean(signatureVerified),
        },
      });
    }
  }

  let nextStatus = lockedOrder.status;
  const orderUpdateData = {};
  if (canAdvanceOrderStatus(lockedOrder.status, 'ATTEMPTED')) {
    orderUpdateData.status = 'ATTEMPTED';
    nextStatus = 'ATTEMPTED';
  }
  if (!lockedOrder.razorpay_order_id && razorpayOrderId) {
    orderUpdateData.razorpayOrderId = razorpayOrderId;
  }

  if (Object.keys(orderUpdateData).length > 0) {
    await tx.order.update({
      where: { id: lockedOrder.id },
      data: orderUpdateData,
    });
  }

  const effectiveRzpOrderId = lockedOrder.razorpay_order_id || razorpayOrderId;
  return {
    recorded: true,
    orderId: lockedOrder.id,
    orderStatus: nextStatus,
    razorpayOrderId: effectiveRzpOrderId,
    retryEligible: isRetryEligibleOrder({
      razorpayOrderId: effectiveRzpOrderId,
      status: nextStatus,
    }),
  };
}

module.exports = {
  sanitizeMethod,
  settleCapturedPayment,
  recordAuthorizedPayment,
  recordFailedPayment,
};
