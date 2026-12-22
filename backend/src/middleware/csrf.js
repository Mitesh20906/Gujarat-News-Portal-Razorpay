const { safeEqualStrings, generateCsrfToken } = require('../lib/crypto');

const SESSION_COOKIE_NAME = 'gnp_session';
const CSRF_COOKIE_NAME = 'gnp_csrf';
const CSRF_HEADER_NAME = 'x-csrf-token';
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function getOriginFromReferer(referer) {
  if (typeof referer !== 'string' || !referer) {
    return null;
  }
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function setCsrfCookie(res, token, cookieSecure) {
  res.cookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false, // Must be readable by frontend JS to echo in X-CSRF-Token header
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
    maxAge: 24 * 60 * 60 * 1000,
  });
}

function issueCsrfToken(cookieSecure) {
  return (_req, res) => {
    const token = generateCsrfToken();
    setCsrfCookie(res, token, cookieSecure);
    return res.status(200).json({ csrfToken: token });
  };
}

function createCsrfProtection(allowedOrigin) {
  return (req, res, next) => {
    // Webhooks use raw-body HMAC signature authentication, not browser cookies.
    if (req.originalUrl && req.originalUrl.startsWith('/api/webhooks/')) {
      return next();
    }

    if (!STATE_CHANGING_METHODS.has(req.method)) {
      return next();
    }

    // 1. Verify Origin (or Referer origin) when supplied by a browser.
    const requestOrigin = req.headers.origin || getOriginFromReferer(req.headers.referer);
    if (requestOrigin && requestOrigin !== allowedOrigin) {
      return res.status(403).json({
        error: 'Invalid request origin.',
        code: 'CSRF_ORIGIN_MISMATCH',
      });
    }

    // 2. For authenticated cookie sessions, enforce double-submit CSRF token.
    const hasSessionCookie = Boolean(req.cookies && req.cookies[SESSION_COOKIE_NAME]);
    if (hasSessionCookie) {
      const csrfCookie = req.cookies[CSRF_COOKIE_NAME];
      const csrfHeader = req.headers[CSRF_HEADER_NAME];
      if (!csrfCookie || !csrfHeader || !safeEqualStrings(csrfCookie, String(csrfHeader))) {
        return res.status(403).json({
          error: 'Missing or invalid CSRF token.',
          code: 'CSRF_TOKEN_INVALID',
        });
      }
    }

    return next();
  };
}

module.exports = {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  setCsrfCookie,
  issueCsrfToken,
  createCsrfProtection,
};
