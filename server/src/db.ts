import { readFileSync } from "node:fs";
import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function connect(connectionString: string, max = 10): Db {
  const pool = new pg.Pool({ connectionString, max });
  pool.on("error", (err) => console.error("idle postgres client failed:", err.message));
  return pool;
}

export async function migrate(db: Db) {
  await tx(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(7455)"); // two servers booting at once
    await c.query(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  });
}

export async function tx<T>(db: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  let broken: Error | undefined;
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch((e) => (broken = e));
    throw err;
  } finally {
    c.release(broken);
  }
}
