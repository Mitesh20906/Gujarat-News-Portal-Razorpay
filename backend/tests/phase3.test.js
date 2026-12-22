const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { loadEnv, assertIsolatedTestDatabase } = require('../src/config/env');
const { createApp } = require('../src/app');

const TEST_ENV_FILE = path.resolve(__dirname, '../.env.test');
const rawTestEnv = fs.existsSync(TEST_ENV_FILE)
  ? dotenv.parse(fs.readFileSync(TEST_ENV_FILE))
  : process.env;

assertIsolatedTestDatabase(rawTestEnv.DATABASE_URL);

const TEST_ENV = loadEnv({
  ...rawTestEnv,
  NODE_ENV: 'test',
  PORT: '5004',
  FRONTEND_URL: 'http://localhost:3004',
  RAZORPAY_KEY_ID: 'rzp_test_mock_phase3',
  RAZORPAY_KEY_SECRET: 'mock_phase3_api_key_secret_only',
  RAZORPAY_WEBHOOK_SECRET: 'mock_phase3_dedicated_webhook_secret',
});

function signWebhook(rawBody, secret = TEST_ENV.RAZORPAY_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function signCheckout(rzpOrderId, rzpPaymentId, secret = TEST_ENV.RAZORPAY_KEY_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${rzpOrderId}|${rzpPaymentId}`)
    .digest('hex');
}

function extractCookie(setCookies, name) {
  const match = (setCookies || []).find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0].slice(name.length + 1) : null;
}

function buildPaymentPayload(event, overrides = {}) {
  return {
    entity: 'event',
    account_id: 'acc_test_001',
    event,
    contains: ['payment'],
    payload: {
      payment: {
        entity: {
          id: 'pay_WH_001',
          entity: 'payment',
          order_id: 'order_WH_001',
          amount: 9900,
          currency: 'INR',
          status:
            event === 'payment.authorized'
              ? 'authorized'
              : event === 'payment.failed'
                ? 'failed'
                : 'captured',
          method: 'upi',
          email: 'pii.should.strip@example.com',
          contact: '+919999999999',
          vpa: 'success@razorpay',
          ...overrides,
        },
      },
    },
  };
}

function buildOrderPaidPayload({ orderOverrides = {}, paymentOverrides = {} } = {}) {
  return {
    entity: 'event',
    account_id: 'acc_test_001',
    event: 'order.paid',
    contains: ['payment', 'order'],
    payload: {
      order: {
        entity: {
          id: 'order_WH_001',
          entity: 'order',
          amount: 9900,
          amount_paid: 9900,
          amount_due: 0,
          currency: 'INR',
          receipt: 'gnp_test_receipt_001',
          status: 'paid',
          notes: {},
          ...orderOverrides,
        },
      },
      payment: {
        entity: {
          id: 'pay_WH_001',
          entity: 'payment',
          order_id: 'order_WH_001',
          amount: 9900,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          ...paymentOverrides,
        },
      },
    },
  };
}

async function cleanupPhase3(prisma, emails, eventPrefix) {
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length > 0) {
    await prisma.refund.deleteMany({ where: { order: { userId: { in: ids } } } });
    await prisma.subscription.deleteMany({ where: { userId: { in: ids } } });
    await prisma.payment.deleteMany({ where: { userId: { in: ids } } });
    await prisma.order.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.webhookEvent.deleteMany({
    where: { eventId: { startsWith: eventPrefix } },
  });
}

describe('Phase 3 — Secure Razorpay Webhooks & Failure Handling (PostgreSQL)', () => {
  const USER_EMAIL = 'phase3.reader@example.com';
  const EVENT_PREFIX = 'evt_p3_';

  let prisma;
  let mockRazorpay;
  let app;
  let monthlyPlan;
  let userAuth;

  async function registerUser() {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Webhook Reader',
      email: USER_EMAIL,
      password: 'StrongPassword!123',
    });
    expect(res.status).toBe(201);
    const session = extractCookie(res.headers['set-cookie'], 'gnp_session');
    const csrf = extractCookie(res.headers['set-cookie'], 'gnp_csrf');
    return {
      user: res.body.user,
      cookies: [`gnp_session=${session}`, `gnp_csrf=${csrf}`],
      csrf,
    };
  }

  async function createOrderForTest(rzpOrderId, idemKey) {
    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
    });
    const res = await request(app)
      .post('/api/orders')
      .set('Origin', TEST_ENV.FRONTEND_URL)
      .set('Cookie', userAuth.cookies)
      .set('X-CSRF-Token', userAuth.csrf)
      .send({ planId: monthlyPlan.id, idempotencyKey: idemKey });
    expect(res.status).toBe(201);
    return res.body.order;
  }

  function postRawWebhook(rawBody, { eventId, signature }) {
    const req = request(app)
      .post('/api/webhooks/razorpay')
      .set('Content-Type', 'application/json');
    if (eventId !== undefined) req.set('x-razorpay-event-id', eventId);
    if (signature !== undefined) req.set('X-Razorpay-Signature', signature);
    return req.send(rawBody);
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_ENV.DATABASE_URL } } });
    monthlyPlan = await prisma.plan.upsert({
      where: { code: 'MONTHLY_PASS' },
      update: { isActive: true, amountPaise: 9900, currency: 'INR', durationDays: 30 },
      create: {
        code: 'MONTHLY_PASS',
        nameGu: 'માસિક ડિજિટલ પાસ',
        nameEn: 'Monthly Digital Pass',
        descriptionGu: '૩૦ દિવસ માટે એક-વખતની ઍક્સેસ.',
        amountPaise: 9900,
        currency: 'INR',
        durationDays: 30,
        isActive: true,
      },
    });
  });

  beforeEach(async () => {
    await cleanupPhase3(prisma, [USER_EMAIL], EVENT_PREFIX);
    mockRazorpay = {
      orders: { create: jest.fn(), all: jest.fn() },
      payments: { fetch: jest.fn() },
    };
    app = createApp({
      prisma,
      env: TEST_ENV,
      razorpayClient: mockRazorpay,
      loginRateLimitMax: 50,
      orderRateLimitMax: 50,
      paymentRateLimitMax: 50,
    });
    userAuth = await registerUser();
  });

  afterAll(async () => {
    await cleanupPhase3(prisma, [USER_EMAIL], EVENT_PREFIX);
    await prisma.$disconnect();
  });

  test('enforces raw-body HMAC signature using dedicated RAZORPAY_WEBHOOK_SECRET and requires event ID', async () => {
    const order = await createOrderForTest('order_P3_SIG_01', 'idem_p3_sig_0001');
    const prettyRaw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_SIG_01',
        order_id: order.razorpayOrderId,
      }),
      null,
      2
    );
    const compactRaw = JSON.stringify(JSON.parse(prettyRaw));

    // Missing signature rejected
    const missingSig = await postRawWebhook(prettyRaw, { eventId: 'evt_p3_sig_1' });
    expect(missingSig.status).toBe(401);

    // Signed with API KEY SECRET (wrong secret!) rejected
    const apiKeySig = await postRawWebhook(prettyRaw, {
      eventId: 'evt_p3_sig_2',
      signature: signWebhook(prettyRaw, TEST_ENV.RAZORPAY_KEY_SECRET),
    });
    expect(apiKeySig.status).toBe(401);

    // Whitespace tampering (signature of pretty JSON sent with compact JSON) rejected
    const tamperedBytes = await postRawWebhook(compactRaw, {
      eventId: 'evt_p3_sig_3',
      signature: signWebhook(prettyRaw),
    });
    expect(tamperedBytes.status).toBe(401);

    // Missing x-razorpay-event-id rejected
    const missingEvtId = await postRawWebhook(prettyRaw, {
      signature: signWebhook(prettyRaw),
    });
    expect(missingEvtId.status).toBe(400);
    expect(missingEvtId.body.code).toBe('MISSING_EVENT_ID');

    // Exact raw bytes with valid signature succeed without user auth or CSRF cookie
    const valid = await postRawWebhook(prettyRaw, {
      eventId: 'evt_p3_sig_ok',
      signature: signWebhook(prettyRaw),
    });
    expect(valid.status).toBe(200);
    expect(valid.body.status).toBe('processed');

    // Verify PII stripped from stored webhook_events.payload_json
    const storedEvt = await prisma.webhookEvent.findUnique({ where: { eventId: 'evt_p3_sig_ok' } });
    expect(storedEvt.status).toBe('PROCESSED');
    expect(JSON.stringify(storedEvt.payloadJson)).not.toContain('pii.should.strip@example.com');
    expect(JSON.stringify(storedEvt.payloadJson)).not.toContain('+919999999999');
  });

  test('rejects webhook configuration when RAZORPAY_WEBHOOK_SECRET equals RAZORPAY_KEY_SECRET', async () => {
    const badEnv = Object.freeze({
      ...TEST_ENV,
      RAZORPAY_WEBHOOK_SECRET: TEST_ENV.RAZORPAY_KEY_SECRET,
    });
    const badApp = createApp({ prisma, env: badEnv, razorpayClient: mockRazorpay });
    const raw = JSON.stringify(buildPaymentPayload('payment.captured'));
    const res = await request(badApp)
      .post('/api/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-event-id', 'evt_p3_same_secret')
      .set('X-Razorpay-Signature', signWebhook(raw, badEnv.RAZORPAY_WEBHOOK_SECRET))
      .send(raw);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('WEBHOOK_NOT_CONFIGURED');
  });

  test('handles sequential and simultaneous duplicate webhook events idempotently', async () => {
    const order = await createOrderForTest('order_P3_DUP_01', 'idem_p3_dup_0001');
    const raw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_DUP_01',
        order_id: order.razorpayOrderId,
      })
    );
    const sig = signWebhook(raw);

    const [r1, r2, r3] = await Promise.all([
      postRawWebhook(raw, { eventId: 'evt_p3_dup_same', signature: sig }),
      postRawWebhook(raw, { eventId: 'evt_p3_dup_same', signature: sig }),
      postRawWebhook(raw, { eventId: 'evt_p3_dup_same', signature: sig }),
    ]);

    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    const statuses = [r1.body.status, r2.body.status, r3.body.status].sort();
    expect(statuses).toEqual(['duplicate_ignored', 'duplicate_ignored', 'processed']);

    // Sequential duplicate replay
    const seqDup = await postRawWebhook(raw, { eventId: 'evt_p3_dup_same', signature: sig });
    expect(seqDup.status).toBe(200);
    expect(seqDup.body.status).toBe('duplicate_ignored');

    expect(await prisma.webhookEvent.count({ where: { eventId: 'evt_p3_dup_same' } })).toBe(1);
    expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(1);
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(1);
  });

  test('authorized-only does not activate subscription; out-of-order events never regress CAPTURED/PAID', async () => {
    const order = await createOrderForTest('order_P3_OOO_01', 'idem_p3_ooo_0001');

    // 1. payment.authorized -> no subscription
    const authRaw = JSON.stringify(
      buildPaymentPayload('payment.authorized', {
        id: 'pay_P3_OOO_01',
        order_id: order.razorpayOrderId,
      })
    );
    const authRes = await postRawWebhook(authRaw, {
      eventId: 'evt_p3_ooo_auth',
      signature: signWebhook(authRaw),
    });
    expect(authRes.status).toBe(200);
    expect(authRes.body.status).toBe('processed');
    expect((await prisma.payment.findUnique({ where: { razorpayPaymentId: 'pay_P3_OOO_01' } })).status).toBe('AUTHORIZED');
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(0);

    // 2. payment.captured -> activates 1 subscription
    const capRaw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_OOO_01',
        order_id: order.razorpayOrderId,
      })
    );
    const capRes = await postRawWebhook(capRaw, {
      eventId: 'evt_p3_ooo_cap',
      signature: signWebhook(capRaw),
    });
    expect(capRes.status).toBe(200);
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(1);

    // 3. Late out-of-order payment.failed MUST NOT regress CAPTURED / PAID
    const failRaw = JSON.stringify(
      buildPaymentPayload('payment.failed', {
        id: 'pay_P3_OOO_01',
        order_id: order.razorpayOrderId,
        error_code: 'LATE_FAIL',
        error_description: 'Delayed webhook',
      })
    );
    const failRes = await postRawWebhook(failRaw, {
      eventId: 'evt_p3_ooo_fail',
      signature: signWebhook(failRaw),
    });
    expect(failRes.status).toBe(200);

    // 4. Late out-of-order payment.authorized MUST NOT regress CAPTURED / PAID
    const lateAuthRaw = JSON.stringify(
      buildPaymentPayload('payment.authorized', {
        id: 'pay_P3_OOO_01',
        order_id: order.razorpayOrderId,
      })
    );
    await postRawWebhook(lateAuthRaw, {
      eventId: 'evt_p3_ooo_auth_late',
      signature: signWebhook(lateAuthRaw),
    });

    expect((await prisma.payment.findUnique({ where: { razorpayPaymentId: 'pay_P3_OOO_01' } })).status).toBe('CAPTURED');
    expect((await prisma.order.findUnique({ where: { id: order.id } })).status).toBe('PAID');
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(1);
  });

  test('simultaneous checkout verify, payment.captured, and order.paid create exactly one subscription', async () => {
    const order = await createOrderForTest('order_P3_RACE_01', 'idem_p3_race_0001');
    const payId = 'pay_P3_RACE_01';

    mockRazorpay.payments.fetch.mockResolvedValue({
      id: payId,
      order_id: order.razorpayOrderId,
      amount: 9900,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    });

    const capRaw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: payId,
        order_id: order.razorpayOrderId,
      })
    );
    const orderPaidRaw = JSON.stringify(
      buildOrderPaidPayload({
        orderOverrides: { id: order.razorpayOrderId, receipt: order.receipt },
        paymentOverrides: { id: payId, order_id: order.razorpayOrderId },
      })
    );

    const [verifyRes, capRes, paidRes] = await Promise.all([
      request(app)
        .post('/api/payments/verify')
        .set('Origin', TEST_ENV.FRONTEND_URL)
        .set('Cookie', userAuth.cookies)
        .set('X-CSRF-Token', userAuth.csrf)
        .send({
          orderId: order.id,
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId: payId,
          razorpaySignature: signCheckout(order.razorpayOrderId, payId),
        }),
      postRawWebhook(capRaw, { eventId: 'evt_p3_race_cap', signature: signWebhook(capRaw) }),
      postRawWebhook(orderPaidRaw, {
        eventId: 'evt_p3_race_paid',
        signature: signWebhook(orderPaidRaw),
      }),
    ]);

    expect(verifyRes.status).toBe(200);
    expect(capRes.status).toBe(200);
    expect(paidRes.status).toBe(200);
    expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(1);
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(1);
  });

  test('rolls back webhook_events row on transient DB failure so Razorpay retry succeeds', async () => {
    const order = await createOrderForTest('order_P3_ROLL_01', 'idem_p3_roll_0001');
    const raw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_ROLL_01',
        order_id: order.razorpayOrderId,
      })
    );
    const sig = signWebhook(raw);

    // Force the first transaction to throw AFTER executing the callback work so PostgreSQL rolls back.
    const origTx = prisma.$transaction.bind(prisma);
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn) => {
      await origTx(async (tx) => {
        await fn(tx);
        throw new Error('simulated transient DB outage secret');
      });
    });

    const first = await postRawWebhook(raw, { eventId: 'evt_p3_retry_01', signature: sig });
    expect(first.status).toBe(500);
    expect(first.body.code).toBe('WEBHOOK_RETRYABLE_ERROR');
    expect(JSON.stringify(first.body)).not.toContain('secret');
    spy.mockRestore();

    // Confirm rollback: event was NOT permanently stored and subscription was NOT created.
    expect(await prisma.webhookEvent.findUnique({ where: { eventId: 'evt_p3_retry_01' } })).toBeNull();
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(0);

    // Retry succeeds cleanly!
    const retry = await postRawWebhook(raw, { eventId: 'evt_p3_retry_01', signature: sig });
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('processed');
    expect(await prisma.subscription.count({ where: { orderId: order.id } })).toBe(1);
  });

  test('ignores unknown orders, mismatched amounts/currencies, and deferred refund events safely', async () => {
    const order = await createOrderForTest('order_P3_IGN_01', 'idem_p3_ign_0001');

    // Unknown order
    const unknownRaw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_UNK_01',
        order_id: 'order_UNKNOWN_999',
      })
    );
    const unknownRes = await postRawWebhook(unknownRaw, {
      eventId: 'evt_p3_ign_unknown',
      signature: signWebhook(unknownRaw),
    });
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body.status).toBe('ignored');
    expect(unknownRes.body.reason).toBe('order_not_found');

    // Amount mismatch
    const mismatchRaw = JSON.stringify(
      buildPaymentPayload('payment.captured', {
        id: 'pay_P3_MIS_01',
        order_id: order.razorpayOrderId,
        amount: 100,
      })
    );
    const mismatchRes = await postRawWebhook(mismatchRaw, {
      eventId: 'evt_p3_ign_amount',
      signature: signWebhook(mismatchRaw),
    });
    expect(mismatchRes.status).toBe(200);
    expect(mismatchRes.body.status).toBe('ignored');
    expect(mismatchRes.body.reason).toBe('amount_or_currency_mismatch');

    // Unmatched refund event (no matching payment/refund in DB) is safely ignored
    const refundRaw = JSON.stringify({
      entity: 'event',
      event: 'refund.processed',
      contains: ['refund'],
      payload: {
        refund: {
          entity: {
            id: 'rfnd_001',
            payment_id: 'pay_UNKNOWN_001',
            amount: 9900,
            currency: 'INR',
            status: 'processed',
          },
        },
      },
    });
    const refundRes = await postRawWebhook(refundRaw, {
      eventId: 'evt_p3_ign_refund',
      signature: signWebhook(refundRaw),
    });
    expect(refundRes.status).toBe(200);
    expect(refundRes.body.status).toBe('ignored');
    expect(refundRes.body.reason).toBe('payment_not_found');

    expect(await prisma.payment.count({ where: { userId: userAuth.user.id } })).toBe(0);
    expect(await prisma.subscription.count({ where: { userId: userAuth.user.id } })).toBe(0);
  });

  test('safely reconciles PROVIDER_UNKNOWN order via verified order.paid webhook', async () => {
    const unknownOrder = await prisma.order.create({
      data: {
        userId: userAuth.user.id,
        planId: monthlyPlan.id,
        razorpayOrderId: null,
        receipt: 'gnp_ambig_recon_001',
        idempotencyKey: 'idem_p3_ambig_0001',
        amountPaise: 9900,
        currency: 'INR',
        status: 'PROVIDER_UNKNOWN',
      },
    });

    const raw = JSON.stringify(
      buildOrderPaidPayload({
        orderOverrides: {
          id: 'order_P3_RECON_01',
          receipt: unknownOrder.receipt,
          amount: 9900,
          currency: 'INR',
        },
        paymentOverrides: {
          id: 'pay_P3_RECON_01',
          order_id: 'order_P3_RECON_01',
          amount: 9900,
          currency: 'INR',
        },
      })
    );

    const res = await postRawWebhook(raw, {
      eventId: 'evt_p3_recon_01',
      signature: signWebhook(raw),
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('processed');
    expect(res.body.reconciled).toBe(true);

    const refreshed = await prisma.order.findUnique({ where: { id: unknownOrder.id } });
    expect(refreshed.razorpayOrderId).toBe('order_P3_RECON_01');
    expect(refreshed.status).toBe('PAID');
    expect(await prisma.subscription.count({ where: { orderId: unknownOrder.id } })).toBe(1);
  });
});
