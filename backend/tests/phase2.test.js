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
  RAZORPAY_KEY_ID: 'rzp_test_mock_phase2',
  RAZORPAY_KEY_SECRET: 'mock_phase2_secret_for_hmac_tests',
});

function makeSignature(razorpayOrderId, razorpayPaymentId, secret = TEST_ENV.RAZORPAY_KEY_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
}

function extractCookie(setCookies, name) {
  const match = (setCookies || []).find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0].slice(name.length + 1) : null;
}

function createMockRazorpay() {
  return {
    orders: {
      create: jest.fn(),
      all: jest.fn(),
    },
    payments: {
      fetch: jest.fn(),
    },
  };
}

async function cleanupTestUsers(prisma, emails) {
  const users = await prisma.user.findMany({
    where: { email: { in: emails } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  if (ids.length === 0) return;

  // Delete strictly in child-to-parent order because FKs use ON DELETE RESTRICT.
  await prisma.refund.deleteMany({ where: { order: { userId: { in: ids } } } });
  await prisma.subscription.deleteMany({ where: { userId: { in: ids } } });
  await prisma.payment.deleteMany({ where: { userId: { in: ids } } });
  await prisma.order.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

describe('Phase 2 — Plans, Orders, Verification, Failure/Retry & History (PostgreSQL + Mocked Razorpay)', () => {
  const USER_A_EMAIL = 'phase2.user.a@example.com';
  const USER_B_EMAIL = 'phase2.user.b@example.com';
  const ALL_TEST_EMAILS = [USER_A_EMAIL, USER_B_EMAIL];

  let prisma;
  let mockRazorpay;
  let app;
  let monthlyPlan;
  let annualPlan;
  let inactivePlanId;
  let userAAuth;
  let userBAuth;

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

  function postWithAuth(urlPath, auth, body) {
    return request(app)
      .post(urlPath)
      .set('Origin', TEST_ENV.FRONTEND_URL)
      .set('Cookie', auth.cookies)
      .set('X-CSRF-Token', auth.csrf)
      .send(body);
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

    annualPlan = await prisma.plan.upsert({
      where: { code: 'ANNUAL_PASS' },
      update: { isActive: true, amountPaise: 49900, currency: 'INR', durationDays: 365 },
      create: {
        code: 'ANNUAL_PASS',
        nameGu: 'વાર્ષિક ડિજિટલ પાસ',
        nameEn: 'Annual Digital Pass',
        descriptionGu: '૩૬૫ દિવસ માટે એક-વખતની ઍક્સેસ.',
        amountPaise: 49900,
        currency: 'INR',
        durationDays: 365,
        isActive: true,
      },
    });

    const inactive = await prisma.plan.upsert({
      where: { code: 'INACTIVE_TEST_PLAN' },
      update: { isActive: false },
      create: {
        code: 'INACTIVE_TEST_PLAN',
        nameGu: 'નિષ્ક્રિય પ્લાન',
        nameEn: 'Inactive Plan',
        descriptionGu: 'Hidden plan for test',
        amountPaise: 1500,
        currency: 'INR',
        durationDays: 7,
        isActive: false,
      },
    });
    inactivePlanId = inactive.id;
  });

  beforeEach(async () => {
    await cleanupTestUsers(prisma, ALL_TEST_EMAILS);
    mockRazorpay = createMockRazorpay();
    app = createApp({
      prisma,
      env: TEST_ENV,
      razorpayClient: mockRazorpay,
      loginRateLimitMax: 50,
      orderRateLimitMax: 50,
      paymentRateLimitMax: 50,
    });
    userAAuth = await registerUser('Reader A', USER_A_EMAIL);
    userBAuth = await registerUser('Reader B', USER_B_EMAIL);
  });

  afterAll(async () => {
    await cleanupTestUsers(prisma, ALL_TEST_EMAILS);
    await prisma.plan.deleteMany({ where: { code: 'INACTIVE_TEST_PLAN' } });
    await prisma.$disconnect();
  });

  test('GET /api/plans returns only active MONTHLY_PASS and ANNUAL_PASS from PostgreSQL', async () => {
    const res = await request(app).get('/api/plans');
    expect(res.status).toBe(200);
    const codes = res.body.plans.map((p) => p.code);
    expect(codes).toEqual(['MONTHLY_PASS', 'ANNUAL_PASS']);
    expect(codes).not.toContain('INACTIVE_TEST_PLAN');
    expect(res.body.plans[0].amountPaise).toBe(9900);
    expect(res.body.plans[1].amountPaise).toBe(49900);
  });

  test('POST /api/orders enforces auth, CSRF, server-side pricing, and idempotent reuse', async () => {
    const unauth = await request(app).post('/api/orders').send({
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_unauth_0001',
    });
    expect(unauth.status).toBe(401);

    const noCsrf = await request(app)
      .post('/api/orders')
      .set('Cookie', userAAuth.cookies)
      .send({ planId: monthlyPlan.id, idempotencyKey: 'idem_nocsrf_0001' });
    expect(noCsrf.status).toBe(403);

    // Client-supplied amount must be rejected by strict Zod schema.
    const tamperAmount = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_tamper_0001',
      amountPaise: 100,
    });
    expect(tamperAmount.status).toBe(400);

    // Inactive plan rejected.
    const inactiveRes = await postWithAuth('/api/orders', userAAuth, {
      planId: inactivePlanId,
      idempotencyKey: 'idem_inactive_001',
    });
    expect(inactiveRes.status).toBe(404);

    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: 'order_TEST_0001',
      amount: 9900,
      currency: 'INR',
      status: 'created',
    });

    const created = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_userA_0001',
    });
    expect(created.status).toBe(201);
    expect(created.body.reused).toBe(false);
    expect(created.body.order.razorpayOrderId).toBe('order_TEST_0001');
    expect(created.body.order.amountPaise).toBe(9900);
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);
    expect(mockRazorpay.orders.create.mock.calls[0][0].amount).toBe(9900);

    // Replay with same idempotencyKey reuses the order without calling Razorpay again.
    const replay = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_userA_0001',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.reused).toBe(true);
    expect(replay.body.order.id).toBe(created.body.order.id);
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);

    // New key while open order exists for same (user, plan) also reuses it.
    const secondKey = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_userA_0002',
    });
    expect(secondKey.status).toBe(200);
    expect(secondKey.body.reused).toBe(true);
    expect(secondKey.body.order.razorpayOrderId).toBe('order_TEST_0001');
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);

    // User B reusing User A's idempotencyKey gets 409 conflict without leaking details.
    const crossUserKey = await postWithAuth('/api/orders', userBAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_userA_0001',
    });
    expect(crossUserKey.status).toBe(409);
    expect(crossUserKey.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    expect(crossUserKey.body.order).toBeUndefined();
  });

  test('POST /api/orders prevents duplicate Razorpay orders under concurrent requests', async () => {
    mockRazorpay.orders.create.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                id: 'order_CONC_0001',
                amount: 9900,
                currency: 'INR',
                status: 'created',
              }),
            150
          )
        )
    );

    const [r1, r2, r3] = await Promise.all([
      postWithAuth('/api/orders', userAAuth, {
        planId: monthlyPlan.id,
        idempotencyKey: 'idem_conc_0001',
      }),
      postWithAuth('/api/orders', userAAuth, {
        planId: monthlyPlan.id,
        idempotencyKey: 'idem_conc_0002',
      }),
      postWithAuth('/api/orders', userAAuth, {
        planId: monthlyPlan.id,
        idempotencyKey: 'idem_conc_0003',
      }),
    ]);

    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);
    const responses = [r1, r2, r3];
    const createdCount = responses.filter((r) => r.status === 201).length;
    expect(createdCount).toBe(1);
    for (const r of responses) {
      expect([200, 201, 409]).toContain(r.status);
      if (r.status === 200) expect(r.body.reused).toBe(true);
      if (r.status === 409) expect(r.body.code).toBe('ORDER_IN_PROGRESS');
    }

    const dbOrders = await prisma.order.findMany({ where: { userId: userAAuth.user.id } });
    expect(dbOrders).toHaveLength(1);
    expect(dbOrders[0].razorpayOrderId).toBe('order_CONC_0001');
  });

  test('POST /api/orders handles ambiguous timeout safely and reconciles without duplicate creation', async () => {
    const timeoutErr = new Error('socket hang up');
    timeoutErr.code = 'ETIMEDOUT';
    mockRazorpay.orders.create.mockRejectedValueOnce(timeoutErr);

    const first = await postWithAuth('/api/orders', userAAuth, {
      planId: annualPlan.id,
      idempotencyKey: 'idem_timeout_0001',
    });
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('ORDER_STATUS_UNKNOWN');

    const stored = await prisma.order.findUnique({ where: { id: first.body.orderId } });
    expect(stored.status).toBe('PROVIDER_UNKNOWN');
    expect(stored.razorpayOrderId).toBeNull();

    // Retry while reconciliation returns empty must NOT call orders.create again.
    mockRazorpay.orders.all.mockResolvedValueOnce({ items: [] });
    const retryUnknown = await postWithAuth('/api/orders', userAAuth, {
      planId: annualPlan.id,
      idempotencyKey: 'idem_timeout_0001',
    });
    expect(retryUnknown.status).toBe(503);
    expect(retryUnknown.body.code).toBe('ORDER_STATUS_UNKNOWN');
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);

    // Retry once Razorpay returns the order matching our receipt -> reconciled cleanly.
    mockRazorpay.orders.all.mockResolvedValueOnce({
      items: [
        {
          id: 'order_RECONCILED_01',
          receipt: stored.receipt,
          amount: annualPlan.amountPaise,
          currency: 'INR',
          status: 'created',
        },
      ],
    });
    const reconciled = await postWithAuth('/api/orders', userAAuth, {
      planId: annualPlan.id,
      idempotencyKey: 'idem_timeout_0001',
    });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.reconciled).toBe(true);
    expect(reconciled.body.order.razorpayOrderId).toBe('order_RECONCILED_01');
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);
  });

  test('POST /api/orders cleans up reservation on definitive 4xx provider error', async () => {
    const providerErr = new Error('Bad key secret xyz');
    providerErr.statusCode = 400;
    mockRazorpay.orders.create.mockRejectedValueOnce(providerErr);

    const res = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_4xx_0001',
    });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('PROVIDER_REJECTED');
    expect(JSON.stringify(res.body)).not.toContain('Bad key secret');

    const count = await prisma.order.count({ where: { userId: userAAuth.user.id } });
    expect(count).toBe(0);
  });

  test('POST /api/payments/verify validates ownership, signature, payment fetch, authorized vs captured, and idempotency', async () => {
    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: 'order_VERIFY_001',
      amount: 9900,
      currency: 'INR',
    });
    const orderRes = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_verify_0001',
    });
    const orderId = orderRes.body.order.id;
    const rzpOrderId = orderRes.body.order.razorpayOrderId;
    const payId = 'pay_VERIFY_001';
    const validSig = makeSignature(rzpOrderId, payId);

    // Wrong owner rejected (404).
    const wrongOwner = await postWithAuth('/api/payments/verify', userBAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(wrongOwner.status).toBe(404);

    // Order ID mismatch rejected.
    const mismatchOrder = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: 'order_SPOOFED_999',
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(mismatchOrder.status).toBe(400);
    expect(mismatchOrder.body.code).toBe('ORDER_ID_MISMATCH');

    // Invalid signature rejected without calling payments.fetch.
    const badSig = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: 'a'.repeat(64),
    });
    expect(badSig.status).toBe(400);
    expect(badSig.body.code).toBe('INVALID_SIGNATURE');
    expect(mockRazorpay.payments.fetch).not.toHaveBeenCalled();

    // Provider fetch mismatch (amount differs) rejected.
    mockRazorpay.payments.fetch.mockResolvedValueOnce({
      id: payId,
      order_id: rzpOrderId,
      amount: 100,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    });
    const amountMismatch = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(amountMismatch.status).toBe(400);
    expect(amountMismatch.body.code).toBe('PAYMENT_MISMATCH');
    expect(await prisma.subscription.count({ where: { userId: userAAuth.user.id } })).toBe(0);

    // Provider error handled cleanly without exposing details.
    mockRazorpay.payments.fetch.mockRejectedValueOnce(new Error('network reset secret'));
    const fetchErr = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(fetchErr.status).toBe(503);
    expect(JSON.stringify(fetchErr.body)).not.toContain('secret');

    // Authorized (NOT captured) payment must NOT activate subscription!
    mockRazorpay.payments.fetch.mockResolvedValueOnce({
      id: payId,
      order_id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
      status: 'authorized',
      method: 'card',
    });
    const authOnly = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(authOnly.status).toBe(202);
    expect(authOnly.body.subscriptionActivated).toBe(false);
    expect(authOnly.body.payment.status).toBe('AUTHORIZED');
    expect(await prisma.subscription.count({ where: { userId: userAAuth.user.id } })).toBe(0);

    // Client failure report must NOT overwrite AUTHORIZED payment.
    const failAfterAuth = await postWithAuth('/api/payments/failure', userAAuth, {
      orderId,
      razorpayPaymentId: payId,
      errorCode: 'BAD_REQUEST_ERROR',
      errorDescription: 'Spoofed failure',
    });
    expect(failAfterAuth.status).toBe(200);
    expect(failAfterAuth.body.recorded).toBe(false);
    expect((await prisma.payment.findUnique({ where: { razorpayPaymentId: payId } })).status).toBe(
      'AUTHORIZED'
    );

    // Captured payment activates exactly ONE subscription transactionally.
    mockRazorpay.payments.fetch.mockResolvedValueOnce({
      id: payId,
      order_id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    });
    const captured = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(captured.status).toBe(200);
    expect(captured.body.subscriptionActivated).toBe(true);
    expect(captured.body.alreadyProcessed).toBe(false);
    expect(captured.body.order.status).toBe('PAID');
    expect(captured.body.payment.status).toBe('CAPTURED');

    // Replaying verify is idempotent.
    mockRazorpay.payments.fetch.mockResolvedValueOnce({
      id: payId,
      order_id: rzpOrderId,
      amount: 9900,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    });
    const replay = await postWithAuth('/api/payments/verify', userAAuth, {
      orderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: payId,
      razorpaySignature: validSig,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.alreadyProcessed).toBe(true);
    expect(await prisma.subscription.count({ where: { userId: userAAuth.user.id } })).toBe(1);

    // Client failure report must NOT overwrite CAPTURED payment or PAID order.
    const failAfterCapture = await postWithAuth('/api/payments/failure', userAAuth, {
      orderId,
      razorpayPaymentId: payId,
      errorCode: 'GATEWAY_ERROR',
      errorDescription: 'Late failure report',
    });
    expect(failAfterCapture.status).toBe(200);
    expect(failAfterCapture.body.recorded).toBe(false);
    expect((await prisma.payment.findUnique({ where: { razorpayPaymentId: payId } })).status).toBe(
      'CAPTURED'
    );
    expect((await prisma.order.findUnique({ where: { id: orderId } })).status).toBe('PAID');

    // New order for already-active plan is blocked with 409.
    const dupSubOrder = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_after_paid_001',
    });
    expect(dupSubOrder.status).toBe(409);
    expect(dupSubOrder.body.code).toBe('ACTIVE_SUBSCRIPTION_EXISTS');
  });

  test('failure reporting keeps order retry-eligible and history strictly isolates users', async () => {
    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: 'order_RETRY_001',
      amount: 9900,
      currency: 'INR',
    });
    const orderA = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_retry_A_001',
    });
    const orderAId = orderA.body.order.id;

    // Reject sensitive unexpected fields (e.g. cardNumber).
    const badFailurePayload = await postWithAuth('/api/payments/failure', userAAuth, {
      orderId: orderAId,
      cardNumber: '4111111111111111',
    });
    expect(badFailurePayload.status).toBe(400);

    // Legit failure keeps order ATTEMPTED and retry-eligible.
    const failRes = await postWithAuth('/api/payments/failure', userAAuth, {
      orderId: orderAId,
      razorpayPaymentId: 'pay_FAIL_001',
      errorCode: 'BAD_REQUEST_ERROR',
      errorDescription: 'UPI PIN rejected',
    });
    expect(failRes.status).toBe(200);
    expect(failRes.body.recorded).toBe(true);
    expect(failRes.body.orderStatus).toBe('ATTEMPTED');
    expect(failRes.body.retryEligible).toBe(true);

    // Retry reuses the SAME Razorpay order ID.
    const retryOrder = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_retry_A_002',
    });
    expect(retryOrder.status).toBe(200);
    expect(retryOrder.body.reused).toBe(true);
    expect(retryOrder.body.order.razorpayOrderId).toBe('order_RETRY_001');

    // User A history shows own order & failed attempt; User B history is completely empty.
    const unauthHist = await request(app).get('/api/payments/history');
    expect(unauthHist.status).toBe(401);

    const histA = await request(app)
      .get('/api/payments/history')
      .set('Cookie', userAAuth.cookies);
    expect(histA.status).toBe(200);
    expect(histA.body.orders).toHaveLength(1);
    expect(histA.body.orders[0].retryEligible).toBe(true);
    expect(histA.body.orders[0].payments[0].status).toBe('FAILED');
    expect(JSON.stringify(histA.body)).not.toContain('passwordHash');

    const histB = await request(app)
      .get('/api/payments/history')
      .set('Cookie', userBAuth.cookies);
    expect(histB.status).toBe(200);
    expect(histB.body.orders).toHaveLength(0);
    expect(histB.body.activeSubscription).toBeNull();
  });

  test('fresh CREATING order stays 409 ORDER_IN_PROGRESS without calling Razorpay', async () => {
    const freshOrder = await prisma.order.create({
      data: {
        userId: userAAuth.user.id,
        planId: monthlyPlan.id,
        razorpayOrderId: null,
        receipt: 'gnp_fresh_creating_001',
        idempotencyKey: 'idem_fresh_create_001',
        amountPaise: 9900,
        currency: 'INR',
        status: 'CREATING',
      },
    });

    const res = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_fresh_retry_002',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORDER_IN_PROGRESS');
    expect(res.body.orderId).toBe(freshOrder.id);
    expect(mockRazorpay.orders.all).not.toHaveBeenCalled();
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();

    const stored = await prisma.order.findUnique({ where: { id: freshOrder.id } });
    expect(stored.status).toBe('CREATING');
  });

  test('stale CREATING order reconciles existing Razorpay order, stays locked on lookup error, and expires only when confirmed absent', async () => {
    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);

    // Case A: Stale CREATING order actually exists on Razorpay -> reconcile without duplicate create
    const staleFound = await prisma.order.create({
      data: {
        userId: userAAuth.user.id,
        planId: monthlyPlan.id,
        razorpayOrderId: null,
        receipt: 'gnp_stale_found_0001',
        idempotencyKey: 'idem_stale_found_001',
        amountPaise: 9900,
        currency: 'INR',
        status: 'CREATING',
        createdAt: threeMinutesAgo,
      },
    });
    mockRazorpay.orders.all.mockResolvedValueOnce({
      items: [
        {
          id: 'order_STALE_FOUND_01',
          receipt: staleFound.receipt,
          amount: 9900,
          currency: 'INR',
          status: 'created',
        },
      ],
    });
    const recRes = await postWithAuth('/api/orders', userAAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_stale_found_retry',
    });
    expect(recRes.status).toBe(200);
    expect(recRes.body.reconciled).toBe(true);
    expect(recRes.body.order.razorpayOrderId).toBe('order_STALE_FOUND_01');
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();

    // Case B: Stale CREATING order where Razorpay lookup fails -> MUST stay locked as PROVIDER_UNKNOWN
    const staleErr = await prisma.order.create({
      data: {
        userId: userBAuth.user.id,
        planId: monthlyPlan.id,
        razorpayOrderId: null,
        receipt: 'gnp_stale_err_00001',
        idempotencyKey: 'idem_stale_err_0001',
        amountPaise: 9900,
        currency: 'INR',
        status: 'CREATING',
        createdAt: threeMinutesAgo,
      },
    });
    mockRazorpay.orders.all.mockRejectedValueOnce(new Error('temporary outage'));
    const errRes = await postWithAuth('/api/orders', userBAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_stale_err_retry',
    });
    expect(errRes.status).toBe(503);
    expect(errRes.body.code).toBe('ORDER_STATUS_UNKNOWN');
    expect((await prisma.order.findUnique({ where: { id: staleErr.id } })).status).toBe(
      'PROVIDER_UNKNOWN'
    );
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();

    // Case C: Razorpay explicitly confirms receipt does NOT exist -> mark EXPIRED (row kept), allow clean next order
    mockRazorpay.orders.all.mockResolvedValueOnce({ items: [] });
    const expiredRes = await postWithAuth('/api/orders', userBAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_stale_err_retry',
    });
    expect(expiredRes.status).toBe(409);
    expect(expiredRes.body.code).toBe('ORDER_EXPIRED');
    expect((await prisma.order.findUnique({ where: { id: staleErr.id } })).status).toBe('EXPIRED');
    expect(mockRazorpay.orders.create).not.toHaveBeenCalled();

    // Next click with a new key cleanly creates exactly ONE fresh Razorpay order
    mockRazorpay.orders.create.mockResolvedValueOnce({
      id: 'order_AFTER_EXPIRE_1',
      amount: 9900,
      currency: 'INR',
    });
    const freshAfter = await postWithAuth('/api/orders', userBAuth, {
      planId: monthlyPlan.id,
      idempotencyKey: 'idem_after_expire_01',
    });
    expect(freshAfter.status).toBe(201);
    expect(freshAfter.body.order.razorpayOrderId).toBe('order_AFTER_EXPIRE_1');
    expect(mockRazorpay.orders.create).toHaveBeenCalledTimes(1);
  });
});
