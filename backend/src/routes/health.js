const express = require('express');

function createHealthRouter({ prisma, env }) {
  const router = express.Router();

  router.get('/', (_req, res) => {
    return res.status(200).json({
      status: 'ok',
      service: 'gujarat-news-portal-backend',
      environment: env.NODE_ENV,
      paymentMode: env.RAZORPAY_KEY_ID ? 'test' : 'not_configured',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/db', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return res.status(200).json({
        status: 'ok',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch {
      return res.status(503).json({
        status: 'error',
        database: 'disconnected',
        timestamp: new Date().toISOString(),
      });
    }
  });

  return router;
}

module.exports = {
  createHealthRouter,
};
