const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { loadEnv, assertIsolatedTestDatabase } = require('../src/config/env');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/lib/crypto');
const { createRefundHttpClient } = require('../src/lib/razorpay');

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
  RAZORPAY_KEY_ID: 'rzp_test_mock_phase4',
  RAZORPAY_KEY_SECRET: 'mock_phase4_api_key_secret_only',
  RAZORPAY_WEBHOOK_SECRET: 'mock_phase4_dedicated_webhook_secret',
});

function signWebhook(rawBody, secret = TEST_ENV.RAZORPAY_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function signCheckout(rzpOrderId, rzpPaymentId) {
  return crypto
    .createHmac('sha256', TEST_ENV.RAZORPAY_KEY_SECRET)
    .update(`${rzpOrderId}|${rzpPaymentId}`)
    .digest('hex');
}

function extractCookie(setCookies, name) {
  const match = (setCookies || []).find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0].slice(name.length + 1) : null;
}

function buildRefundWebhook(event, entityOverrides = {}) {
  const defaultStatus =
    event === 'refund.processed' ? 'processed' : event === 'refund.failed' ? 'failed' : 'pending';
  return {
    entity: 'event',
    event,
    contains: ['refund'],
    payload: {
      refund: {
        entity: {
          id: 'rfnd_DEFAULT_01',
          entity: 'refund',
          amount: 4000,
          currency: 'INR',
          payment_id: 'pay_P4_DEFAULT',
          status: defaultStatus,
          speed_processed: 'normal',
          notes: {},
          ...entityOverrides,
        },
      },
    },
  };
}

async function cleanupPhase4(prisma, emails, eventPrefix) {
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length > 0) {
    await prisma.refund.deleteMany({
      where: { OR: [{ initiatedById: { in: ids } }, { order: { userId: { in: ids } } }] },
    });
    await prisma.subscription.deleteMany({ where: { userId: { in: ids } } });
    await prisma.payment.deleteMany({ where: { userId: { in: ids } } });
    await prisma.order.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.webhookEvent.deleteMany({
    where: { eventId: { startsWith: eventPrefix } },
  });
}

describe('Phase 4 — Refund HTTP Client (Built-in fetch + X-Refund-Idempotency)', () => {
  test('sends Basic Auth and X-Refund-Idempotency header and enforces timeout', async () => {
    const fakeFetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 'rfnd_FETCH_01', status: 'pending' }),
    });

    const client = createRefundHttpClient({
      keyId: 'rzp_test_abc',
      keySecret: 'sec_xyz',
      fetchImpl: fakeFetch,
      timeoutMs: 500,
    });

    const res = await client.createRefund({
      razorpayPaymentId: 'pay_123',
      idempotencyKey: 'idem_refund_key_001',
      body: { amount: 5000, speed: 'normal' },
    });

    expect(res.ok).toBe(true);
    expect(res.data.id).toBe('rfnd_FETCH_01');
    const [calledUrl, opts] = fakeFetch.mock.calls[0];
    expect(calledUrl).toBe('https://api.razorpay.com/v1/payments/pay_123/refund');
    expect(opts.method).toBe('POST');
    expect(opts.headers['X-Refund-Idempotency']).toBe('idem_refund_key_001');
    expect(opts.headers.Authorization).toBe(
      `Basic ${Buffer.from('rzp_test_abc:sec_xyz').toString('base64')}`
    );

    // Timeout aborts via AbortController
    const slowFetch = jest.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('Aborted')));
        })
    );
    const slowClient = createRefundHttpClient({
      keyId: 'rzp_test_abc',
      keySecret: 'sec_xyz',
      fetchImpl: slowFetch,
      timeoutMs: 30,
    });
    await expect(
      slowClient.createRefund({
        razorpayPaymentId: 'pay_123',
        idempotencyKey: 'idem_timeout_001',
        body: { amount: 5000 },
      })
    ).rejects.toThrow(/Aborted/);
  });
});

