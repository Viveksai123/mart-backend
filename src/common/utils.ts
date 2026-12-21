import { randomBytes } from 'crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function randomCode(length = 6): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** e.g. FM-20261221-7K3QX */
export function makeOrderNo(prefix = 'FM'): string {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${prefix}-${ymd}-${randomCode(5)}`;
}

/** Round to 2 decimals (money) */
export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const toNum = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
