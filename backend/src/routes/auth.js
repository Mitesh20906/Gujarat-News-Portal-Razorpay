const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const {
  hashPassword,
  verifyPassword,
  signSessionToken,
  generateCsrfToken,
} = require('../lib/crypto');
const {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  setCsrfCookie,
  issueCsrfToken,
} = require('../middleware/csrf');

const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 hours

const registerSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    email: z.string().trim().email('Valid email is required').max(120),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().trim().email('Valid email is required').max(120),
    password: z.string().min(1, 'Password is required').max(128),
  })
  .strict();

function setSessionCookie(res, token, cookieSecure) {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
    maxAge: SESSION_TTL_SECONDS * 1000,
  });
}

function clearAuthCookies(res, cookieSecure) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
  });
  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
  });
}

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    message: issue.message,
  }));
}

function createAuthRouter({ prisma, env, authMiddleware, loginRateLimitMax = 10 }) {
  const router = express.Router();

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: loginRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many authentication attempts. Please try again later.',
      code: 'RATE_LIMITED',
    },
  });

  // Issue a fresh double-submit CSRF token for browser clients.
  router.get('/csrf', issueCsrfToken(env.COOKIE_SECURE));

  // Public registration: always assigns lowest-privilege USER role.
  router.post('/register', authLimiter, async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: formatZodIssues(parsed.error),
      });
    }

    const email = parsed.data.email.toLowerCase();
    const existing = await prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      return res.status(409).json({
        error: 'An account with this email already exists.',
        code: 'EMAIL_EXISTS',
      });
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const user = await prisma.user.create({
      data: {
        name: parsed.data.name,
        email,
        passwordHash,
        role: 'USER',
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    const token = signSessionToken(
      { sub: user.id, role: user.role },
      env.SESSION_SECRET,
      SESSION_TTL_SECONDS
    );
    const csrfToken = generateCsrfToken();

    setSessionCookie(res, token, env.COOKIE_SECURE);
    setCsrfCookie(res, csrfToken, env.COOKIE_SECURE);

    return res.status(201).json({ user, csrfToken });
  });

  router.post('/login', authLimiter, async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: formatZodIssues(parsed.error),
      });
    }

    const email = parsed.data.email.toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        name: true,
        email: true,
        passwordHash: true,
        role: true,
        createdAt: true,
      },
    });

    const valid = user
      ? await verifyPassword(parsed.data.password, user.passwordHash)
      : false;

    if (!user || !valid) {
      return res.status(401).json({
        error: 'Invalid email or password.',
        code: 'INVALID_CREDENTIALS',
      });
    }

    const token = signSessionToken(
      { sub: user.id, role: user.role },
      env.SESSION_SECRET,
      SESSION_TTL_SECONDS
    );
    const csrfToken = generateCsrfToken();

    setSessionCookie(res, token, env.COOKIE_SECURE);
    setCsrfCookie(res, csrfToken, env.COOKIE_SECURE);

    return res.status(200).json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        createdAt: user.createdAt,
      },
      csrfToken,
    });
  });

  router.post('/logout', (_req, res) => {
    clearAuthCookies(res, env.COOKIE_SECURE);
    return res.status(200).json({ status: 'logged_out' });
  });

  router.get('/me', authMiddleware.requireAuth, (req, res) => {
    return res.status(200).json({ user: req.user });
  });

  // Minimal role-check probe endpoint verified by Phase 1 RBAC tests.
  // Phase 2/3 will attach actual admin payment history & refund routes.
  router.get('/admin-check', authMiddleware.requireAuth, authMiddleware.requireAdmin, (req, res) => {
    return res.status(200).json({
      status: 'ok',
      role: req.user.role,
    });
  });

  return router;
}

module.exports = {
  createAuthRouter,
};
