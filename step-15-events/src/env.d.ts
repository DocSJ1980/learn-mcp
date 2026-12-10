// Secrets are not in wrangler.jsonc, so `wrangler types` only sees them when a
// .dev.vars file exists. Declaring them here keeps the type check the same on a
// fresh clone. Set the real value with `wrangler secret put BETTER_AUTH_SECRET`.
//
// There is no database secret: the Worker reaches Neon only through the
// HYPERDRIVE binding in wrangler.jsonc, as the connector role.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
interface Env {
  BETTER_AUTH_SECRET: string;
}

// Skill files are bundled as text (the "rules" entry in wrangler.jsonc).
declare module "*.md" {
  const text: string;
  export default text;
}
