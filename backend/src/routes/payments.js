const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { safeEqualStrings } = require('../lib/crypto');
const { verifyCheckoutSignature, withTimeout } = require('../lib/razorpay');
const {
  SETTLED_ORDER_STATUSES,
  SETTLED_PAYMENT_STATUSES,
  canAdvanceOrderStatus,
  canAdvancePaymentStatus,
  isRetryEligibleOrder,
} = require('../lib/paymentState');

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

function sanitizeMethod(method) {
  if (typeof method !== 'string' || !method) return null;
  const allowed = ['card', 'upi', 'netbanking', 'wallet', 'emi', 'paylater'];
  return allowed.includes(method.toLowerCase()) ? method.toLowerCase() : 'other';
}

function addDays(baseDate, days) {
  return new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
}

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

    // Always bind verification against the server-stored razorpayOrderId.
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

    const keySecret = env.RAZORPAY_KEY_SECRET;
    const signatureValid = verifyCheckoutSignature({
      orderId: order.razorpayOrderId,
      paymentId: razorpayPaymentId,
      signature: razorpaySignature,
      keySecret,
    });

    if (!signatureValid) {
      return res.status(400).json({
        error: 'Invalid payment signature.',
        code: 'INVALID_SIGNATURE',
      });
    }

    // Authoritative server-to-server check with Razorpay.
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
    const safeMethod = sanitizeMethod(rzpPayment.method);
    const capturedAt =
      providerStatus === 'captured' ? new Date() : null;

    if (providerStatus === 'captured') {
      const outcome = await prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw`
          SELECT id, status, user_id, plan_id, amount_paise
          FROM orders
          WHERE id = ${order.id}::uuid
          FOR UPDATE
        `;
        const lockedOrder = lockedRows[0];
        if (!lockedOrder || lockedOrder.user_id !== userId) {
          return { notFound: true };
        }

        const existingPayment = await tx.payment.findUnique({
          where: { razorpayPaymentId },
        });
        if (existingPayment && existingPayment.orderId !== order.id) {
          return { paymentConflict: true };
        }

        let payment;
        if (!existingPayment) {
          payment = await tx.payment.create({
            data: {
              orderId: order.id,
              userId,
              razorpayPaymentId,
              amountPaise: order.amountPaise,
              currency: order.currency,
              method: safeMethod,
              status: 'CAPTURED',
              signatureVerified: true,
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
              signatureVerified: true,
              capturedAt: existingPayment.capturedAt || capturedAt,
              errorCode: null,
              errorDescription: null,
            },
          });
        }

        const nextOrderStatus = canAdvanceOrderStatus(lockedOrder.status, 'PAID')
          ? 'PAID'
          : lockedOrder.status;

        const updatedOrder = await tx.order.update({
          where: { id: order.id },
          data: { status: nextOrderStatus },
        });

        const existingSub = await tx.subscription.findUnique({
          where: { orderId: order.id },
        });

        let subscription = existingSub;
        let alreadyProcessed = Boolean(existingSub);
        if (!existingSub) {
          const startsAt = new Date();
          subscription = await tx.subscription.create({
            data: {
              userId,
              planId: order.planId,
              orderId: order.id,
              status: 'ACTIVE',
              startsAt,
              expiresAt: addDays(startsAt, order.plan.durationDays),
            },
          });
        }

        return {
          alreadyProcessed,
          order: updatedOrder,
          payment,
          subscription,
        };
      });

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
      // Payment is only authorized — DO NOT activate subscription yet.
      const outcome = await prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw`
          SELECT id, status, user_id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE
        `;
        const lockedOrder = lockedRows[0];
        if (!lockedOrder || lockedOrder.user_id !== userId) {
          return { notFound: true };
        }

        const existingPayment = await tx.payment.findUnique({
          where: { razorpayPaymentId },
        });
        if (existingPayment && existingPayment.orderId !== order.id) {
          return { paymentConflict: true };
        }

        let payment;
        if (!existingPayment) {
          payment = await tx.payment.create({
            data: {
              orderId: order.id,
              userId,
              razorpayPaymentId,
              amountPaise: order.amountPaise,
              currency: order.currency,
              method: safeMethod,
              status: 'AUTHORIZED',
              signatureVerified: true,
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
              signatureVerified: true,
            },
          });
        }

        const nextOrderStatus = canAdvanceOrderStatus(lockedOrder.status, 'ATTEMPTED')
          ? 'ATTEMPTED'
          : lockedOrder.status;

        const updatedOrder = await tx.order.update({
          where: { id: order.id },
          data: { status: nextOrderStatus },
        });

        return { order: updatedOrder, payment };
      });

      if (outcome.notFound) {
        return res.status(404).json({ error: 'Order not found.', code: 'ORDER_NOT_FOUND' });
      }
      if (outcome.paymentConflict) {
        return res.status(409).json({
          error: 'Payment identifier is already associated with another order.',
          code: 'PAYMENT_CONFLICT',
        });
      }

      const alreadyCaptured = SETTLED_PAYMENT_STATUSES.includes(outcome.payment.status);
      return res.status(alreadyCaptured ? 200 : 202).json({
        status: alreadyCaptured ? 'captured' : 'authorized',
        subscriptionActivated: alreadyCaptured,
        message: alreadyCaptured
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
      await prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw`
          SELECT id, status, user_id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE
        `;
        const lockedOrder = lockedRows[0];
        if (!lockedOrder || lockedOrder.user_id !== userId) return;

        const existingPayment = await tx.payment.findUnique({
          where: { razorpayPaymentId },
        });
        if (existingPayment && existingPayment.orderId !== order.id) return;

        if (!existingPayment) {
          await tx.payment.create({
            data: {
              orderId: order.id,
              userId,
              razorpayPaymentId,
              amountPaise: order.amountPaise,
              currency: order.currency,
              method: safeMethod,
              status: 'FAILED',
              errorCode: rzpPayment.error_code ? String(rzpPayment.error_code).slice(0, 64) : null,
              errorDescription: rzpPayment.error_description
                ? String(rzpPayment.error_description).slice(0, 250)
                : null,
              signatureVerified: true,
            },
          });
        } else if (canAdvancePaymentStatus(existingPayment.status, 'FAILED')) {
          await tx.payment.update({
            where: { id: existingPayment.id },
            data: {
              status: 'FAILED',
              errorCode: rzpPayment.error_code ? String(rzpPayment.error_code).slice(0, 64) : null,
              errorDescription: rzpPayment.error_description
                ? String(rzpPayment.error_description).slice(0, 250)
                : null,
            },
          });
        }

        if (canAdvanceOrderStatus(lockedOrder.status, 'ATTEMPTED')) {
          await tx.order.update({
            where: { id: order.id },
            data: { status: 'ATTEMPTED' },
          });
        }
      });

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
    const userId = req.user.id;

    const outcome = await prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw`
        SELECT id, user_id, razorpay_order_id, status, amount_paise, currency
        FROM orders
        WHERE id = ${orderId}::uuid
        FOR UPDATE
      `;
      const lockedOrder = lockedRows[0];
      if (!lockedOrder || lockedOrder.user_id !== userId) {
        return { notFound: true };
      }

      // Never downgrade settled orders from client reports.
      if (SETTLED_ORDER_STATUSES.includes(lockedOrder.status)) {
        return {
          recorded: false,
          reason: 'order_already_settled',
          orderId: lockedOrder.id,
          orderStatus: lockedOrder.status,
          retryEligible: false,
        };
      }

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
              userId,
              razorpayPaymentId,
              amountPaise: lockedOrder.amount_paise,
              currency: lockedOrder.currency,
              status: 'FAILED',
              errorCode: errorCode || null,
              errorDescription: errorDescription || null,
              signatureVerified: false,
            },
          });
        } else {
          await tx.payment.update({
            where: { id: existingPayment.id },
            data: {
              errorCode: errorCode || existingPayment.errorCode,
              errorDescription: errorDescription || existingPayment.errorDescription,
            },
          });
        }
      }

      let nextStatus = lockedOrder.status;
      if (canAdvanceOrderStatus(lockedOrder.status, 'ATTEMPTED')) {
        await tx.order.update({
          where: { id: lockedOrder.id },
          data: { status: 'ATTEMPTED' },
        });
        nextStatus = 'ATTEMPTED';
      }

      return {
        recorded: true,
        orderId: lockedOrder.id,
        orderStatus: nextStatus,
        razorpayOrderId: lockedOrder.razorpay_order_id,
        retryEligible: isRetryEligibleOrder({
          razorpayOrderId: lockedOrder.razorpay_order_id,
          status: nextStatus,
        }),
      };
    });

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
  // Strictly scoped to the authenticated user's own orders, payments, and subscriptions.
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
      })),
    });
  });

  return router;
}

module.exports = {
  createPaymentsRouter,
};
