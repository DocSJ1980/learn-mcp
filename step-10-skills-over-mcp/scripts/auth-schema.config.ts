// Used only by the Better Auth CLI to generate the D1 schema (pnpm run auth:schema).
// It builds the same auth config as the Worker, on a throwaway in-memory SQLite
// database, because the CLI can't open a D1 binding. Nothing here runs in the Worker.
import { DatabaseSync } from "node:sqlite";
import { getAuth } from "../src/auth";

// Only the fields getAuth reads. These values are placeholders, never used to sign anything.
const fakeEnv = {
  DB: new DatabaseSync(":memory:"),
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
} as unknown as Env;

export const auth = getAuth(fakeEnv);
