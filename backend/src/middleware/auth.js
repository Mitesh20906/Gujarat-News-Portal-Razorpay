const { verifySessionToken } = require('../lib/crypto');
const { SESSION_COOKIE_NAME } = require('./csrf');

function createAuthMiddleware({ prisma, sessionSecret }) {
  async function requireAuth(req, res, next) {
    const token = req.cookies && req.cookies[SESSION_COOKIE_NAME];
    if (!token) {
      return res.status(401).json({
        error: 'Authentication required.',
        code: 'AUTH_REQUIRED',
      });
    }

    const payload = verifySessionToken(token, sessionSecret);
    if (!payload) {
      return res.status(401).json({
        error: 'Invalid or expired session.',
        code: 'SESSION_INVALID',
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
      },
    });

    if (!user) {
      return res.status(401).json({
        error: 'Account no longer exists.',
        code: 'SESSION_INVALID',
      });
    }

    req.user = user;
    return next();
  }

  function requireRole(...allowedRoles) {
    return (req, res, next) => {
      if (!req.user) {
        return res.status(401).json({
          error: 'Authentication required.',
          code: 'AUTH_REQUIRED',
        });
      }
      if (!allowedRoles.includes(req.user.role)) {
        return res.status(403).json({
          error: 'Insufficient permissions.',
          code: 'FORBIDDEN',
        });
      }
      return next();
    };
  }

  return {
    requireAuth,
    requireRole,
    requireAdmin: requireRole('ADMIN'),
  };
}

module.exports = {
  createAuthMiddleware,
};
