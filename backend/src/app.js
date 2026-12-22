const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const {
  isRazorpayConfigured,
  createRazorpayClient,
  createRefundHttpClient,
} = require('./lib/razorpay');
const { createCsrfProtection } = require('./middleware/csrf');
const { createAuthMiddleware } = require('./middleware/auth');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { createHealthRouter } = require('./routes/health');
const { createAuthRouter } = require('./routes/auth');
const { createPlansRouter } = require('./routes/plans');
const { createOrdersRouter } = require('./routes/orders');
const { createPaymentsRouter } = require('./routes/payments');
const { createWebhooksRouter } = require('./routes/webhooks');
const { createAdminRouter } = require('./routes/admin');

function createApp({
  prisma,
  env,
  razorpayClient = null,
  refundHttpClient = null,
  loginRateLimitMax = 10,
  orderRateLimitMax = 20,
  paymentRateLimitMax = 30,
  refundRateLimitMax = 20,
}) {
  const app = express();

  let lazyRazorpayClient = razorpayClient;
  function getRazorpayClient() {
    if (lazyRazorpayClient) {
      return lazyRazorpayClient;
    }
    if (!isRazorpayConfigured(env)) {
      throw new Error('Razorpay Test Mode credentials are not configured.');
    }
    lazyRazorpayClient = createRazorpayClient({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
    });
    return lazyRazorpayClient;
  }

  let lazyRefundHttpClient = refundHttpClient;
  function getRefundHttpClient() {
    if (lazyRefundHttpClient) {
      return lazyRefundHttpClient;
    }
    if (!isRazorpayConfigured(env)) {
      throw new Error('Razorpay Test Mode credentials are not configured.');
    }
    lazyRefundHttpClient = createRefundHttpClient({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
    });
    return lazyRefundHttpClient;
  }

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: env.FRONTEND_URL,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Idempotency-Key'],
    })
  );

  app.use(cookieParser());

  // CRITICAL: Mount raw-body webhook parser BEFORE express.json() and CSRF middleware
  // so exact bytes are preserved for X-Razorpay-Signature HMAC-SHA256 verification.
  app.use(
    '/api/webhooks/razorpay',
    express.raw({ type: ['application/json', 'application/*+json'], limit: '1mb' }),
    createWebhooksRouter({ prisma, env })
  );

  app.use(express.json({ limit: '256kb' }));

  app.use(createCsrfProtection(env.FRONTEND_URL));

  const authMiddleware = createAuthMiddleware({
    prisma,
    sessionSecret: env.SESSION_SECRET,
  });

  app.use('/api/health', createHealthRouter({ prisma, env }));
  app.use(
    '/api/auth',
    createAuthRouter({ prisma, env, authMiddleware, loginRateLimitMax })
  );
  app.use('/api/plans', createPlansRouter({ prisma }));
  app.use(
    '/api/orders',
    createOrdersRouter({
      prisma,
      env,
      authMiddleware,
      getRazorpayClient,
      orderRateLimitMax,
    })
  );
  app.use(
    '/api/payments',
    createPaymentsRouter({
      prisma,
      env,
      authMiddleware,
      getRazorpayClient,
      paymentRateLimitMax,
    })
  );
  app.use(
    '/api/admin',
    createAdminRouter({
      prisma,
      authMiddleware,
      getRefundHttpClient,
      refundRateLimitMax,
    })
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = {
  createApp,
};
