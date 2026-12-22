const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { isWebhookConfigured, verifyWebhookSignature } = require('../lib/razorpay');
const {
  settleCapturedPayment,
  recordAuthorizedPayment,
  recordFailedPayment,
} = require('../services/paymentSettlement');
const {
  applyRefundUpdate,
  mapProviderRefundStatus,
} = require('../services/refundSettlement');

const SUPPORTED_PAYMENT_EVENTS = new Set([
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'order.paid',
]);

const SUPPORTED_REFUND_EVENTS = new Set([
  'refund.created',
  'refund.processed',
  'refund.failed',
]);

const uuidSchema = z.string().uuid();

const paymentEntitySchema = z.object({
  id: z.string().min(6).max(64),
  order_id: z.string().min(6).max(64),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  status: z.string().min(1).max(32),
  method: z.string().max(32).nullable().optional(),
  error_code: z.string().max(128).nullable().optional(),
  error_description: z.string().max(500).nullable().optional(),
  notes: z.record(z.string(), z.unknown()).nullable().optional(),
});

const orderEntitySchema = z.object({
  id: z.string().min(6).max(64),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  status: z.string().min(1).max(32),
  receipt: z.string().max(64).nullable().optional(),
  notes: z.record(z.string(), z.unknown()).nullable().optional(),
});

const refundEntitySchema = z.object({
  id: z.string().min(6).max(64),
  payment_id: z.string().min(6).max(64),
  amount: z.number().int().positive(),
  currency: z.string().length(3),
  status: z.enum(['pending', 'processed', 'failed']),
  receipt: z.string().max(64).nullable().optional(),
  notes: z.record(z.string(), z.unknown()).nullable().optional(),
  speed_processed: z.string().max(32).nullable().optional(),
});

/**
 * Strip sensitive PII/card/bank fields before persisting webhook event metadata.
 */
function sanitizeWebhookPayload(parsed) {
  const safe = {
    event: typeof parsed.event === 'string' ? parsed.event : 'unknown',
    entity: typeof parsed.entity === 'string' ? parsed.entity : 'event',
    contains: Array.isArray(parsed.contains) ? parsed.contains.slice(0, 10) : [],
    payload: {},
  };

  const pmt = parsed.payload && parsed.payload.payment && parsed.payload.payment.entity;
  if (pmt && typeof pmt === 'object') {
    safe.payload.payment = {
      entity: {
        id: pmt.id || null,
        order_id: pmt.order_id || null,
        amount: pmt.amount ?? null,
        currency: pmt.currency || null,
        status: pmt.status || null,
        method: pmt.method || null,
        error_code: pmt.error_code ? String(pmt.error_code).slice(0, 64) : null,
      },
    };
  }

  const ord = parsed.payload && parsed.payload.order && parsed.payload.order.entity;
  if (ord && typeof ord === 'object') {
    safe.payload.order = {
      entity: {
        id: ord.id || null,
        amount: ord.amount ?? null,
        currency: ord.currency || null,
        status: ord.status || null,
        receipt: ord.receipt || null,
      },
    };
  }

  const rfnd = parsed.payload && parsed.payload.refund && parsed.payload.refund.entity;
  if (rfnd && typeof rfnd === 'object') {
    safe.payload.refund = {
      entity: {
        id: rfnd.id || null,
        payment_id: rfnd.payment_id || null,
        amount: rfnd.amount ?? null,
        currency: rfnd.currency || null,
        status: rfnd.status || null,
        speed_processed: rfnd.speed_processed || null,
      },
    };
  }

  return safe;
}

