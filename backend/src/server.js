const { loadEnv } = require('./config/env');
const { getPrisma } = require('./lib/prisma');
const { createApp } = require('./app');

async function start() {
  const env = loadEnv();
  const prisma = getPrisma();
  const app = createApp({ prisma, env });

  const server = app.listen(env.PORT, () => {
    console.log(
      `[backend] Gujarat News Portal API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`
    );
  });

  const shutdown = async () => {
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('[backend] Failed to start:', err.message);
  process.exit(1);
});
