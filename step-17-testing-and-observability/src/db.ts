import { Client } from "pg";

/**
 * The one place the Worker talks to Neon (the business database).
 *
 * Each request gets its own pg Client: a Worker may not keep a connection open
 * between requests, and nothing about one caller may live in module scope.
 *
 * The connection string is Hyperdrive's (env.HYPERDRIVE.connectionString), so
 * "connecting" is cheap: the client talks to Hyperdrive, close to the Worker,
 * and Hyperdrive lends it one of the warm connections it keeps open to Neon.
 * Its pool works in transaction mode: a connection is ours from BEGIN to
 * COMMIT, then goes back to the pool and is RESET for the next borrower, which
 * may be another company's request. So nothing about a caller may be set on
 * the connection itself, only inside the transaction (book lesson 19.9).
 */

/** Thrown when Neon can't be reached or the connection drops. Tools turn it into a retryable error. */
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The business database did not respond.", { cause });
    this.name = "DatabaseUnavailableError";
  }
}

/** True for database errors that mean "couldn't reach Neon", not "this query is wrong". */
export function isUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && (code === "58000" || code.startsWith("08"));
}

/** The subset of a pg Client that code running inside withDb may use. */
export type Db = Pick<Client, "query">;

/**
 * Creates a Client with an error listener attached.
 *
 * A pg Client is an EventEmitter. If the connection drops while the client is
 * idle (Neon suspends a compute, the network blips, or the socket closes after
 * end()), it emits "error". With no listener, Node's rule makes that an
 * unhandled error that fails the whole request. With one, it is only logged.
 * The log never includes the connection string, a message or a row.
 */
export function createClient(connectionString: string): Client {
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    // The code only, never the message: messages can quote values (book lesson 19.10).
    console.error(JSON.stringify({ event: "pg_client_error", code: (error as { code?: string }).code ?? null, type: error.name }));
  });
  return client;
}

/**
 * Connects, runs `work` inside one transaction, then always closes the client.
 *
 * Transactions are READ ONLY unless a caller asks otherwise, so a read tool
 * can't change data even if its SQL were wrong: Postgres refuses the write
 * (SQLSTATE 25006).
 *
 * Tools never call this directly: they call forTenant below, which sets the
 * company first. On its own, withDb sets no company, so row-level security
 * shows it no business rows at all.
 */
export async function withDb<T>(
  connectionString: string,
  work: (db: Db) => Promise<T>,
  { readOnly = true }: { readOnly?: boolean } = {},
): Promise<T> {
  const client = createClient(connectionString);
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => {});
    throw new DatabaseUnavailableError(error);
  }
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // ROLLBACK fails too if the connection is gone; the original error is the useful one.
    await client.query("ROLLBACK").catch(() => {});
    // Hyperdrive answers 58000 (system_error) when it can't reach Neon in time,
    // as on the first call after a compute has been suspended; class 08 is a
    // lost connection. Both are worth one more try, so say so (seen live in step 13).
    if (isUnavailable(error)) throw new DatabaseUnavailableError(error);
    throw error;
  } finally {
    // Step 17: the live logs showed one pg_client_error on EVERY request, fired by the
    // socket closing after we had finished. A log line that cries wolf hides real
    // errors, so once the work is done a closing error is expected and not logged.
    client.removeAllListeners("error");
    client.on("error", () => {});
    await client.end().catch(() => {});
  }
}

/** Which database, and which company the work is for. The company comes only from the verified token. */
export type TenantConnection = { databaseUrl: string; orgId: string };

/**
 * The only way a tool reaches business data (book lesson 19.9).
 *
 * Opens one transaction, sets the company for that transaction only, runs the
 * tool's queries, and commits:
 *
 *     BEGIN [READ ONLY];
 *     SELECT set_config('app.tenant_id', $1, true);   -- $1: the company, a parameter, never pasted into SQL
 *     ... the tool's queries ...
 *     COMMIT;
 *
 * `true` means "local to this transaction": the setting ends at COMMIT or
 * ROLLBACK, so when Hyperdrive lends this connection to another company's
 * request, nothing of ours is left on it. Row-level security (migration 0007)
 * then shows the queries only this company's rows. The queries still name the
 * company as a parameter too, so a cache or a missing policy can't mix
 * companies either: each lock covers the other.
 */
export async function forTenant<T>(
  ctx: TenantConnection,
  work: (db: Db) => Promise<T>,
  { readOnly = true }: { readOnly?: boolean } = {},
): Promise<T> {
  // An empty company would match no rows anyway; refuse it loudly instead of returning empty answers.
  if (!ctx.orgId) throw new Error("forTenant needs a company.");
  return withDb(
    ctx.databaseUrl,
    async (db) => {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      return work(db);
    },
    { readOnly },
  );
}
