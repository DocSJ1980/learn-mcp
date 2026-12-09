// Marks a user's email as verified, so they can accept an invitation.
//
//   pnpm auth:verify-email --email person@example.com --remote   # the deployed server's D1
//   pnpm auth:verify-email --email person@example.com            # the local D1 (pnpm dev)
//
// This server sends no email, so it can never verify an address itself
// (TENANCY.md). Only the platform operator runs this, and only after checking
// OUT OF BAND (a call, a message from a known address) that the person really
// controls that mailbox. Accepting an invitation needs a verified email that
// matches the invitation, so this is the step that vouches for them.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const D1_NAME = "learn-mcp-step-14-auth";

function d1(sql: string, remote: boolean): { results: Record<string, unknown>[] }[] {
  const out = execFileSync(
    "pnpm",
    ["exec", "wrangler", "d1", "execute", D1_NAME, remote ? "--remote" : "--local", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return JSON.parse(out);
}

function main(): void {
  const { values } = parseArgs({ options: { email: { type: "string" }, remote: { type: "boolean", default: false } } });
  const email = (values.email ?? "").trim().toLowerCase();
  // wrangler d1 execute has no query parameters, so the email is checked strictly instead.
  if (!/^[^@\s'"\\]+@[^@\s'"\\]+$/.test(email)) throw new Error("Pass --email <the person's sign-in email>.");
  const found = d1(`SELECT "emailVerified" AS v FROM "user" WHERE "email" = '${email}'`, values.remote)[0]?.results ?? [];
  if (found.length === 0) throw new Error(`No account with ${email}. They must create one on this server first (the accept page lets them).`);
  if (Number(found[0]!.v) === 1) {
    console.log(`${email} is already verified.`);
    return;
  }
  d1(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = '${email}'`, values.remote);
  console.log(`${email} is now verified${values.remote ? " on the deployed server" : " locally"}. They can accept their invitation.`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
