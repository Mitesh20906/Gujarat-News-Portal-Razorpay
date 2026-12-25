const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const {
  classifyProviderError,
  withTimeout,
} = require('../lib/razorpay');
const {
  OPEN_ORDER_STATUSES,
  SETTLED_ORDER_STATUSES,
  isRetryEligibleOrder,
} = require('../lib/paymentState');

const STALE_CREATING_MS = 2 * 60 * 1000;

const createOrderSchema = z
  .object({
    planId: z.string().uuid('Valid planId UUID is required'),
    idempotencyKey: z
      .string()
      .trim()
      .min(8, 'idempotencyKey must be at least 8 characters')
      .max(128, 'idempotencyKey must be at most 128 characters')
      .regex(/^[A-Za-z0-9_-]+$/, 'idempotencyKey may contain only letters, digits, _ and -'),
  })
  .strict();

function generateReceipt() {
  // Razorpay allows max 40 chars; gnp_ + 28 hex chars = 32 chars.
  return `gnp_${crypto.randomUUID().replace(/-/g, '').slice(0, 28)}`;
}

function serializeOrder(order, plan) {
  return {
    id: order.id,
    razorpayOrderId: order.razorpayOrderId,
    receipt: order.receipt,
    amountPaise: order.amountPaise,
    amountInr: order.amountPaise / 100,
    currency: order.currency,
    status: order.status,
    retryEligible: isRetryEligibleOrder(order),
    createdAt: order.createdAt,
    plan: plan
      ? {
          id: plan.id,
          code: plan.code,
          nameGu: plan.nameGu,
          nameEn: plan.nameEn,
          durationDays: plan.durationDays,
        }
      : undefined,
  };
}

