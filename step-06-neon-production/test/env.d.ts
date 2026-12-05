import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The run's own database as the owner, for test set-up only (see vitest.config.ts). */
      TEST_OWNER_DATABASE_URL: string;
    }
  }
}
