// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when a
// .dev.vars file exists. Declaring them here keeps the type check the same on a
// fresh clone. Set the real values with `wrangler secret put BETTER_AUTH_SECRET` and
// `wrangler secret put DATABASE_URL`.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    DATABASE_URL: string;
  }
}
interface Env {
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
}