async function findOrReconcileOrder(tx, { rzpOrderId, amount, currency, receipt = null, localOrderIdHint = null }) {
  const direct = await tx.order.findUnique({
    where: { razorpayOrderId: rzpOrderId },
    include: { plan: true },
  });
  if (direct) {
    return { order: direct, reconciled: false };
  }

  let candidate = null;
  if (receipt) {
    candidate = await tx.order.findUnique({
      where: { receipt },
      include: { plan: true },
    });
  } else if (localOrderIdHint && uuidSchema.safeParse(localOrderIdHint).success) {
    candidate = await tx.order.findUnique({
      where: { id: localOrderIdHint },
      include: { plan: true },
    });
  }

  if (!candidate) {
    return { order: null, reconciled: false };
  }

  const canAttach =
    candidate.razorpayOrderId === null &&
    (candidate.status === 'PROVIDER_UNKNOWN' || candidate.status === 'CREATING') &&
    candidate.amountPaise === amount &&
    candidate.currency === currency &&
    (!receipt || candidate.receipt === receipt);

  if (!canAttach) {
    return { order: null, reconciled: false };
  }

  return { order: candidate, reconciled: true };
}

async function findLocalRefundForWebhook(tx, { paymentId, refundEntity }) {
  const byRzpId = await tx.refund.findUnique({
    where: { razorpayRefundId: refundEntity.id },
  });
  if (byRzpId) {
    return byRzpId;
  }

  // Handle webhook arriving BEFORE the refund API HTTP response returns:
  // match local reservation row via notes.local_refund_id or receipt UUID.
  const localHint =
    (refundEntity.notes && typeof refundEntity.notes.local_refund_id === 'string'
      ? refundEntity.notes.local_refund_id
      : null) ||
    (typeof refundEntity.receipt === 'string' ? refundEntity.receipt : null);

  if (localHint && uuidSchema.safeParse(localHint).success) {
    const byLocalId = await tx.refund.findUnique({ where: { id: localHint } });
    if (byLocalId && byLocalId.paymentId === paymentId) {
      return byLocalId;
    }
  }

  return null;
}

