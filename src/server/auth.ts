import { betterAuth } from 'better-auth';
import type { D1Database } from '@cloudflare/workers-types';

export function createAuth(db: D1Database, secret: string, baseURL: string) {
  return betterAuth({
    database: db,
    secret,
    baseURL,
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    trustedOrigins: [baseURL],
  });
}
