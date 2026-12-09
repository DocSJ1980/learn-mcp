// Creates the three local test users (pnpm run seed:local), with `pnpm run dev` running:
//   Alice (admin) and Amir (member) in Alice's company  -> "Company A"
//   Bilal (admin) in Bilal's company                    -> "Company B"
// Each sign-up also creates that user's personal company. Amir is then added to
// Alice's company as a member, so he has two companies and sees the choose-company page.
//
// Local only: it talks to http://localhost:8787 and the local D1 copy, never to Cloudflare.
// The password comes from TEST_USER_PASSWORD in .dev.vars and is never printed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const BASE = "http://localhost:8787";
const DB_NAME = "learn-mcp-step-13-auth";

const vars = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.includes("=") && !line.trimStart().startsWith("#"))
    .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]),
);
const password = vars.TEST_USER_PASSWORD;
if (!password || password.startsWith("replace-")) {
  throw new Error("Set TEST_USER_PASSWORD in .dev.vars first (any throwaway value, at least 10 characters).");
}

const USERS = [
  { name: "Alice", email: "alice@stockroom.test" },
  { name: "Amir", email: "amir@stockroom.test" },
  { name: "Bilal", email: "bilal@stockroom.test" },
];

function d1(sql) {
  const out = execFileSync("pnpm", ["exec", "wrangler", "d1", "execute", DB_NAME, "--local", "--json", "--command", sql], {
    encoding: "utf8",
  });
  return JSON.parse(out)[0].results;
}

async function signUp({ name, email }) {
  const response = await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password }),
  });
  if (response.ok) return console.log(`created ${email}`);
  const body = await response.json().catch(() => ({}));
  if (body.code === "USER_ALREADY_EXISTS" || response.status === 422) return console.log(`${email} already exists`);
  throw new Error(`sign-up for ${email} failed: ${response.status} ${JSON.stringify(body)}`);
}

for (const user of USERS) await signUp(user);

const ids = Object.fromEntries(
  d1(`SELECT "email", "id" FROM "user" WHERE "email" IN ('alice@stockroom.test','amir@stockroom.test')`).map((r) => [r.email, r.id]),
);
const [aliceCompany] = d1(
  `SELECT "organizationId" FROM "member" WHERE "userId" = '${ids["alice@stockroom.test"]}' AND "role" = 'admin' ORDER BY "createdAt" LIMIT 1`,
);
const already = d1(
  `SELECT 1 FROM "member" WHERE "userId" = '${ids["amir@stockroom.test"]}' AND "organizationId" = '${aliceCompany.organizationId}'`,
);
if (already.length === 0) {
  d1(
    `INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES ` +
      `('${crypto.randomUUID()}','${aliceCompany.organizationId}','${ids["amir@stockroom.test"]}','member','${new Date().toISOString()}')`,
  );
  console.log("added Amir to Alice's company as a member");
} else {
  console.log("Amir is already a member of Alice's company");
}
console.log("Done. Sign in as alice@, amir@ or bilal@stockroom.test with TEST_USER_PASSWORD.");
