import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

/**
 * A real, disposable Postgres for tests, the simulator and `npm run dev`; no Docker needed.
 * With TEST_DATABASE_URL set (as in CI) it uses that server and a new database on it.
 */
export async function tempPostgres(): Promise<{ url: string; stop: () => Promise<void> }> {
  const base = process.env.TEST_DATABASE_URL;
  if (base) {
    const name = `pillpoint_${Date.now()}_${process.pid}`;
    const run = async (sql: string) => {
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      try { await c.query(sql); } finally { await c.end(); }
    };
    await run(`CREATE DATABASE ${name}`);
    const url = new URL(base);
    url.pathname = `/${name}`;
    return { url: url.href, stop: () => run(`DROP DATABASE ${name} WITH (FORCE)`) };
  }
  const dir = mkdtempSync(join(tmpdir(), "pillpoint-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: dir, port, user: "postgres", password: "postgres", persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"], postgresFlags: ["-h", "127.0.0.1"],
    onLog: () => {}, onError: () => {},
  });
  await server.initialise();
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    stop: async () => { await server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); },
  };
}