function createWebhooksRouter({ prisma, env }) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    if (!isWebhookConfigured(env)) {
      return res.status(503).json({
        error: 'Webhook verification is not configured.',
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }

    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({
        error: 'Raw JSON request body is required.',
        code: 'INVALID_BODY',
      });
    }

    const signature = req.get('x-razorpay-signature');
    const isValidSig = verifyWebhookSignature({
      rawBodyBuffer: req.body,
      signature,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    });

    if (!isValidSig) {
      return res.status(401).json({
        error: 'Invalid webhook signature.',
        code: 'INVALID_WEBHOOK_SIGNATURE',
      });
    }

    const rawEventId = req.get('x-razorpay-event-id');
    const eventId = typeof rawEventId === 'string' ? rawEventId.trim() : '';
    if (!eventId || eventId.length > 128) {
      return res.status(400).json({
        error: 'Missing or invalid x-razorpay-event-id header.',
        code: 'MISSING_EVENT_ID',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).json({
        error: 'Malformed webhook JSON payload.',
        code: 'INVALID_JSON',
      });
    }

    if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string' || !parsed.event) {
      return res.status(400).json({
        error: 'Invalid webhook event payload.',
        code: 'INVALID_PAYLOAD',
      });
    }

    const eventType = parsed.event.trim();
    const payloadSha256 = crypto.createHash('sha256').update(req.body).digest('hex');
    const safePayload = sanitizeWebhookPayload(parsed);

    try {
      const result = await prisma.$transaction(async (tx) => {
        const eventRow = await tx.webhookEvent.create({
          data: {
            eventId,
            eventType,
            payloadSha256,
            payloadJson: safePayload,
            status: 'RECEIVED',
          },
        });

        // Refund webhook lifecycle (Phase 4).
        if (SUPPORTED_REFUND_EVENTS.has(eventType)) {
          const rawRefund = parsed.payload && parsed.payload.refund && parsed.payload.refund.entity;
          const parsedRefund = refundEntitySchema.safeParse(rawRefund);
          if (!parsedRefund.success) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'invalid_refund_entity', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'invalid_refund_entity', eventId, eventType };
          }
          const refundEntity = parsedRefund.data;

          // Validate event type vs provider status consistency.
          if (eventType === 'refund.processed' && refundEntity.status !== 'processed') {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'unexpected_refund_status', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'unexpected_refund_status', eventId, eventType };
          }
          if (eventType === 'refund.failed' && refundEntity.status !== 'failed') {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'unexpected_refund_status', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'unexpected_refund_status', eventId, eventType };
          }

          const payment = await tx.payment.findUnique({
            where: { razorpayPaymentId: refundEntity.payment_id },
          });
          if (!payment) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'payment_not_found', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'payment_not_found', eventId, eventType };
          }

          if (
            refundEntity.currency !== payment.currency ||
            refundEntity.amount > payment.amountPaise
          ) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'refund_payload_mismatch', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'refund_payload_mismatch', eventId, eventType };
          }

          const localRefund = await findLocalRefundForWebhook(tx, {
            paymentId: payment.id,
            refundEntity,
          });
          if (!localRefund) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'refund_not_found', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'refund_not_found', eventId, eventType };
          }

          if (
            localRefund.paymentId !== payment.id ||
            localRefund.amountPaise !== refundEntity.amount
          ) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'refund_amount_or_payment_mismatch', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'refund_amount_or_payment_mismatch', eventId, eventType };
          }

          const targetStatus =
            eventType === 'refund.processed'
              ? 'PROCESSED'
              : eventType === 'refund.failed'
                ? 'FAILED'
                : mapProviderRefundStatus(refundEntity.status);

          const updated = await applyRefundUpdate(tx, {
            refundId: localRefund.id,
            paymentId: payment.id,
            razorpayRefundId: refundEntity.id,
            targetStatus,
            errorMessage: targetStatus === 'FAILED' ? 'Refund failed at payment provider' : null,
            clearUnknown: true,
          });

          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'PROCESSED', processedAt: new Date() },
          });

          return {
            status: 'processed',
            eventId,
            eventType,
            refundStatus: updated.refund.status,
            paymentStatus: updated.payment.status,
            subscriptionRevoked: updated.subscriptionRevoked,
          };
        }

        // Ignore unrelated events.
        if (!SUPPORTED_PAYMENT_EVENTS.has(eventType)) {
          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'IGNORED', errorMessage: 'unsupported_event_type', processedAt: new Date() },
          });
          return { status: 'ignored', reason: 'unsupported_event_type', eventId, eventType };
        }

        const rawPayment = parsed.payload && parsed.payload.payment && parsed.payload.payment.entity;
        const parsedPayment = paymentEntitySchema.safeParse(rawPayment);
        if (!parsedPayment.success) {
          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'IGNORED', errorMessage: 'invalid_payment_entity', processedAt: new Date() },
          });
          return { status: 'ignored', reason: 'invalid_payment_entity', eventId, eventType };
        }
        const paymentEntity = parsedPayment.data;

        let orderEntity = null;
        if (eventType === 'order.paid') {
          const rawOrder = parsed.payload && parsed.payload.order && parsed.payload.order.entity;
          const parsedOrder = orderEntitySchema.safeParse(rawOrder);
          if (
            !parsedOrder.success ||
            parsedOrder.data.status !== 'paid' ||
            parsedOrder.data.id !== paymentEntity.order_id ||
            parsedOrder.data.amount !== paymentEntity.amount ||
            parsedOrder.data.currency !== paymentEntity.currency ||
            paymentEntity.status !== 'captured'
          ) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'invalid_order_paid_payload', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'invalid_order_paid_payload', eventId, eventType };
          }
          orderEntity = parsedOrder.data;
        }

        const expectedPaymentStatus =
          eventType === 'payment.authorized'
            ? 'authorized'
            : eventType === 'payment.failed'
              ? 'failed'
              : 'captured';

        if (paymentEntity.status !== expectedPaymentStatus) {
          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'IGNORED', errorMessage: 'unexpected_payment_status', processedAt: new Date() },
          });
          return { status: 'ignored', reason: 'unexpected_payment_status', eventId, eventType };
        }

        const localOrderIdHint =
          (orderEntity && orderEntity.notes && orderEntity.notes.local_order_id) ||
          (paymentEntity.notes && paymentEntity.notes.local_order_id) ||
          null;

        const { order, reconciled } = await findOrReconcileOrder(tx, {
          rzpOrderId: paymentEntity.order_id,
          amount: paymentEntity.amount,
          currency: paymentEntity.currency,
          receipt: orderEntity ? orderEntity.receipt || null : null,
          localOrderIdHint: typeof localOrderIdHint === 'string' ? localOrderIdHint : null,
        });

        if (!order) {
          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'IGNORED', errorMessage: 'order_not_found', processedAt: new Date() },
          });
          return { status: 'ignored', reason: 'order_not_found', eventId, eventType };
        }

        if (
          order.amountPaise !== paymentEntity.amount ||
          order.currency !== paymentEntity.currency
        ) {
          await tx.webhookEvent.update({
            where: { id: eventRow.id },
            data: { status: 'IGNORED', errorMessage: 'amount_or_currency_mismatch', processedAt: new Date() },
          });
          return { status: 'ignored', reason: 'amount_or_currency_mismatch', eventId, eventType };
        }

        if (eventType === 'payment.captured' || eventType === 'order.paid') {
          const outcome = await settleCapturedPayment(tx, {
            orderId: order.id,
            planDurationDays: order.plan.durationDays,
            razorpayOrderId: paymentEntity.order_id,
            razorpayPaymentId: paymentEntity.id,
            method: paymentEntity.method || null,
            signatureVerified: true,
          });
          if (outcome.paymentConflict) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'payment_order_conflict', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'payment_order_conflict', eventId, eventType };
          }
        } else if (eventType === 'payment.authorized') {
          const outcome = await recordAuthorizedPayment(tx, {
            orderId: order.id,
            razorpayOrderId: paymentEntity.order_id,
            razorpayPaymentId: paymentEntity.id,
            method: paymentEntity.method || null,
            signatureVerified: true,
          });
          if (outcome.paymentConflict) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'payment_order_conflict', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'payment_order_conflict', eventId, eventType };
          }
        } else if (eventType === 'payment.failed') {
          const outcome = await recordFailedPayment(tx, {
            orderId: order.id,
            razorpayOrderId: paymentEntity.order_id,
            razorpayPaymentId: paymentEntity.id,
            method: paymentEntity.method || null,
            errorCode: paymentEntity.error_code || null,
            errorDescription: paymentEntity.error_description || null,
            signatureVerified: true,
          });
          if (outcome.paymentConflict) {
            await tx.webhookEvent.update({
              where: { id: eventRow.id },
              data: { status: 'IGNORED', errorMessage: 'payment_order_conflict', processedAt: new Date() },
            });
            return { status: 'ignored', reason: 'payment_order_conflict', eventId, eventType };
          }
        }

        await tx.webhookEvent.update({
          where: { id: eventRow.id },
          data: { status: 'PROCESSED', processedAt: new Date() },
        });

        return { status: 'processed', eventId, eventType, reconciled };
      });

      return res.status(200).json(result);
    } catch (err) {
      if (err && err.code === 'P2002') {
        const existing = await prisma.webhookEvent
          .findUnique({
            where: { eventId },
            select: { status: true, eventType: true },
          })
          .catch(() => null);

        if (existing && (existing.status === 'PROCESSED' || existing.status === 'IGNORED')) {
          return res.status(200).json({
            status: 'duplicate_ignored',
            eventId,
            eventType: existing.eventType,
          });
        }
      }

      return res.status(500).json({
        error: 'Temporary error processing webhook event.',
        code: 'WEBHOOK_RETRYABLE_ERROR',
      });
    }
  });

  return router;
}

module.exports = {
  createWebhooksRouter,
};
