require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { hashPassword } = require('../src/lib/crypto');

const prisma = new PrismaClient();

const PLANS = [
  {
    code: 'MONTHLY_PASS',
    nameGu: 'માસિક ડિજિટલ પાસ',
    nameEn: 'Monthly Digital Pass',
    descriptionGu: '૩૦ દિવસ માટે તમામ ગુજરાતી પ્રીમિયમ સમાચાર વાંચવાની એક-વખતની ઍક્સેસ.',
    amountPaise: 9900,
    currency: 'INR',
    durationDays: 30,
    isActive: true,
  },
  {
    code: 'ANNUAL_PASS',
    nameGu: 'વાર્ષિક ડિજિટલ પાસ',
    nameEn: 'Annual Digital Pass',
    descriptionGu: '૩૬૫ દિવસ માટે તમામ ગુજરાતી પ્રીમિયમ સમાચાર વાંચવાની એક-વખતની ઍક્સેસ.',
    amountPaise: 49900,
    currency: 'INR',
    durationDays: 365,
    isActive: true,
  },
];

async function upsertDemoAccount({ email, name, password, role, label }) {
  if (!email && !password) {
    console.log(`[seed] Skipping ${label} account (env vars not configured).`);
    return;
  }
  if (!email || !password) {
    throw new Error(`[seed] Both email and password must be set for ${label} account.`);
  }
  if (password.length < 8) {
    throw new Error(`[seed] Password for ${label} account must be at least 8 characters.`);
  }

  const normalizedEmail = email.trim().toLowerCase();
  const passwordHash = await hashPassword(password);

  await prisma.user.upsert({
    where: { email: normalizedEmail },
    update: { name, role },
    create: {
      email: normalizedEmail,
      name,
      passwordHash,
      role,
    },
  });

  console.log(`[seed] Upserted ${label} account (${normalizedEmail}, role=${role}).`);
}

async function main() {
  for (const plan of PLANS) {
    await prisma.plan.upsert({
      where: { code: plan.code },
      update: {
        nameGu: plan.nameGu,
        nameEn: plan.nameEn,
        descriptionGu: plan.descriptionGu,
        amountPaise: plan.amountPaise,
        currency: plan.currency,
        durationDays: plan.durationDays,
        isActive: plan.isActive,
      },
      create: plan,
    });
  }
  console.log(`[seed] Upserted ${PLANS.length} subscription plans.`);

  await upsertDemoAccount({
    email: process.env.SEED_ADMIN_EMAIL,
    name: process.env.SEED_ADMIN_NAME || 'Portal Admin',
    password: process.env.SEED_ADMIN_PASSWORD,
    role: 'ADMIN',
    label: 'ADMIN',
  });

  await upsertDemoAccount({
    email: process.env.SEED_USER_EMAIL,
    name: process.env.SEED_USER_NAME || 'Demo Reader',
    password: process.env.SEED_USER_PASSWORD,
    role: 'USER',
    label: 'USER',
  });
}

main()
  .catch((err) => {
    console.error('[seed] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
