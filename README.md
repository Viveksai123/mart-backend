# FAMILY MART – Backend API

NestJS 11 + Prisma 6 + PostgreSQL (Neon). REST API at `http://localhost:4000/api`.

## Run

```bash
npm install
npx prisma migrate deploy   # apply DB migrations (already applied to the Neon DB)
npm run db:seed             # categories, 29 products, commission rates, admin (safe to re-run)
npm run start:dev           # dev with auto-reload
```

Copy `.env.example` → `.env` on a new machine. **Never commit `.env`.**

## Folder structure

```
prisma/
  schema.prisma          all tables (Users, Districts, Mandals, Villages, Products, Orders, CommissionLedger, …)
  migrations/            SQL migrations
  seed.ts                initial data
src/
  main.ts                bootstrap: helmet, CORS, validation, /api prefix
  app.module.ts          wires modules + global JWT & role guards
  common/                constants (hardcoded admin email), guards, decorators, utils
  prisma/                PrismaService
  auth/                  Google login → JWT, /auth/me profile
  users/                 members, role/area assignment, associate registers customers, referral lookup
  locations/             districts → mandals → villages
  catalog/               categories & products (+ barcode lookup)
  coupons/               coupon CRUD + validation
  orders/                checkout, UPI reference submit/verify, status flow, cancel, stock reservation
  commissions/           commission engine, rates, ledger approval, service fees, payouts
  groups/                village group purchasing (bulk list, savings, family bills)
  deliveries/            assign partner, partner status updates (COD collection)
  support/               returns/refunds & complaints
  inventory/             suppliers, purchase orders, batches/expiry, stock in/out, alerts
  reports/               dashboard: revenue, district/mandal/village sales, top products
  settings/              admin-editable settings (UPI ID, delivery fee, loyalty)
  audit/                 audit log
```

## Key business rules

- `periketiviveksai04@gmail.com` is always **SUPER_ADMIN** (`src/common/constants.ts`). Everyone else joins as CUSTOMER; admin assigns roles in **Members**.
- **Payment:** UPI QR (amount pre-filled) → customer enters UTR → Accounts verifies → order confirmed. COD is marked paid when delivered. UPI orders cannot be packed/dispatched until verified.
- **Commission** is created only when an order is **DELIVERED and PAID**, on the eligible net amount (after coupon/points, excluding delivery fee). Cancel/return/refund reverses it automatically (voids pending entries, adds negative entries for approved ones). No joining/recruitment income exists anywhere in the code. Referral rate is capped at 2%.
- Entries start PENDING → Accounts approves → member requests payout (capped at approved balance) → Accounts marks paid with a reference.
- Stock is decremented atomically on order (no overselling) and restored on cancel/return.

## Deploy (example: Render – any Node host works the same way)

1. Push this folder to its own GitHub repo (`.env` is git-ignored – never commit it).
2. Render → **New → Web Service** → pick the repo. Region: **Singapore** (closest to the Neon DB in Sydney).
   | Setting | Value |
   |---|---|
   | Build command | `npm ci && npm run build` |
   | Start command | `npm run start:prod` (applies pending DB migrations, then starts) |
   | Health check path | `/api/health` (also checks the database) |
3. **Environment variables** (see `.env.example`):
   `NODE_ENV=production`, `DATABASE_URL`, `DIRECT_URL`, `GOOGLE_CLIENT_ID`, `JWT_SECRET`, `JWT_EXPIRES_IN=7d`,
   `ADMIN_EMAIL`, `FRONTEND_URL`, optional `UPI_ID`, `UPI_PAYEE_NAME`. Don't set `PORT` – Render provides it.
   - `FRONTEND_URL`: decide your Vercel project name first, then set e.g.
     `https://familymart.vercel.app,https://familymart-*.vercel.app` (2nd entry = Vercel preview deploys).
     Add your custom domain later the same way (comma separated).
4. Deploy, then open `https://<your-service>.onrender.com/api/health` → `{"status":"ok","db":"ok"}`.

If a key is missing the service stops at startup and the log lists exactly which ones.
If the browser shows a CORS error, the log says `CORS blocked origin <url>` – add that URL to `FRONTEND_URL`.
Render's free plan sleeps after 15 min idle; the first request after that takes ~30–50 s.
