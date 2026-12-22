const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { createCsrfProtection } = require('./middleware/csrf');
const { createAuthMiddleware } = require('./middleware/auth');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const { createHealthRouter } = require('./routes/health');
const { createAuthRouter } = require('./routes/auth');

function createApp({ prisma, env, loginRateLimitMax = 10 }) {
  const app = express();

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

  // Webhook route (added in Phase 3) will mount express.raw() BEFORE express.json().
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

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = {
  createApp,
};