describe('Phase 4 — Admin Refunds, Concurrency, Webhooks & History (PostgreSQL)', () => {
  const ADMIN_EMAIL = 'phase4.admin@example.com';
  const USER_A_EMAIL = 'phase4.user.a@example.com';
  const USER_B_EMAIL = 'phase4.user.b@example.com';
  const ALL_EMAILS = [ADMIN_EMAIL, USER_A_EMAIL, USER_B_EMAIL];
  const EVENT_PREFIX = 'evt_p4_';

  let prisma;
  let mockRazorpay;
  let mockRefundHttp;
  let app;
  let monthlyPlan;
  let adminAuth;
  let userAAuth;
  let userBAuth;

  async function loginCookie(email, password) {
    const res = await request(app).post('/api/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    const session = extractCookie(res.headers['set-cookie'], 'gnp_session');
    const csrf = extractCookie(res.headers['set-cookie'], 'gnp_csrf');
    return {
      user: res.body.user,
      cookies: [`gnp_session=${session}`, `gnp_csrf=${csrf}`],
      csrf,
    };
  }

  async function registerUser(name, email) {
    const res = await request(app).post('/api/auth/register').send({
      name,
      email,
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

  function postAuth(urlPath, auth, body) {
    return request(app)
      .post(urlPath)
      .set('Origin', TEST_ENV.FRONTEND_URL)
      .set('Cookie', auth.cookies)
      .set('X-CSRF-Token', auth.csrf)
      .send(body);
  }

  function postWebhook(payload, eventId) {
    const raw = JSON.stringify(payload);
    return request(app)
      .post('/api/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-event-id', eventId)
      .set('X-Razorpay-Signature', signWebhook(raw))
      .send(raw);
  }

  async function createCapturedPaymentForUser(auth, suffix) {
    const rzpOrderId = `order_P4_${suffix}`;
    const rzpPaymentId = `pay_P4_${suffix}`;
    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
    });
    const orderRes = await postAuth('/api/orders', auth, {
      planId: monthlyPlan.id,
      idempotencyKey: `idem_ord_p4_${suffix}`,
    });
    expect(orderRes.status).toBe(201);
    const order = orderRes.body.order;

    mockRazorpay.payments.fetch.mockResolvedValueOnce({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    });
    const verifyRes = await postAuth('/api/payments/verify', auth, {
      orderId: order.id,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: rzpPaymentId,
      razorpaySignature: signCheckout(rzpOrderId, rzpPaymentId),
    });
    expect(verifyRes.status).toBe(200);
    return {
      order,
      payment: verifyRes.body.payment,
      subscription: verifyRes.body.subscription,
    };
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
    await cleanupPhase4(prisma, ALL_EMAILS, EVENT_PREFIX);
    mockRazorpay = {
      orders: { create: jest.fn(), all: jest.fn() },
      payments: { fetch: jest.fn() },
    };
    mockRefundHttp = {
      createRefund: jest.fn(),
      listRefunds: jest.fn(),
    };
    app = createApp({
      prisma,
      env: TEST_ENV,
      razorpayClient: mockRazorpay,
      refundHttpClient: mockRefundHttp,
      loginRateLimitMax: 50,
      orderRateLimitMax: 50,
      paymentRateLimitMax: 50,
      refundRateLimitMax: 50,
    });

    const adminHash = await hashPassword('AdminStrong!123');
    await prisma.user.create({
      data: {
        name: 'Admin Tester',
        email: ADMIN_EMAIL,
        passwordHash: adminHash,
        role: 'ADMIN',
      },
    });
    adminAuth = await loginCookie(ADMIN_EMAIL, 'AdminStrong!123');
    userAAuth = await registerUser('Reader A', USER_A_EMAIL);
    userBAuth = await registerUser('Reader B', USER_B_EMAIL);
  });

  afterAll(async () => {
    await cleanupPhase4(prisma, ALL_EMAILS, EVENT_PREFIX);
    await prisma.$disconnect();
  });

  test('enforces auth, ADMIN RBAC, CSRF, and input validation on refund & admin listing endpoints', async () => {
    const { payment } = await createCapturedPaymentForUser(userAAuth, 'AUTH01');

    expect((await request(app).get('/api/admin/payments')).status).toBe(401);
    expect(
      (await request(app).get('/api/admin/payments').set('Cookie', userAAuth.cookies)).status
    ).toBe(403);
    expect(
      (
        await postAuth(`/api/admin/payments/${payment.id}/refunds`, userAAuth, {
          amountPaise: 1000,
          idempotencyKey: 'idem_user_forbidden_1',
        })
      ).status
    ).toBe(403);

    // Missing CSRF token for admin POST
    expect(
      (
        await request(app)
          .post(`/api/admin/payments/${payment.id}/refunds`)
          .set('Cookie', adminAuth.cookies)
          .send({ amountPaise: 1000, idempotencyKey: 'idem_nocsrf_admin_1' })
      ).status
    ).toBe(403);

    // Invalid amount (zero, negative, float) and short idempotencyKey rejected
    expect(
      (
        await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
          amountPaise: 0,
          idempotencyKey: 'idem_zero_amt_001',
        })
      ).status
    ).toBe(400);
    expect(
      (
        await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
          amountPaise: 10.5,
          idempotencyKey: 'idem_float_amt_01',
        })
      ).status
    ).toBe(400);
    expect(
      (
        await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
          amountPaise: 1000,
          idempotencyKey: 'short',
        })
      ).status
    ).toBe(400);
    expect(
      (
        await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
          amountPaise: 9901,
          idempotencyKey: 'idem_excess_amt_01',
        })
      ).status
    ).toBe(400);
  });

  test('prevents duplicate idempotency keys, rejects changed payloads, and guards concurrent refunds', async () => {
    const { payment } = await createCapturedPaymentForUser(userAAuth, 'CONC01');

    // Two concurrent ₹60 (6000 paise) refunds on a ₹99 (9900 paise) payment:
    // ONLY ONE may reserve & hit Razorpay!
    mockRefundHttp.createRefund.mockImplementation(
      ({ body }) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: true,
                status: 200,
                data: {
                  id: 'rfnd_CONC_001',
                  payment_id: payment.razorpayPaymentId,
                  amount: body.amount,
                  currency: 'INR',
                  status: 'pending',
                },
              }),
            120
          )
        )
    );

    const [r1, r2] = await Promise.all([
      postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
        amountPaise: 6000,
        idempotencyKey: 'idem_conc_ref_001',
        reason: 'Partial refund A',
      }),
      postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
        amountPaise: 6000,
        idempotencyKey: 'idem_conc_ref_002',
        reason: 'Partial refund B',
      }),
    ]);

    expect(mockRefundHttp.createRefund).toHaveBeenCalledTimes(1);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);

    const rejected = r1.status === 400 ? r1 : r2;
    expect(rejected.body.code).toBe('REFUND_AMOUNT_EXCEEDS_BALANCE');
    expect(rejected.body.remainingPaise).toBe(3900);

    const winner =
      r1.status === 201
        ? { idempotencyKey: 'idem_conc_ref_001', reason: 'Partial refund A' }
        : { idempotencyKey: 'idem_conc_ref_002', reason: 'Partial refund B' };

    // Replaying identical key & payload reuses without calling Razorpay again
    const replay = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 6000,
      idempotencyKey: winner.idempotencyKey,
      reason: winner.reason,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.reused).toBe(true);
    expect(mockRefundHttp.createRefund).toHaveBeenCalledTimes(1);

    // Reusing same key with CHANGED payload (amount/reason) rejected with 409
    const conflict = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 5000,
      idempotencyKey: winner.idempotencyKey,
      reason: winner.reason,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  test('partial refund keeps subscription ACTIVE; duplicate/out-of-order webhooks never double-count; full refund REVOKES subscription', async () => {
    const { payment, subscription } = await createCapturedPaymentForUser(userAAuth, 'LIFE01');

    // 1. Initiate partial refund (₹40 = 4000 paise) -> provider returns pending
    mockRefundHttp.createRefund.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        id: 'rfnd_LIFE_001',
        payment_id: payment.razorpayPaymentId,
        amount: 4000,
        currency: 'INR',
        status: 'pending',
      },
    });
    const partRes = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 4000,
      idempotencyKey: 'idem_life_part_001',
      reason: 'Partial courtesy refund',
    });
    expect(partRes.status).toBe(201);
    expect(partRes.body.refund.status).toBe('CREATED');
    expect(partRes.body.refundedAmountPaise).toBe(0);
    expect(partRes.body.subscriptionRevoked).toBe(false);

    // 2. refund.processed webhook marks PARTIALLY_REFUNDED and keeps subscription ACTIVE
    const procPayload = buildRefundWebhook('refund.processed', {
      id: 'rfnd_LIFE_001',
      payment_id: payment.razorpayPaymentId,
      amount: 4000,
      status: 'processed',
    });
    const whProc = await postWebhook(procPayload, 'evt_p4_life_proc_1');
    expect(whProc.status).toBe(200);
    expect(whProc.body.paymentStatus).toBe('PARTIALLY_REFUNDED');
    expect(whProc.body.subscriptionRevoked).toBe(false);

    // 3. Duplicate replay + out-of-order refund.created & refund.failed never double-count or regress
    const whDup = await postWebhook(procPayload, 'evt_p4_life_proc_1');
    expect(whDup.status).toBe(200);
    expect(whDup.body.status).toBe('duplicate_ignored');

    await postWebhook(
      buildRefundWebhook('refund.created', {
        id: 'rfnd_LIFE_001',
        payment_id: payment.razorpayPaymentId,
        amount: 4000,
        status: 'pending',
      }),
      'evt_p4_life_late_created'
    );
    await postWebhook(
      buildRefundWebhook('refund.failed', {
        id: 'rfnd_LIFE_001',
        payment_id: payment.razorpayPaymentId,
        amount: 4000,
        status: 'failed',
      }),
      'evt_p4_life_late_failed'
    );

    const afterPart = await prisma.payment.findUnique({ where: { id: payment.id } });
    expect(afterPart.status).toBe('PARTIALLY_REFUNDED');
    expect(afterPart.refundedAmountPaise).toBe(4000);
    expect((await prisma.subscription.findUnique({ where: { id: subscription.id } })).status).toBe(
      'ACTIVE'
    );

    // 4. Full remaining refund (omit amountPaise -> reserves remaining 5900 paise)
    mockRefundHttp.createRefund.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        id: 'rfnd_LIFE_002',
        payment_id: payment.razorpayPaymentId,
        amount: 5900,
        currency: 'INR',
        status: 'processed',
      },
    });
    const fullRes = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      idempotencyKey: 'idem_life_full_002',
      reason: 'Complete remaining refund',
    });
    expect(fullRes.status).toBe(201);
    expect(fullRes.body.paymentStatus).toBe('REFUNDED');
    expect(fullRes.body.refundedAmountPaise).toBe(9900);
    expect(fullRes.body.subscriptionRevoked).toBe(true);

    const subAfter = await prisma.subscription.findUnique({ where: { id: subscription.id } });
    expect(subAfter.status).toBe('REVOKED');
    expect(subAfter.revokedAt).not.toBeNull();

    // User A sees refunds in own history; User B sees empty history
    const histA = await request(app)
      .get('/api/payments/history')
      .set('Cookie', userAAuth.cookies);
    expect(histA.status).toBe(200);
    expect(histA.body.activeSubscription).toBeNull();
    expect(histA.body.orders[0].payments[0].refunds).toHaveLength(2);
    expect(histA.body.orders[0].payments[0].refundableAmountPaise).toBe(0);
    expect(JSON.stringify(histA.body)).not.toContain('requestFingerprint');
    expect(JSON.stringify(histA.body)).not.toContain('idempotencyKey');

    const histB = await request(app)
      .get('/api/payments/history')
      .set('Cookie', userBAuth.cookies);
    expect(histB.status).toBe(200);
    expect(histB.body.orders).toHaveLength(0);

    // Admin paginated listing returns safe fields only
    const adminList = await request(app)
      .get('/api/admin/payments?page=1&limit=10')
      .set('Cookie', adminAuth.cookies);
    expect(adminList.status).toBe(200);
    expect(adminList.body.pagination.total).toBe(1);
    expect(adminList.body.payments[0].refunds).toHaveLength(2);
    expect(JSON.stringify(adminList.body)).not.toContain('passwordHash');
    expect(JSON.stringify(adminList.body)).not.toContain('requestFingerprint');
  });

  test('handles webhook arriving BEFORE refund API response without double-counting', async () => {
    const { payment, subscription } = await createCapturedPaymentForUser(userAAuth, 'RACE01');

    // Mock createRefund so refund.processed webhook fires BEFORE HTTP response resolves!
    mockRefundHttp.createRefund.mockImplementationOnce(async ({ body }) => {
      const whRes = await postWebhook(
        buildRefundWebhook('refund.processed', {
          id: 'rfnd_RACE_001',
          payment_id: payment.razorpayPaymentId,
          amount: body.amount,
          status: 'processed',
          notes: { local_refund_id: body.notes.local_refund_id },
        }),
        'evt_p4_race_before_api'
      );
      expect(whRes.status).toBe(200);
      expect(whRes.body.status).toBe('processed');

      return {
        ok: true,
        status: 200,
        data: {
          id: 'rfnd_RACE_001',
          payment_id: payment.razorpayPaymentId,
          amount: body.amount,
          currency: 'INR',
          status: 'pending', // Stale status from API response must NOT regress PROCESSED!
        },
      };
    });

    const apiRes = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 9900,
      idempotencyKey: 'idem_race_refund_01',
    });
    expect(apiRes.status).toBe(200);
    expect(apiRes.body.refund.status).toBe('PROCESSED');
    expect(apiRes.body.refundedAmountPaise).toBe(9900);

    const pmt = await prisma.payment.findUnique({ where: { id: payment.id } });
    expect(pmt.status).toBe('REFUNDED');
    expect(pmt.refundedAmountPaise).toBe(9900);
    expect((await prisma.subscription.findUnique({ where: { id: subscription.id } })).status).toBe(
      'REVOKED'
    );
  });

  test('handles ambiguous timeout/409 safely with locked reservation and reconciles; definitive 4xx releases balance', async () => {
    const { payment, subscription } = await createCapturedPaymentForUser(userAAuth, 'AMBIG01');

    // 1. Ambiguous timeout -> 503 REFUND_STATUS_UNKNOWN, reservation stays locked!
    mockRefundHttp.createRefund.mockRejectedValueOnce(new Error('network timeout secret'));
    const timeoutRes = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 7000,
      idempotencyKey: 'idem_ambig_ref_001',
    });
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.body.code).toBe('REFUND_STATUS_UNKNOWN');
    expect(timeoutRes.body.refund.providerOutcomeUnknown).toBe(true);
    expect(JSON.stringify(timeoutRes.body)).not.toContain('secret');

    // Subscription MUST stay active while refund is pending/unknown!
    expect((await prisma.subscription.findUnique({ where: { id: subscription.id } })).status).toBe(
      'ACTIVE'
    );

    // Another refund exceeding remaining 2900 paise (9900 - 7000 reserved) MUST be rejected!
    const blocked = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 4000,
      idempotencyKey: 'idem_ambig_other_01',
    });
    expect(blocked.status).toBe(400);
    expect(blocked.body.remainingPaise).toBe(2900);

    // Retry same key reconciles via listRefunds (does NOT call createRefund again!)
    mockRefundHttp.listRefunds.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        items: [
          {
            id: 'rfnd_RECON_001',
            payment_id: payment.razorpayPaymentId,
            amount: 7000,
            currency: 'INR',
            status: 'processed',
            notes: { local_refund_id: timeoutRes.body.refund.id },
          },
        ],
      },
    });
    const reconciled = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 7000,
      idempotencyKey: 'idem_ambig_ref_001',
    });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.reconciled).toBe(true);
    expect(reconciled.body.refund.status).toBe('PROCESSED');
    expect(reconciled.body.refund.providerOutcomeUnknown).toBe(false);
    expect(mockRefundHttp.createRefund).toHaveBeenCalledTimes(1);

    // 2. Definitive 4xx rejection marks FAILED and releases remaining 2900 paise!
    mockRefundHttp.createRefund.mockResolvedValueOnce({
      ok: false,
      status: 400,
      data: { error: { description: 'secret raw provider error' } },
    });
    const rejected = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 2900,
      idempotencyKey: 'idem_reject_400_01',
    });
    expect(rejected.status).toBe(502);
    expect(rejected.body.code).toBe('REFUND_PROVIDER_REJECTED');
    expect(rejected.body.refund.status).toBe('FAILED');
    expect(JSON.stringify(rejected.body)).not.toContain('secret raw provider error');

    // Remaining balance is STILL 2900 paise -> new refund with new key succeeds!
    mockRefundHttp.createRefund.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        id: 'rfnd_FINAL_002',
        payment_id: payment.razorpayPaymentId,
        amount: 2900,
        currency: 'INR',
        status: 'processed',
      },
    });
    const finalOk = await postAuth(`/api/admin/payments/${payment.id}/refunds`, adminAuth, {
      amountPaise: 2900,
      idempotencyKey: 'idem_final_ok_0001',
    });
    expect(finalOk.status).toBe(201);
    expect(finalOk.body.paymentStatus).toBe('REFUNDED');
    expect(finalOk.body.subscriptionRevoked).toBe(true);
  });
});
