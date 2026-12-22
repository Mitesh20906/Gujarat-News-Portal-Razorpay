const request = require('supertest');
const { createApp } = require('../src/app');
const { loadEnv, assertIsolatedTestDatabase } = require('../src/config/env');
const {
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
} = require('../src/lib/crypto');
const { createRazorpayClient } = require('../src/lib/razorpay');

const TEST_ENV = loadEnv({
  NODE_ENV: 'test',
  PORT: '5004',
  FRONTEND_URL: 'http://localhost:3004',
  DATABASE_URL: 'postgresql://media_payments_app:placeholder@localhost:5432/media_payments_test?schema=public',
  SESSION_SECRET: 'unit-test-session-secret-at-least-32-chars-long',
  RAZORPAY_KEY_ID: 'rzp_test_unit_key',
  RAZORPAY_KEY_SECRET: 'unit_secret',
});

function createInMemoryPrisma() {
  const users = new Map();
  let dbHealthy = true;

  return {
    __setDbHealthy(val) {
      dbHealthy = val;
    },
    async $queryRaw() {
      if (!dbHealthy) {
        throw new Error('DB down');
      }
      return [{ '?column?': 1 }];
    },
    user: {
      async findUnique({ where, select }) {
        let found = null;
        if (where.email) {
          found = [...users.values()].find((u) => u.email === where.email) || null;
        } else if (where.id) {
          found = users.get(where.id) || null;
        }
        if (!found) return null;
        if (!select) return found;
        const result = {};
        for (const [k, v] of Object.entries(select)) {
          if (v) result[k] = found[k];
        }
        return result;
      },
      async create({ data, select }) {
        const id = `00000000-0000-4000-8000-${String(users.size + 1).padStart(12, '0')}`;
        const record = {
          id,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        users.set(id, record);
        if (!select) return record;
        const result = {};
        for (const [k, v] of Object.entries(select)) {
          if (v) result[k] = record[k];
        }
        return result;
      },
    },
  };
}

function extractCookieValue(setCookies, name) {
  if (!Array.isArray(setCookies)) return null;
  const match = setCookies.find((c) => c.startsWith(`${name}=`));
  if (!match) return null;
  return match.split(';')[0].slice(name.length + 1);
}

describe('Phase 1 — Env & Razorpay Test-Mode Guardrails', () => {
  test('rejects live Razorpay keys (rzp_live_*)', () => {
    expect(() =>
      loadEnv({
        DATABASE_URL: 'postgresql://u:p@localhost:5432/media_payments_dev',
        SESSION_SECRET: 'x'.repeat(32),
        RAZORPAY_KEY_ID: 'rzp_live_forbidden',
      })
    ).toThrow(/rzp_test_/);

    expect(() =>
      createRazorpayClient({ keyId: 'rzp_live_forbidden', keySecret: 'secret' })
    ).toThrow(/Test Mode/);
  });

  test('accepts only media_payments_test for test database check', () => {
    expect(() =>
      assertIsolatedTestDatabase('postgresql://u:p@localhost:5432/media_payments_test?schema=public')
    ).not.toThrow();
    expect(() =>
      assertIsolatedTestDatabase('postgresql://u:p@localhost:5432/media_payments_dev?schema=public')
    ).toThrow(/media_payments_test/);
  });
});

describe('Phase 1 — Crypto & Session Tokens', () => {
  test('hashes and verifies passwords with scrypt', async () => {
    const hash = await hashPassword('StrongPass!123');
    expect(hash).toMatch(/^scrypt\$/);
    expect(await verifyPassword('StrongPass!123', hash)).toBe(true);
    expect(await verifyPassword('WrongPass!123', hash)).toBe(false);
  });

  test('signs, verifies, and rejects tampered or expired tokens', () => {
    const token = signSessionToken({ sub: 'user-1', role: 'USER' }, TEST_ENV.SESSION_SECRET, 60);
    const verified = verifySessionToken(token, TEST_ENV.SESSION_SECRET);
    expect(verified.sub).toBe('user-1');

    expect(verifySessionToken(`${token}tampered`, TEST_ENV.SESSION_SECRET)).toBeNull();
    const expired = signSessionToken({ sub: 'user-1' }, TEST_ENV.SESSION_SECRET, -10);
    expect(verifySessionToken(expired, TEST_ENV.SESSION_SECRET)).toBeNull();
  });
});

describe('Phase 1 — Health, Auth, CSRF, RBAC & Rate Limiting', () => {
  let prisma;
  let app;

  beforeEach(() => {
    prisma = createInMemoryPrisma();
    app = createApp({ prisma, env: TEST_ENV, loginRateLimitMax: 5 });
  });

  test('health and db connectivity endpoints return expected status', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.paymentMode).toBe('test');

    const dbOk = await request(app).get('/api/health/db');
    expect(dbOk.status).toBe(200);
    expect(dbOk.body.database).toBe('connected');

    prisma.__setDbHealthy(false);
    const dbDown = await request(app).get('/api/health/db');
    expect(dbDown.status).toBe(503);
    expect(dbDown.body.database).toBe('disconnected');
  });

  test('registers USER, sets HttpOnly session cookie + CSRF cookie, rejects role injection', async () => {
    const injected = await request(app).post('/api/auth/register').send({
      name: 'Attacker',
      email: 'attacker@example.com',
      password: 'Password123!',
      role: 'ADMIN',
    });
    expect(injected.status).toBe(400);

    const res = await request(app).post('/api/auth/register').send({
      name: 'Nidhi Shah',
      email: 'nidhi@example.com',
      password: 'Password123!',
    });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('USER');
    expect(res.body.user.passwordHash).toBeUndefined();

    const setCookies = res.headers['set-cookie'];
    const sessionCookieHeader = setCookies.find((c) => c.startsWith('gnp_session='));
    expect(sessionCookieHeader).toContain('HttpOnly');
    expect(sessionCookieHeader).toContain('SameSite=Lax');

    const sessionVal = extractCookieValue(setCookies, 'gnp_session');
    const csrfVal = extractCookieValue(setCookies, 'gnp_csrf');

    // /me succeeds with valid session cookie
    const me = await request(app)
      .get('/api/auth/me')
      .set('Cookie', [`gnp_session=${sessionVal}`]);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('nidhi@example.com');

    // /admin-check blocks USER with 403
    const adminProbe = await request(app)
      .get('/api/auth/admin-check')
      .set('Cookie', [`gnp_session=${sessionVal}`]);
    expect(adminProbe.status).toBe(403);

    // State-changing logout with session cookie requires matching CSRF header
    const badCsrf = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', [`gnp_session=${sessionVal}`, `gnp_csrf=${csrfVal}`]);
    expect(badCsrf.status).toBe(403);

    const okCsrf = await request(app)
      .post('/api/auth/logout')
      .set('Origin', TEST_ENV.FRONTEND_URL)
      .set('Cookie', [`gnp_session=${sessionVal}`, `gnp_csrf=${csrfVal}`])
      .set('X-CSRF-Token', csrfVal);
    expect(okCsrf.status).toBe(200);
  });

  test('rejects disallowed Origin on state-changing requests', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example.com')
      .send({ email: 'a@example.com', password: 'Password123!' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  test('allows ADMIN on admin-check endpoint', async () => {
    const passwordHash = await hashPassword('AdminPass!123');
    await prisma.user.create({
      data: {
        name: 'Portal Admin',
        email: 'admin@example.com',
        passwordHash,
        role: 'ADMIN',
      },
    });

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'AdminPass!123' });
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('ADMIN');

    const sessionVal = extractCookieValue(login.headers['set-cookie'], 'gnp_session');
    const adminCheck = await request(app)
      .get('/api/auth/admin-check')
      .set('Cookie', [`gnp_session=${sessionVal}`]);
    expect(adminCheck.status).toBe(200);
    expect(adminCheck.body.role).toBe('ADMIN');
  });

  test('rate limits repeated login attempts with 429', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'missing@example.com', password: 'wrong' });
      expect(res.status).toBe(401);
    }
    const blocked = await request(app)
      .post('/api/auth/login')
      .send({ email: 'missing@example.com', password: 'wrong' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
  });

  test('unauthenticated access to /me returns 401', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });
});
