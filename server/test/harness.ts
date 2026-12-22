import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import { connect, migrate } from "../src/db.ts";
import { tempPostgres } from "../src/devdb.ts";
import type { DeviceEvent, PlanDose } from "../src/doses.ts";
import { runMonitor } from "../src/monitor.ts";

export type SyncReply = { serverTime: number; graceSeconds: number; stored: number; plan: PlanDose[] };

/** A real server on a real Postgres, with a clock the caller controls. */
export async function start(startAt: string) {
  const pg = await tempPostgres();
  const db = connect(pg.url);
  await migrate(db);
  let now = new Date(startAt);
  const server = createApp({ db, clock: () => now }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let users = 0;

  const h = {
    db, base,
    now: () => now,
    at(iso: string) { now = new Date(iso); },
    set(d: Date) { now = d; },
    monitor: () => runMonitor(db, now),

    async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      const res = await fetch(base + path, {
        method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      let json: any = text;
      try { json = JSON.parse(text); } catch { /* csv or empty */ }
      return { status: res.status, body: json, headers: res.headers };
    },

    async user() {
      const email = `user${++users}@example.test`;
      const r = await h.call("POST", "/api/auth/register", { email, name: `User ${users}`, password: "correct horse" });
      const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
      return { email, cookie, call: (m: string, p: string, b?: unknown) => h.call(m, p, b, { cookie }) };
    },

    /** A doctor with one dispenser. */
    async dispenser(timezone = "UTC") {
      const doctor = await h.user();
      const { body } = await doctor.call("POST", "/api/devices", { name: "Kitchen", timezone });
      const id = body.id as number;
      const token = body.token as string;
      let seq = 0;
      const ev = (type: DeviceEvent["type"], doseId?: string, pills?: number[]): DeviceEvent =>
        ({ seq: seq++, type, at: Math.floor(now.getTime() / 1000), doseId, pills });
      return {
        doctor, id, token, ev,
        schedule: async (time: string, pills = [1, 0, 0, 0]) =>
          (await doctor.call("POST", `/api/devices/${id}/schedules`, { time, pills })).body.id as number,
        edit: (sid: number, time: string, pills = [1, 0, 0, 0]) =>
          doctor.call("PUT", `/api/devices/${id}/schedules/${sid}`, { time, pills }),
        sync: async (events: DeviceEvent[] = [], opts: { queued?: number; installId?: string } = {}) =>
          (await h.call("POST", "/device/v1/sync",
            { installId: opts.installId ?? "install-1", queued: opts.queued ?? 0, events },
            { authorization: `Bearer ${token}` })).body as SyncReply,
        dose: async (doseId: string) => (await db.query("SELECT * FROM doses WHERE id=$1", [doseId])).rows[0],
        alerts: async () => (await db.query(
          "SELECT kind, resolved_at IS NULL AS open FROM alerts WHERE device_id=$1 ORDER BY id", [id])).rows
          .map((a) => `${a.kind}${a.open ? "" : " (resolved)"}`),
      };
    },

    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await db.end();
      await pg.stop();
    },
  };
  return h;
}
