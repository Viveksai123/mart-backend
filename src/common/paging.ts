/**
 * Opt-in server-side pagination.
 *  - Without ?page=  → the endpoint returns a plain array (old behaviour, used by dropdowns etc.).
 *  - With ?page=N&pageSize=M → { items, total, page, pageSize, pages }.
 * Filters and search are applied in the database BEFORE paging, so search covers every record.
 */
export interface Page<T> { items: T[]; total: number; page: number; pageSize: number; pages: number }
export interface PageArgs { page: number; pageSize: number; skip: number; take: number }

export function pageArgs(page?: string, pageSize?: string): PageArgs | null {
  if (page === undefined || page === '') return null;
  const p = Math.max(1, Math.floor(Number(page)) || 1);
  const size = Math.min(100, Math.max(5, Math.floor(Number(pageSize)) || 25));
  return { page: p, pageSize: size, skip: (p - 1) * size, take: size };
}

/** Run count + find together when paged; otherwise just find with the legacy limit */
export async function paged<T>(
  args: PageArgs | null,
  count: () => Promise<number>,
  find: (window: { skip?: number; take?: number }) => Promise<T[]>,
  legacyTake?: number,
): Promise<T[] | Page<T>> {
  if (!args) return find(legacyTake ? { take: legacyTake } : {});
  const [total, items] = await Promise.all([count(), find({ skip: args.skip, take: args.take })]);
  return { items, total, page: args.page, pageSize: args.pageSize, pages: Math.max(1, Math.ceil(total / args.pageSize)) };
}

/** Case-insensitive "contains" for Prisma */
export const ci = (q: string) => ({ contains: q.trim(), mode: 'insensitive' as const });
