const express = require('express');

function serializePlan(plan) {
  return {
    id: plan.id,
    code: plan.code,
    nameGu: plan.nameGu,
    nameEn: plan.nameEn,
    descriptionGu: plan.descriptionGu,
    amountPaise: plan.amountPaise,
    amountInr: plan.amountPaise / 100,
    currency: plan.currency,
    durationDays: plan.durationDays,
  };
}

function createPlansRouter({ prisma }) {
  const router = express.Router();

  router.get('/', async (_req, res) => {
    const plans = await prisma.plan.findMany({
      where: { isActive: true },
      orderBy: { amountPaise: 'asc' },
      select: {
        id: true,
        code: true,
        nameGu: true,
        nameEn: true,
        descriptionGu: true,
        amountPaise: true,
        currency: true,
        durationDays: true,
      },
    });

    return res.status(200).json({
      plans: plans.map(serializePlan),
    });
  });

  return router;
}

module.exports = {
  createPlansRouter,
  serializePlan,
};
