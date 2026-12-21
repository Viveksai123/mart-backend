import { Logger } from '@nestjs/common';

const logger = new Logger('Env');

const REQUIRED = ['DATABASE_URL', 'DIRECT_URL', 'GOOGLE_CLIENT_ID', 'JWT_SECRET'] as const;

/**
 * Validate environment variables at startup so a bad deploy fails immediately
 * with a readable message instead of breaking at the first request.
 */
export function validateEnv() {
  const isProd = process.env.NODE_ENV === 'production';
  const errors: string[] = [];

  for (const key of REQUIRED) if (!process.env[key]?.trim()) errors.push(`${key} is missing`);

  if (process.env.JWT_SECRET && process.env.JWT_SECRET.length < 32) errors.push('JWT_SECRET must be at least 32 characters');
  if (process.env.GOOGLE_CLIENT_ID && !process.env.GOOGLE_CLIENT_ID.endsWith('.apps.googleusercontent.com'))
    errors.push('GOOGLE_CLIENT_ID does not look like a Google OAuth web client ID');
  for (const k of ['DATABASE_URL', 'DIRECT_URL'])
    if (process.env[k] && !/^postgres(ql)?:\/\//.test(process.env[k]!)) errors.push(`${k} must start with postgresql://`);

  if (isProd) {
    const fe = process.env.FRONTEND_URL || '';
    if (!fe) errors.push('FRONTEND_URL is missing (your deployed frontend URL, e.g. https://familymart.vercel.app)');
    else if (fe.split(',').some((o) => o.trim().startsWith('http://') && !o.includes('localhost')))
      logger.warn('FRONTEND_URL contains a non-HTTPS origin');
  }

  if (!process.env.UPI_ID) logger.warn('UPI_ID not set – set it later in Admin → Settings');

  if (errors.length) {
    throw new Error(`Invalid environment configuration:\n  - ${errors.join('\n  - ')}\nSee .env.example`);
  }
}

/** Origins from FRONTEND_URL (comma separated). Supports wildcards like https://*.vercel.app */
export function corsOrigins(): (string | RegExp)[] {
  const raw = process.env.FRONTEND_URL || 'http://localhost:3000';
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean)
    .map((o) =>
      o.includes('*') ? new RegExp('^' + o.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+') + '$', 'i') : o,
    );
}
