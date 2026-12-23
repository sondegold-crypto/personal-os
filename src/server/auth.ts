import { betterAuth } from 'better-auth';

// The Worker supplies a real Cloudflare D1 binding at runtime. Keep this
// boundary independent of ambient Workers globals so the app typechecks in
// both the Vite build and Cloudflare's build environment.
export function createAuth(db: unknown, secret: string, baseURL: string) {
  return betterAuth({
    database: db as never,
    secret,
    baseURL,
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    trustedOrigins: [baseURL],
  });
}