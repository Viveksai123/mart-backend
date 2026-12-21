import { Role } from '@prisma/client';

/** Hardcoded super admin. Whoever logs in with this Google account becomes SUPER_ADMIN. */
export const SUPER_ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'periketiviveksai04@gmail.com').toLowerCase();

/** Role groups used across controllers */
export const ADMIN_ROLES: Role[] = [Role.SUPER_ADMIN];
export const STAFF_ROLES: Role[] = [
  Role.SUPER_ADMIN,
  Role.DISTRICT_MANAGER,
  Role.MANDAL_COORDINATOR,
  Role.VILLAGE_COORDINATOR,
  Role.WAREHOUSE_MANAGER,
  Role.ACCOUNTS_MANAGER,
];
export const REGIONAL_ROLES: Role[] = [Role.DISTRICT_MANAGER, Role.MANDAL_COORDINATOR, Role.VILLAGE_COORDINATOR];
export const EARNING_ROLES: Role[] = [
  Role.SALES_ASSOCIATE,
  Role.CUSTOMER,
  Role.VILLAGE_COORDINATOR,
  Role.MANDAL_COORDINATOR,
  Role.DISTRICT_MANAGER,
  Role.DELIVERY_PARTNER,
];
