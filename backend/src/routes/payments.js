const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { safeEqualStrings } = require('../lib/crypto');
const { verifyCheckoutSignature, withTimeout } = require('../lib/razorpay');
const { isRetryEligibleOrder } = require('../lib/paymentState');
const { computeRefundTotals } = require('../services/refundSettlement');
const {
  settleCapturedPayment,
  recordAuthorizedPayment,
  recordFailedPayment,
} = require('../services/paymentSettlement');

const verifyPaymentSchema = z
  .object({
    orderId: z.string().uuid('Valid orderId UUID is required'),
    razorpayOrderId: z.string().trim().min(6).max(64),
    razorpayPaymentId: z.string().trim().min(6).max(64),
    razorpaySignature: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, 'Signature must be a 64-character hex digest'),
  })
  .strict();

const failureReportSchema = z
  .object({
    orderId: z.string().uuid('Valid orderId UUID is required'),
    razorpayPaymentId: z.string().trim().min(6).max(64).optional(),
    errorCode: z.string().trim().max(64).optional(),
    errorDescription: z.string().trim().max(250).optional(),
  })
  .strict();

function createPaymentsRouter({
  prisma,
  env,
  authMiddleware,
  getRazorpayClient,
  paymentRateLimitMax = 30,
}) {
  const router = express.Router();

  const paymentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: paymentRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many payment requests. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  // POST /api/payments/verify
  // Never activates a subscription on signature alone; always fetches from Razorpay
  // and confirms order_id, amount, currency, and status === 'captured'.
  router.post('/verify', authMiddleware.requireAuth, paymentLimiter, async (req, res) => {
    const parsed = verifyPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || 'body',
          message: i.message,
        })),
      });
    }

    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = parsed.data;
    const userId = req.user.id;

    const order = await prisma.order.findFirst({
      where: { id: orderId, userId },
      include: { plan: true },
    });
    if (!order) {
      return res.status(404).json({
        error: 'Order not found.',
        code: 'ORDER_NOT_FOUND',
      });
    }

    if (!order.razorpayOrderId) {
      return res.status(409).json({
        error: 'Order is not ready for payment verification.',
        code: 'ORDER_NOT_READY',
      });
    }

    if (!safeEqualStrings(order.razorpayOrderId, razorpayOrderId)) {
      return res.status(400).json({
        error: 'Order identifier mismatch.',
        code: 'ORDER_ID_MISMATCH',
      });
    }

    let razorpay;
    try {
      razorpay = getRazorpayClient();
    } catch {
      return res.status(503).json({
        error: 'Payment gateway is not configured in test mode.',
        code: 'PAYMENTS_NOT_CONFIGURED',
      });
    }

    const signatureValid = verifyCheckoutSignature({
      orderId: order.razorpayOrderId,
      paymentId: razorpayPaymentId,
      signature: razorpaySignature,
      keySecret: env.RAZORPAY_KEY_SECRET,
    });

    if (!signatureValid) {
      return res.status(400).json({
        error: 'Invalid payment signature.',
        code: 'INVALID_SIGNATURE',
      });
    }

    let rzpPayment;
    try {
      rzpPayment = await withTimeout(
        razorpay.payments.fetch(razorpayPaymentId),
        10000
      );
    } catch {
      return res.status(503).json({
        error: 'Unable to confirm payment status with payment provider. Please retry.',
        code: 'PROVIDER_UNAVAILABLE',
      });
    }

    if (
      !rzpPayment ||
      rzpPayment.id !== razorpayPaymentId ||
      rzpPayment.order_id !== order.razorpayOrderId ||
      !Number.isInteger(rzpPayment.amount) ||
      rzpPayment.amount !== order.amountPaise ||
      rzpPayment.currency !== order.currency
    ) {
      return res.status(400).json({
        error: 'Payment details do not match this order.',
        code: 'PAYMENT_MISMATCH',
      });
    }

    const providerStatus = String(rzpPayment.status || '').toLowerCase();

    if (providerStatus === 'captured') {
      const outcome = await prisma.$transaction((tx) =>
        settleCapturedPayment(tx, {
          orderId: order.id,
          expectedUserId: userId,
          planDurationDays: order.plan.durationDays,
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId,
          method: rzpPayment.method || null,
          signatureVerified: true,
        })
      );

      if (outcome.notFound) {
        return res.status(404).json({ error: 'Order not found.', code: 'ORDER_NOT_FOUND' });
      }
      if (outcome.paymentConflict) {
        return res.status(409).json({
          error: 'Payment identifier is already associated with another order.',
          code: 'PAYMENT_CONFLICT',
        });
      }

      return res.status(200).json({
        status: 'captured',
        subscriptionActivated: outcome.subscription.status === 'ACTIVE',
        alreadyProcessed: outcome.alreadyProcessed,
        order: {
          id: outcome.order.id,
          razorpayOrderId: outcome.order.razorpayOrderId,
          status: outcome.order.status,
          amountPaise: outcome.order.amountPaise,
          currency: outcome.order.currency,
        },
        payment: {
          id: outcome.payment.id,
          razorpayPaymentId: outcome.payment.razorpayPaymentId,
          status: outcome.payment.status,
          method: outcome.payment.method,
          signatureVerified: outcome.payment.signatureVerified,
          capturedAt: outcome.payment.capturedAt,
        },
        subscription: {
          id: outcome.subscription.id,
          status: outcome.subscription.status,
          startsAt: outcome.subscription.startsAt,
          expiresAt: outcome.subscription.expiresAt,
        },
      });
    }

    if (providerStatus === 'authorized') {
      const outcome = await prisma.$transaction((tx) =>
        recordAuthorizedPayment(tx, {
          orderId: order.id,
          expectedUserId: userId,
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId,
          method: rzpPayment.method || null,
          signatureVerified: true,
        })
      );

      if (outcome.notFound) {
        return res.status(404).json({ error: 'Order not found.', code: 'ORDER_NOT_FOUND' });
      }
      if (outcome.paymentConflict) {
        return res.status(409).json({
          error: 'Payment identifier is already associated with another order.',
          code: 'PAYMENT_CONFLICT',
        });
      }

      return res.status(outcome.alreadyCaptured ? 200 : 202).json({
        status: outcome.alreadyCaptured ? 'captured' : 'authorized',
        subscriptionActivated: outcome.alreadyCaptured,
        message: outcome.alreadyCaptured
          ? 'Payment is already captured.'
          : 'Payment is authorized and awaiting capture. Subscription is not active yet.',
        order: {
          id: outcome.order.id,
          razorpayOrderId: outcome.order.razorpayOrderId,
          status: outcome.order.status,
        },
        payment: {
          id: outcome.payment.id,
          razorpayPaymentId: outcome.payment.razorpayPaymentId,
          status: outcome.payment.status,
          signatureVerified: outcome.payment.signatureVerified,
        },
      });
    }

    if (providerStatus === 'failed') {
      await prisma.$transaction((tx) =>
        recordFailedPayment(tx, {
          orderId: order.id,
          expectedUserId: userId,
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId,
          method: rzpPayment.method || null,
          errorCode: rzpPayment.error_code || null,
          errorDescription: rzpPayment.error_description || null,
          signatureVerified: true,
        })
      );

      return res.status(400).json({
        error: 'Payment failed. You can safely retry using the same order.',
        code: 'PAYMENT_FAILED',
        subscriptionActivated: false,
        retryEligible: true,
      });
    }

    return res.status(202).json({
      status: providerStatus || 'pending',
      subscriptionActivated: false,
      message: 'Payment is not captured yet.',
    });
  });

  // POST /api/payments/failure
  // Client-reported failures are untrusted: never overwrite captured/authorized payments
  // or settled orders, and keep unpaid orders eligible for retry.
  router.post('/failure', authMiddleware.requireAuth, paymentLimiter, async (req, res) => {
    const parsed = failureReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || 'body',
          message: i.message,
        })),
      });
    }

    const { orderId, razorpayPaymentId, errorCode, errorDescription } = parsed.data;
    const outcome = await prisma.$transaction((tx) =>
      recordFailedPayment(tx, {
        orderId,
        expectedUserId: req.user.id,
        razorpayPaymentId: razorpayPaymentId || null,
        errorCode: errorCode || null,
        errorDescription: errorDescription || null,
        signatureVerified: false,
      })
    );

    if (outcome.notFound) {
      return res.status(404).json({ error: 'Order not found.', code: 'ORDER_NOT_FOUND' });
    }
    if (outcome.paymentConflict) {
      return res.status(409).json({
        error: 'Payment identifier belongs to another order.',
        code: 'PAYMENT_CONFLICT',
      });
    }

    return res.status(200).json(outcome);
  });

  // GET /api/payments/history
  router.get('/history', authMiddleware.requireAuth, async (req, res) => {
    const userId = req.user.id;
    const now = new Date();

    const [activeSubscription, orders] = await Promise.all([
      prisma.subscription.findFirst({
        where: {
          userId,
          status: 'ACTIVE',
          expiresAt: { gt: now },
        },
        orderBy: { expiresAt: 'desc' },
        select: {
          id: true,
          status: true,
          startsAt: true,
          expiresAt: true,
          plan: {
            select: {
              id: true,
              code: true,
              nameGu: true,
              nameEn: true,
              durationDays: true,
            },
          },
        },
      }),
      prisma.order.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          razorpayOrderId: true,
          receipt: true,
          amountPaise: true,
          currency: true,
          status: true,
          createdAt: true,
          plan: {
            select: {
              id: true,
              code: true,
              nameGu: true,
              nameEn: true,
              durationDays: true,
            },
          },
          subscription: {
            select: {
              id: true,
              status: true,
              startsAt: true,
              expiresAt: true,
              revokedAt: true,
            },
          },
          payments: {
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              razorpayPaymentId: true,
              amountPaise: true,
              refundedAmountPaise: true,
              currency: true,
              method: true,
              status: true,
              errorCode: true,
              errorDescription: true,
              signatureVerified: true,
              capturedAt: true,
              createdAt: true,
              refunds: {
                orderBy: { createdAt: 'desc' },
                select: {
                  id: true,
                  razorpayRefundId: true,
                  amountPaise: true,
                  speed: true,
                  status: true,
                  providerOutcomeUnknown: true,
                  reason: true,
                  processedAt: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      }),
    ]);

    return res.status(200).json({
      activeSubscription,
      orders: orders.map((order) => ({
        ...order,
        amountInr: order.amountPaise / 100,
        retryEligible: isRetryEligibleOrder(order),
        payments: order.payments.map((payment) => {
          const totals = computeRefundTotals(payment.refunds, payment.amountPaise);
          return {
            ...payment,
            pendingRefundAmountPaise: totals.pendingPaise,
            refundableAmountPaise: totals.remainingPaise,
          };
        }),
      })),
    });
  });

  return router;
}

module.exports = {
  createPaymentsRouter,
};
