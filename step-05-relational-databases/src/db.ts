import { Client } from "pg";

/**
 * The one place the Worker talks to Neon (the business database).
 *
 * Each request gets its own pg Client: a Worker may not keep a connection open
 * between requests, and nothing about one caller may live in module scope.
 * Opening a fresh connection costs a round trip or two to Neon; step 6 puts
 * Hyperdrive in front, which pools connections, and only the connection
 * string changes.
 */

/** Thrown when Neon can't be reached or the connection drops. Tools turn it into a retryable error. */
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The business database did not respond.", { cause });
    this.name = "DatabaseUnavailableError";
  }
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
 * The log never includes the connection string.
 */
export function createClient(connectionString: string): Client {
  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error(JSON.stringify({ event: "pg_client_error", message: error.message }));
  });
  return client;
}

/**
 * Connects, runs `work` inside one transaction, then always closes the client.
 *
 * Transactions are READ ONLY unless a caller asks otherwise, so a read tool
 * can't change data even if its SQL were wrong: Postgres refuses the write
 * (SQLSTATE 25006). Every tool in this step only reads.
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
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