function createOrdersRouter({
  prisma,
  env,
  authMiddleware,
  getRazorpayClient,
  orderRateLimitMax = 20,
  staleCreatingMs = STALE_CREATING_MS,
}) {
  const router = express.Router();

  const orderLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: orderRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many order requests. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  async function resolveExistingOrder(existing, userId, plan, res) {
    if (existing.userId !== userId || existing.planId !== plan.id) {
      return res.status(409).json({
        error: 'Idempotency key conflicts with an existing order.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });
    }

    if (SETTLED_ORDER_STATUSES.includes(existing.status)) {
      return res.status(200).json({
        order: serializeOrder(existing, plan),
        reused: true,
        alreadyPaid: true,
      });
    }

    if (
      (existing.status === 'CREATED' || existing.status === 'ATTEMPTED') &&
      existing.razorpayOrderId
    ) {
      return res.status(200).json({
        order: serializeOrder(existing, plan),
        reused: true,
        checkoutKeyId: env.RAZORPAY_KEY_ID || null,
      });
    }

    let currentOrder = existing;

    if (currentOrder.status === 'CREATING') {
      const ageMs = Date.now() - new Date(currentOrder.createdAt).getTime();
      if (ageMs < staleCreatingMs) {
        return res.status(409).json({
          error: 'An order creation request is already in progress. Please wait and retry.',
          code: 'ORDER_IN_PROGRESS',
          orderId: currentOrder.id,
        });
      }

      // Guarded transition of stale CREATING reservation -> PROVIDER_UNKNOWN so we
      // reconcile safely against Razorpay before releasing or creating anything new.
      await prisma.order.updateMany({
        where: { id: currentOrder.id, status: 'CREATING', razorpayOrderId: null },
        data: { status: 'PROVIDER_UNKNOWN' },
      });

      currentOrder = await prisma.order.findUnique({ where: { id: currentOrder.id } });
      if (!currentOrder) {
        return res.status(409).json({
          error: 'Previous order reservation is no longer available. Please retry.',
          code: 'ORDER_EXPIRED',
        });
      }

      if (SETTLED_ORDER_STATUSES.includes(currentOrder.status)) {
        return res.status(200).json({
          order: serializeOrder(currentOrder, plan),
          reused: true,
          alreadyPaid: true,
        });
      }

      if (
        (currentOrder.status === 'CREATED' || currentOrder.status === 'ATTEMPTED') &&
        currentOrder.razorpayOrderId
      ) {
        return res.status(200).json({
          order: serializeOrder(currentOrder, plan),
          reused: true,
          checkoutKeyId: env.RAZORPAY_KEY_ID || null,
        });
      }
    }

    if (currentOrder.status === 'PROVIDER_UNKNOWN') {
      // Safe reconciliation: look up by unique receipt before deciding anything.
      // Never blindly create a second Razorpay order while outcome is unknown.
      let razorpay;
      try {
        razorpay = getRazorpayClient();
      } catch {
        return res.status(503).json({
          error: 'Previous order status is unknown and payment provider is unavailable.',
          code: 'ORDER_STATUS_UNKNOWN',
          orderId: currentOrder.id,
        });
      }

      let confirmedMissing = false;
      try {
        const lookup = await withTimeout(
          razorpay.orders.all({ receipt: currentOrder.receipt }),
          10000
        );
        const items = lookup && Array.isArray(lookup.items) ? lookup.items : null;
        if (items) {
          const matched = items.find(
            (item) =>
              item &&
              item.receipt === currentOrder.receipt &&
              item.amount === currentOrder.amountPaise &&
              item.currency === currentOrder.currency &&
              typeof item.id === 'string' &&
              item.id.startsWith('order_')
          );

          if (matched) {
            await prisma.order.updateMany({
              where: {
                id: currentOrder.id,
                status: 'PROVIDER_UNKNOWN',
                razorpayOrderId: null,
              },
              data: {
                razorpayOrderId: matched.id,
                status: 'CREATED',
              },
            });
            const reconciled = await prisma.order.findUnique({ where: { id: currentOrder.id } });
            if (reconciled && reconciled.razorpayOrderId) {
              return res.status(200).json({
                order: serializeOrder(reconciled, plan),
                reused: true,
                reconciled: true,
                checkoutKeyId: env.RAZORPAY_KEY_ID || null,
              });
            }
          } else {
            const ageMs = Date.now() - new Date(currentOrder.createdAt).getTime();
            confirmedMissing = ageMs >= staleCreatingMs;
          }
        }
      } catch {
        // Still unknown — stay conservative and keep reservation locked.
      }

      if (confirmedMissing) {
        // Razorpay explicitly returned no order for this receipt after the stale
        // window elapsed. Mark EXPIRED to preserve audit history while releasing
        // the open-order partial unique index safely.
        await prisma.order.updateMany({
          where: {
            id: currentOrder.id,
            status: 'PROVIDER_UNKNOWN',
            razorpayOrderId: null,
          },
          data: { status: 'EXPIRED' },
        });
        return res.status(409).json({
          error:
            'Previous pending order was not created on Razorpay and has been safely closed. Please retry payment.',
          code: 'ORDER_EXPIRED',
          orderId: currentOrder.id,
        });
      }

      return res.status(503).json({
        error: 'Previous order outcome is pending reconciliation. Please retry shortly.',
        code: 'ORDER_STATUS_UNKNOWN',
        orderId: currentOrder.id,
      });
    }

    return res.status(409).json({
      error: 'Previous order is no longer eligible for reuse. Use a new idempotency key.',
      code: 'ORDER_EXPIRED',
    });
  }

  router.post('/', authMiddleware.requireAuth, orderLimiter, async (req, res) => {
    const parsed = createOrderSchema.safeParse(req.body);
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

    const { planId, idempotencyKey } = parsed.data;
    const userId = req.user.id;

    // Price and currency are read exclusively from PostgreSQL.
    const plan = await prisma.plan.findFirst({
      where: { id: planId, isActive: true },
    });
    if (!plan) {
      return res.status(404).json({
        error: 'Active subscription plan not found.',
        code: 'PLAN_NOT_FOUND',
      });
    }

    // 1. Check idempotency key replay first (including already-paid replays).
    const byKey = await prisma.order.findUnique({
      where: { idempotencyKey },
    });
    if (byKey) {
      return resolveExistingOrder(byKey, userId, plan, res);
    }

    // 2. Prevent accidental duplicate purchase if user already has an active pass.
    const activeSub = await prisma.subscription.findFirst({
      where: {
        userId,
        planId: plan.id,
        status: 'ACTIVE',
        expiresAt: { gt: new Date() },
      },
      select: { id: true, expiresAt: true },
    });
    if (activeSub) {
      return res.status(409).json({
        error: 'You already have an active subscription for this plan.',
        code: 'ACTIVE_SUBSCRIPTION_EXISTS',
        expiresAt: activeSub.expiresAt,
      });
    }

    // 3. Reuse any existing open/in-flight/ambiguous order for (user, plan).
    const openOrder = await prisma.order.findFirst({
      where: {
        userId,
        planId: plan.id,
        status: { in: OPEN_ORDER_STATUSES },
      },
    });
    if (openOrder) {
      return resolveExistingOrder(openOrder, userId, plan, res);
    }

    // 4. Verify Razorpay test client is ready before reserving a row.
    let razorpay;
    try {
      razorpay = getRazorpayClient();
    } catch {
      return res.status(503).json({
        error: 'Payment gateway is not configured in test mode.',
        code: 'PAYMENTS_NOT_CONFIGURED',
      });
    }

    // 5. Reserve the order atomically BEFORE calling Razorpay to defeat concurrency races.
    const receipt = generateReceipt();
    let reservation;
    try {
      reservation = await prisma.order.create({
        data: {
          userId,
          planId: plan.id,
          razorpayOrderId: null,
          receipt,
          idempotencyKey,
          amountPaise: plan.amountPaise,
          currency: plan.currency,
          status: 'CREATING',
        },
      });
    } catch (err) {
      if (err && err.code === 'P2002') {
        const winner =
          (await prisma.order.findUnique({ where: { idempotencyKey } })) ||
          (await prisma.order.findFirst({
            where: {
              userId,
              planId: plan.id,
              status: { in: OPEN_ORDER_STATUSES },
            },
          }));
        if (winner) {
          return resolveExistingOrder(winner, userId, plan, res);
        }
      }
      throw err;
    }

    // 6. Create the order on Razorpay using server-calculated paise amount.
    let rzpOrder;
    try {
      rzpOrder = await withTimeout(
        razorpay.orders.create({
          amount: plan.amountPaise,
          currency: plan.currency,
          receipt,
          notes: {
            local_order_id: reservation.id,
            plan_code: plan.code,
            user_id: userId,
          },
        }),
        10000
      );
    } catch (err) {
      const classified = classifyProviderError(err);
      if (classified.kind === 'definitive_client_error') {
        await prisma.order.delete({ where: { id: reservation.id } }).catch(() => {});
        return res.status(502).json({
          error: 'Payment provider rejected the order request.',
          code: 'PROVIDER_REJECTED',
        });
      }

      // Ambiguous timeout / network / 5xx — mark PROVIDER_UNKNOWN (guarded) so retries
      // reconcile by receipt instead of creating a duplicate Razorpay order.
      await prisma.order.updateMany({
        where: { id: reservation.id, status: 'CREATING', razorpayOrderId: null },
        data: { status: 'PROVIDER_UNKNOWN' },
      });
      return res.status(503).json({
        error: 'Unable to confirm order creation with payment provider. Please retry shortly.',
        code: 'ORDER_STATUS_UNKNOWN',
        orderId: reservation.id,
      });
    }

    if (
      !rzpOrder ||
      typeof rzpOrder.id !== 'string' ||
      rzpOrder.amount !== plan.amountPaise ||
      rzpOrder.currency !== plan.currency
    ) {
      await prisma.order.updateMany({
        where: { id: reservation.id, status: 'CREATING', razorpayOrderId: null },
        data: { status: 'PROVIDER_UNKNOWN' },
      });
      return res.status(502).json({
        error: 'Unexpected response from payment provider.',
        code: 'ORDER_STATUS_UNKNOWN',
        orderId: reservation.id,
      });
    }

    const created = await prisma.order.update({
      where: { id: reservation.id },
      data: {
        razorpayOrderId: rzpOrder.id,
        status: 'CREATED',
      },
    });

    return res.status(201).json({
      order: serializeOrder(created, plan),
      reused: false,
      checkoutKeyId: env.RAZORPAY_KEY_ID || null,
    });
  });

  return router;
}

module.exports = {
  createOrdersRouter,
  serializeOrder,
};
