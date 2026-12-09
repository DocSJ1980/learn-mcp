import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The run's own database as the owner, for test set-up only (see vitest.config.ts). */
      TEST_OWNER_DATABASE_URL: string;
      /** The enterprise company's own test database as the owner, for set-up only. */
      TEST_RETAILER_OWNER_DATABASE_URL: string;
    }
  }
}

