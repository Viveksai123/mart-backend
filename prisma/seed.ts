/**
 * Seed: categories, the FAMILY MART product list, commission rules, settings and the main admin.
 * Prices are STARTING PRICES ONLY – update real MRP / selling prices from Admin → Products.
 * Safe to run multiple times (upserts by SKU).
 */
import 'dotenv/config';
import { CommissionType, PrismaClient, Role } from '@prisma/client';

const prisma = new PrismaClient();

const categories = [
  { name: 'Rice & Grains', nameTe: 'బియ్యం & ధాన్యాలు', slug: 'rice-grains', icon: '🌾', sortOrder: 1 },
  { name: 'Dals & Pulses', nameTe: 'పప్పులు', slug: 'dals-pulses', icon: '🫘', sortOrder: 2 },
  { name: 'Flours & Rava', nameTe: 'పిండి & రవ్వ', slug: 'flours-rava', icon: '🥣', sortOrder: 3 },
  { name: 'Spices & Masalas', nameTe: 'మసాలా దినుసులు', slug: 'spices', icon: '🌶️', sortOrder: 4 },
  { name: 'Sugar, Salt & Essentials', nameTe: 'చక్కెర, ఉప్పు & నిత్యావసరాలు', slug: 'essentials', icon: '🧂', sortOrder: 5 },
  { name: 'Dry Fruits & Nuts', nameTe: 'గింజలు', slug: 'nuts-seeds', icon: '🥜', sortOrder: 6 },
];

// [sku, name, nameTe, unit, mrp, price, categorySlug]
const products: [string, string, string, string, number, number, string][] = [
  ['FM-RICE-1KG', 'Rice', 'బియ్యం', '1 kg', 70, 62, 'rice-grains'],
  ['FM-TOOR-1KG', 'Red Gram / Toor Dal', 'కందిపప్పు', '1 kg', 180, 165, 'dals-pulses'],
  ['FM-URAD-1KG', 'Black Gram / Urad Dal', 'మినపప్పు', '1 kg', 160, 145, 'dals-pulses'],
  ['FM-MOONG-1KG', 'Green Gram / Moong Dal', 'పెసరపప్పు', '1 kg', 150, 135, 'dals-pulses'],
  ['FM-CHANA-1KG', 'Bengal Gram / Chana Dal', 'శనగపప్పు', '1 kg', 110, 98, 'dals-pulses'],
  ['FM-RCHANA-1KG', 'Roasted Bengal Gram', 'వేయించిన శనగపప్పు', '1 kg', 140, 125, 'dals-pulses'],
  ['FM-ATTA-1KG', 'Wheat Flour', 'గోధుమ పిండి', '1 kg', 60, 52, 'flours-rava'],
  ['FM-BESAN-500G', 'Gram Flour / Besan', 'శనగపిండి', '500 g', 60, 54, 'flours-rava'],
  ['FM-WRAVA-1KG', 'Wheat Rava', 'గోధుమ రవ్వ', '1 kg', 65, 58, 'flours-rava'],
  ['FM-URAVA-1KG', 'Rava / Upma Rava', 'ఉప్మా రవ్వ', '1 kg', 60, 54, 'flours-rava'],
  ['FM-POHA-1KG', 'Flattened Rice / Poha', 'అటుకులు', '1 kg', 80, 70, 'rice-grains'],
  ['FM-SAGO-100G', 'Sago', 'సగ్గుబియ్యం', '100 g', 20, 18, 'rice-grains'],
  ['FM-SALT-1KG', 'Salt', 'ఉప్పు', '1 kg', 30, 26, 'essentials'],
  ['FM-MUST-100G', 'Mustard Seeds', 'ఆవాలు', '100 g', 20, 18, 'spices'],
  ['FM-CUMIN-100G', 'Cumin Seeds', 'జీలకర్ర', '100 g', 60, 52, 'spices'],
  ['FM-CORI-250G', 'Coriander Seeds', 'ధనియాలు', '250 g', 50, 44, 'spices'],
  ['FM-METHI-50G', 'Fenugreek Seeds', 'మెంతులు', '50 g', 12, 10, 'spices'],
  ['FM-PEPPER-30G', 'Black Pepper', 'మిరియాలు', '30 g', 40, 35, 'spices'],
  ['FM-CLOVE-30G', 'Cloves', 'లవంగాలు', '30 g', 50, 44, 'spices'],
  ['FM-CINN-30G', 'Cinnamon', 'దాల్చిన చెక్క', '30 g', 30, 26, 'spices'],
  ['FM-BAY-20G', 'Bay Leaf', 'బిర్యానీ ఆకు', '20 g', 15, 12, 'spices'],
  ['FM-POPPY-50G', 'Poppy Seeds', 'గసగసాలు', '50 g', 120, 110, 'spices'],
  ['FM-TAMA-250G', 'Tamarind', 'చింతపండు', '250 g', 60, 52, 'essentials'],
  ['FM-SUGAR-1KG', 'Sugar', 'పంచదార / చక్కెర', '1 kg', 50, 46, 'essentials'],
  ['FM-JAGG-500G', 'Jaggery', 'బెల్లం', '500 g', 45, 40, 'essentials'],
  ['FM-PNUT-500G', 'Peanuts / Groundnuts', 'పల్లీలు / వేరుశనగ గుళ్ళు', '500 g', 80, 72, 'nuts-seeds'],
  ['FM-SESAME-100G', 'Sesame Seeds', 'నువ్వులు', '100 g', 25, 22, 'nuts-seeds'],
  ['FM-MISHRI-100G', 'Mishri / Rock Sugar', 'పటిక బెల్లం', '100 g', 20, 18, 'essentials'],
  ['FM-BATASA-100G', 'Batasha (Sugar Drops)', 'బత్తాసులు', '100 g', 15, 13, 'essentials'],
];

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
