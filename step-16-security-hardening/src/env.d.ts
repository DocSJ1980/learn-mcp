// Secrets are not in cloudflare.config.ts, so `cf workers types` doesn't see them.
// Declaring them here keeps the type check the same on a fresh clone. Set the
// real values with `cf workers secrets update BETTER_AUTH_SECRET` and
// `cf workers secrets update CONFIRM_SECRET` (SECURITY.md).
//
// There is no database secret: the Worker reaches Neon only through the
// HYPERDRIVE binding in cloudflare.config.ts, as the connector role.
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** At least 32 bytes; seals confirmations of destructive tools (step 16). */
    CONFIRM_SECRET: string;
    /** Only while rotating BETTER_AUTH_SECRET: "2:new,1:old" (SECURITY.md). */
    BETTER_AUTH_SECRETS?: string;
  }
}
interface Env {
  BETTER_AUTH_SECRET: string;
  CONFIRM_SECRET: string;
  BETTER_AUTH_SECRETS?: string;
}

// Skill files are bundled as text with Vite's ?raw suffix (cloudflare.config.ts header).
declare module "*.md?raw" {
  const text: string;
  export default text;
}
