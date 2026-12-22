const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { safeEqualStrings } = require('../lib/crypto');
const {
  computeRefundFingerprint,
  computeRefundTotals,
  lockPayment,
  applyRefundUpdate,
  mapProviderRefundStatus,
} = require('../services/refundSettlement');

const uuidParamSchema = z.string().uuid('Valid paymentId UUID is required');

const listPaymentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z
    .enum(['CREATED', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'PARTIALLY_REFUNDED', 'REFUNDED'])
    .optional(),
});

const createRefundBodySchema = z
  .object({
    amountPaise: z.number().int().positive('amountPaise must be a positive integer').optional(),
    speed: z.enum(['normal', 'optimum']).default('normal'),
    reason: z.string().trim().max(200).optional(),
    idempotencyKey: z
      .string()
      .trim()
      .min(10, 'idempotencyKey must be at least 10 characters')
      .max(128, 'idempotencyKey must be at most 128 characters')
      .regex(/^[A-Za-z0-9_-]+$/, 'idempotencyKey may contain only letters, digits, _ and -'),
  })
  .strict();

function serializeRefund(refund) {
  return {
    id: refund.id,
    razorpayRefundId: refund.razorpayRefundId,
    amountPaise: refund.amountPaise,
    amountInr: refund.amountPaise / 100,
    speed: refund.speed,
    status: refund.status,
    providerOutcomeUnknown: refund.providerOutcomeUnknown,
    reason: refund.reason,
    errorMessage: refund.errorMessage,
    processedAt: refund.processedAt,
    createdAt: refund.createdAt,
  };
}

function classifyHttpRefundError(status) {
  if (status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429) {
    return 'definitive_client_error';
  }
  return 'ambiguous';
}

