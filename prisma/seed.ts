/**
 * Seed: categories, the FAMILY MART product list, commission rules, settings and the main admin.
 * Prices are STARTING PRICES ONLY – update real MRP / selling prices from Admin → Products.
 * Safe to run multiple times (upserts by SKU).
 */
import 'dotenv/config';
import { CommissionType, PrismaClient, Role } from '@prisma/client';

const prisma = new PrismaClient();

import { categories, products } from '../src/common/defaults';

async function main() {
  for (const c of categories) {
    await prisma.category.upsert({ where: { slug: c.slug }, create: c, update: c });
  }
  const cats = new Map((await prisma.category.findMany()).map((c) => [c.slug, c.id]));

  for (const [sku, name, nameTe, unit, mrp, price, cat] of products) {
    const groupPrice = Math.round(price * 0.95 * 100) / 100; // ~5% bulk discount
    const purchasePrice = Math.round(price * 0.85 * 100) / 100;
    await prisma.product.upsert({
      where: { sku },
      create: { sku, name, nameTe, unit, mrp, price, groupPrice, purchasePrice, stock: 100, categoryId: cats.get(cat)! },
      update: { name, nameTe, unit, categoryId: cats.get(cat)! }, // never overwrite admin-edited prices/stock
    });
  }

  const rules = [
    { type: CommissionType.REFERRAL, ratePercent: 2, description: 'Customer referrer / sales associate – % of eligible net completed sales (max 2%)' },
    { type: CommissionType.SERVICE_FEE, ratePercent: 1, description: 'Village coordinator approved service fee – % of village net completed sales' },
    { type: CommissionType.MANAGEMENT_FEE, ratePercent: 0.5, description: 'Mandal coordinator approved management fee – % of mandal net completed sales' },
    { type: CommissionType.DELIVERY_FEE, fixedAmount: 20, description: 'Delivery partner fixed payment per delivered order' },
    { type: CommissionType.BONUS, description: 'District manager salary / performance bonus – added manually by admin' },
  ];
  for (const r of rules) await prisma.commissionRule.upsert({ where: { type: r.type }, create: r, update: {} });

  const adminEmail = (process.env.ADMIN_EMAIL || 'periketiviveksai04@gmail.com').toLowerCase();
  await prisma.user.upsert({
    where: { email: adminEmail },
    create: { email: adminEmail, name: 'Super Admin', role: Role.SUPER_ADMIN, referralCode: 'FMADMIN' },
    update: { role: Role.SUPER_ADMIN },
  });

  console.log(`Seeded ${categories.length} categories, ${products.length} products, ${rules.length} commission rules, admin ${adminEmail}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