function createAdminRouter({
  prisma,
  authMiddleware,
  getRefundHttpClient,
  refundRateLimitMax = 20,
}) {
  const router = express.Router();

  const refundLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: refundRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many refund requests. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  // Strict ADMIN-only access on all routes in this router.
  router.use(authMiddleware.requireAuth, authMiddleware.requireAdmin);

  // GET /api/admin/payments — minimal paginated payment listing for refund management.
  router.get('/payments', async (req, res) => {
    const parsed = listPaymentsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid query parameters.',
        code: 'VALIDATION_ERROR',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.') || 'query',
          message: i.message,
        })),
      });
    }

    const { page, limit, status } = parsed.data;
    const where = status ? { status } : {};
    const skip = (page - 1) * limit;

    const [total, payments] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          razorpayPaymentId: true,
          amountPaise: true,
          refundedAmountPaise: true,
          currency: true,
          method: true,
          status: true,
          signatureVerified: true,
          capturedAt: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
          order: {
            select: {
              id: true,
              razorpayOrderId: true,
              status: true,
              plan: {
                select: {
                  code: true,
                  nameGu: true,
                  nameEn: true,
                  durationDays: true,
                },
              },
              subscription: {
                select: {
                  status: true,
                  startsAt: true,
                  expiresAt: true,
                  revokedAt: true,
                },
              },
            },
          },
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
              errorMessage: true,
              processedAt: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);

    return res.status(200).json({
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
      payments: payments.map((p) => {
        const totals = computeRefundTotals(p.refunds, p.amountPaise);
        return {
          ...p,
          amountInr: p.amountPaise / 100,
          refundedAmountInr: p.refundedAmountPaise / 100,
          pendingRefundAmountPaise: totals.pendingPaise,
          reservedRefundAmountPaise: totals.reservedPaise,
          refundableAmountPaise: totals.remainingPaise,
          refundableAmountInr: totals.remainingPaise / 100,
          refunds: p.refunds.map(serializeRefund),
        };
      }),
    });
  });

  // Helper: safely reconcile an uncertain refund against Razorpay before releasing or retrying.
  async function reconcileUnknownRefund(existingRefund, paymentRazorpayId, refundHttp, res) {
    let listRes;
    try {
      listRes = await refundHttp.listRefunds({ razorpayPaymentId: paymentRazorpayId });
    } catch {
      return res.status(503).json({
        error: 'Refund outcome is still unknown and provider could not be reached.',
        code: 'REFUND_STATUS_UNKNOWN',
        refund: serializeRefund(existingRefund),
      });
    }

    const items =
      listRes && listRes.ok && listRes.data && Array.isArray(listRes.data.items)
        ? listRes.data.items
        : [];

    const matched = items.find(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        item.payment_id === paymentRazorpayId &&
        item.amount === existingRefund.amountPaise &&
        ((item.notes && item.notes.local_refund_id === existingRefund.id) ||
          item.receipt === existingRefund.id)
    );

    if (!matched) {
      return res.status(503).json({
        error: 'Refund outcome is pending reconciliation. Reservation remains locked.',
        code: 'REFUND_STATUS_UNKNOWN',
        refund: serializeRefund(existingRefund),
      });
    }

    const targetStatus = mapProviderRefundStatus(matched.status);
    const updated = await prisma.$transaction((tx) =>
      applyRefundUpdate(tx, {
        refundId: existingRefund.id,
        paymentId: existingRefund.paymentId,
        razorpayRefundId: matched.id,
        targetStatus,
        clearUnknown: true,
      })
    );

    return res.status(200).json({
      reused: true,
      reconciled: true,
      refund: serializeRefund(updated.refund),
      paymentStatus: updated.payment.status,
      refundedAmountPaise: updated.payment.refundedAmountPaise,
      subscriptionRevoked: updated.subscriptionRevoked,
    });
  }

  // POST /api/admin/payments/:paymentId/refunds
  router.post('/payments/:paymentId/refunds', refundLimiter, async (req, res) => {
    const paramParsed = uuidParamSchema.safeParse(req.params.paymentId);
    if (!paramParsed.success) {
      return res.status(400).json({
        error: 'Invalid paymentId parameter.',
        code: 'VALIDATION_ERROR',
      });
    }

    const bodyParsed = createRefundBodySchema.safeParse(req.body);
    if (!bodyParsed.success) {
      return res.status(400).json({
        error: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: bodyParsed.error.issues.map((i) => ({
          field: i.path.join('.') || 'body',
          message: i.message,
        })),
      });
    }

    const paymentId = paramParsed.data;
    const { amountPaise: requestedAmountPaise, speed, reason, idempotencyKey } = bodyParsed.data;
    const fingerprint = computeRefundFingerprint({
      paymentId,
      requestedAmountPaise,
      speed,
      reason,
    });

    // Ensure provider client exists BEFORE creating reservation row.
    let refundHttp;
    try {
      refundHttp = getRefundHttpClient();
    } catch {
      return res.status(503).json({
        error: 'Payment gateway is not configured in test mode.',
        code: 'PAYMENTS_NOT_CONFIGURED',
      });
    }

    // TX #1 — Short DB transaction: lock payment row, check idempotency/fingerprint,
    // verify refundable balance (including pending/ambiguous reservations), reserve row.
    // Transaction COMMITS before any external network call!
    const reservationResult = await prisma.$transaction(async (tx) => {
      const lockedPayment = await lockPayment(tx, paymentId);
      if (!lockedPayment) {
        return { kind: 'payment_not_found' };
      }

      const existingByKey = await tx.refund.findUnique({
        where: { idempotencyKey },
      });
      if (existingByKey) {
        if (
          existingByKey.paymentId !== lockedPayment.id ||
          !safeEqualStrings(existingByKey.requestFingerprint, fingerprint)
        ) {
          return { kind: 'idempotency_conflict' };
        }
        if (existingByKey.status === 'PENDING' && existingByKey.providerOutcomeUnknown) {
          return {
            kind: 'reconcile_unknown',
            refund: existingByKey,
            razorpayPaymentId: lockedPayment.razorpay_payment_id,
          };
        }
        if (existingByKey.status === 'PENDING') {
          return { kind: 'in_progress', refund: existingByKey };
        }
        return { kind: 'already_resolved', refund: existingByKey };
      }

      if (
        lockedPayment.status !== 'CAPTURED' &&
        lockedPayment.status !== 'PARTIALLY_REFUNDED'
      ) {
        return { kind: 'not_refundable', status: lockedPayment.status };
      }

      const existingRefunds = await tx.refund.findMany({
        where: { paymentId: lockedPayment.id },
        select: { amountPaise: true, status: true },
      });
      const totals = computeRefundTotals(existingRefunds, lockedPayment.amount_paise);

      if (totals.remainingPaise <= 0) {
        return { kind: 'no_balance', remainingPaise: 0 };
      }

      const targetAmountPaise =
        requestedAmountPaise !== undefined ? requestedAmountPaise : totals.remainingPaise;

      if (targetAmountPaise > totals.remainingPaise) {
        return { kind: 'exceeds_balance', remainingPaise: totals.remainingPaise };
      }

      const refund = await tx.refund.create({
        data: {
          paymentId: lockedPayment.id,
          orderId: lockedPayment.order_id,
          initiatedById: req.user.id,
          razorpayRefundId: null,
          idempotencyKey,
          requestFingerprint: fingerprint,
          providerOutcomeUnknown: false,
          amountPaise: targetAmountPaise,
          speed,
          status: 'PENDING',
          reason: reason || null,
        },
      });

      return {
        kind: 'reserved',
        refund,
        razorpayPaymentId: lockedPayment.razorpay_payment_id,
        currency: lockedPayment.currency,
      };
    });

    if (reservationResult.kind === 'payment_not_found') {
      return res.status(404).json({ error: 'Payment not found.', code: 'PAYMENT_NOT_FOUND' });
    }
    if (reservationResult.kind === 'idempotency_conflict') {
      return res.status(409).json({
        error: 'Idempotency key was already used with different refund parameters.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });
    }
    if (reservationResult.kind === 'in_progress') {
      return res.status(409).json({
        error: 'A refund request with this idempotency key is currently in progress.',
        code: 'REFUND_IN_PROGRESS',
        refund: serializeRefund(reservationResult.refund),
      });
    }
    if (reservationResult.kind === 'already_resolved') {
      return res.status(200).json({
        reused: true,
        refund: serializeRefund(reservationResult.refund),
      });
    }
    if (reservationResult.kind === 'reconcile_unknown') {
      return reconcileUnknownRefund(
        reservationResult.refund,
        reservationResult.razorpayPaymentId,
        refundHttp,
        res
      );
    }
    if (reservationResult.kind === 'not_refundable') {
      return res.status(400).json({
        error: 'Only captured or partially refunded payments can be refunded.',
        code: 'PAYMENT_NOT_REFUNDABLE',
        paymentStatus: reservationResult.status,
      });
    }
    if (reservationResult.kind === 'no_balance') {
      return res.status(409).json({
        error: 'No refundable balance remains on this payment (already refunded or reserved).',
        code: 'NO_REFUNDABLE_BALANCE',
        remainingPaise: 0,
      });
    }
    if (reservationResult.kind === 'exceeds_balance') {
      return res.status(400).json({
        error: 'Requested refund amount exceeds available refundable balance.',
        code: 'REFUND_AMOUNT_EXCEEDS_BALANCE',
        remainingPaise: reservationResult.remainingPaise,
      });
    }

    // External provider call — NO database transaction held open!
    const { refund: reservedRefund, razorpayPaymentId, currency } = reservationResult;
    let providerRes;
    try {
      providerRes = await refundHttp.createRefund({
        razorpayPaymentId,
        idempotencyKey,
        body: {
          amount: reservedRefund.amountPaise,
          speed,
          receipt: reservedRefund.id,
          notes: {
            local_refund_id: reservedRefund.id,
            local_payment_id: paymentId,
            initiated_by_id: req.user.id,
          },
        },
      });
    } catch {
      // Timeout / network failure -> mark outcome unknown, keep reservation locked!
      // Guard update so we never overwrite a refund already updated by a fast webhook.
      await prisma.refund.updateMany({
        where: { id: reservedRefund.id, status: 'PENDING', razorpayRefundId: null },
        data: { providerOutcomeUnknown: true },
      });
      const current = await prisma.refund.findUnique({ where: { id: reservedRefund.id } });
      if (current && current.status !== 'PENDING') {
        return res.status(200).json({
          reused: false,
          reconciledByWebhook: true,
          refund: serializeRefund(current),
        });
      }
      return res.status(503).json({
        error: 'Unable to confirm refund with payment provider. Reservation remains locked.',
        code: 'REFUND_STATUS_UNKNOWN',
        refund: serializeRefund(current || reservedRefund),
      });
    }

    if (!providerRes || !providerRes.ok) {
      const status = providerRes ? providerRes.status : 503;
      const errKind = classifyHttpRefundError(status);

      if (errKind === 'definitive_client_error') {
        const failed = await prisma.$transaction((tx) =>
          applyRefundUpdate(tx, {
            refundId: reservedRefund.id,
            paymentId,
            targetStatus: 'FAILED',
            errorMessage: 'Refund rejected by payment provider',
            clearUnknown: true,
          })
        );
        return res.status(502).json({
          error: 'Payment provider rejected the refund request.',
          code: 'REFUND_PROVIDER_REJECTED',
          refund: serializeRefund(failed.refund),
        });
      }

      // Ambiguous 408 / 409 / 429 / 5xx — keep reservation locked!
      await prisma.refund.updateMany({
        where: { id: reservedRefund.id, status: 'PENDING', razorpayRefundId: null },
        data: { providerOutcomeUnknown: true },
      });
      const current = await prisma.refund.findUnique({ where: { id: reservedRefund.id } });
      return res.status(503).json({
        error: 'Refund outcome is pending confirmation with payment provider.',
        code: 'REFUND_STATUS_UNKNOWN',
        refund: serializeRefund(current || reservedRefund),
      });
    }

    // Validate provider refund response strictly before updating state.
    const data = providerRes.data;
    if (
      !data ||
      typeof data.id !== 'string' ||
      !data.id.startsWith('rfnd_') ||
      data.payment_id !== razorpayPaymentId ||
      data.amount !== reservedRefund.amountPaise ||
      data.currency !== currency
    ) {
      await prisma.refund.updateMany({
        where: { id: reservedRefund.id, status: 'PENDING', razorpayRefundId: null },
        data: { providerOutcomeUnknown: true },
      });
      const current = await prisma.refund.findUnique({ where: { id: reservedRefund.id } });
      return res.status(502).json({
        error: 'Unexpected refund response from payment provider. Reservation remains locked.',
        code: 'REFUND_STATUS_UNKNOWN',
        refund: serializeRefund(current || reservedRefund),
      });
    }

    // TX #2 — Short monotonic update (safe even if refund webhook arrived BEFORE this HTTP response!).
    const targetStatus = mapProviderRefundStatus(data.status);
    const updated = await prisma.$transaction((tx) =>
      applyRefundUpdate(tx, {
        refundId: reservedRefund.id,
        paymentId,
        razorpayRefundId: data.id,
        targetStatus,
        clearUnknown: true,
      })
    );

    return res.status(updated.statusChanged ? 201 : 200).json({
      reused: false,
      refund: serializeRefund(updated.refund),
      paymentStatus: updated.payment.status,
      refundedAmountPaise: updated.payment.refundedAmountPaise,
      subscriptionRevoked: updated.subscriptionRevoked,
    });
  });

  return router;
}

module.exports = {
  createAdminRouter,
};
