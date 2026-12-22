import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { checkPassword, hashPassword, hashToken, limiter, newToken } from "./auth.ts";
import { MAX_SCHEDULES, OFFLINE_MS, SESSION_MS } from "./config.ts";
import { tx, type Db, type Tx } from "./db.ts";
import { lockDevice, materialize, rescheduleFuture, sync } from "./doses.ts";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const id = z.coerce.number().int().positive().max(2 ** 31 - 1);
const email = z.string().trim().toLowerCase().pipe(z.email().max(200));
const Register = z.object({ email, name: z.string().trim().min(1).max(80), password: z.string().min(10).max(200) });
const Login = z.object({ email, password: z.string().max(200) });
const zone = z.string().max(60).refine((tz) => {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return /^[A-Za-z]+(\/[A-Za-z0-9_+-]+)*$/.test(tz); } catch { return false; }
}, "must be an IANA time zone such as America/Los_Angeles");
const NewDevice = z.object({ name: z.string().trim().min(1).max(60), timezone: zone });
const Member = z.object({ email, role: z.enum(["patient", "caregiver", "doctor"]) });
const pills = z.array(z.number().int().min(0).max(10)).length(4);
const Schedule = z.object({
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:MM, 24-hour"),
  pills: pills.refine((p) => p.some((n) => n > 0), "must dispense at least one pill"),
});
const Sync = z.object({
  installId: z.string().regex(/^[\w-]{8,64}$/),
  firmware: z.string().max(40).optional(),
  queued: z.number().int().min(0),
  events: z.array(z.object({
    seq: z.number().int().min(0).max(2 ** 31 - 1),
    type: z.enum(["dose_started", "dose_completed", "dose_jammed", "dose_interrupted", "dose_skipped", "boot"]),
    at: z.number().int().min(1_700_000_000).max(4_102_444_800),
    doseId: z.string().max(40).optional(),
    pills: z.array(z.number().int().min(0).max(1000)).length(4).optional(),
  })).max(50),
});

const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export type AppOptions = { db: Db; clock?: () => Date; secureCookies?: boolean };

export function createApp({ db, clock = () => new Date(), secureCookies = false }: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    });
    next();
  });
  app.use(express.json({ limit: "64kb" }));

  const allowLogin = limiter(10, 15 * 60_000);
  const allowRegister = limiter(20, 60 * 60_000);
  const bearer = (req: Request) => /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1];
  const cookie = (req: Request) => /(?:^|;\s*)session=([\w-]+)/.exec(req.get("cookie") ?? "")?.[1];

  async function user(req: Request): Promise<{ id: number; email: string; name: string }> {
    const token = cookie(req);
    const row = token && (await db.query(
      "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>$2",
      [hashToken(token), clock()])).rows[0];
    if (!row) throw new HttpError(401, "sign in first");
    return row;
  }

  /** 404, not 403, for strangers: device ids are guessable and shouldn't reveal who exists. */
  async function member(req: Request, doctorOnly = false) {
    const u = await user(req);
    const deviceId = id.parse(req.params.id);
    const row = (await db.query("SELECT role FROM device_members WHERE device_id=$1 AND user_id=$2", [deviceId, u.id])).rows[0];
    if (!row) throw new HttpError(404, "no such device");
    if (doctorOnly && row.role !== "doctor") throw new HttpError(403, "only a doctor can change this");
    return { user: u, deviceId, role: row.role as string };
  }

  async function startSession(res: Response, userId: number) {
    const token = newToken();
    const now = clock();
    await db.query("DELETE FROM sessions WHERE expires_at <= $1", [now]);
    await db.query("INSERT INTO sessions VALUES ($1,$2,$3)", [hashToken(token), userId, new Date(now.getTime() + SESSION_MS)]);
    res.cookie("session", token, { httpOnly: true, sameSite: "strict", secure: secureCookies, maxAge: SESSION_MS });
  }

  app.get("/healthz", async (_req, res) => { await db.query("SELECT 1"); res.json({ ok: true }); });

  // ---- accounts ----
  app.post("/api/auth/register", async (req, res) => {
    if (!allowRegister(req.ip ?? "", Date.now())) throw new HttpError(429, "too many attempts, try again later");
    const b = Register.parse(req.body);
    const { rows } = await db.query(
      "INSERT INTO users (email, name, password_hash, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id, email, name",
      [b.email, b.name, await hashPassword(b.password), clock()]);
    if (!rows[0]) throw new HttpError(409, "that email already has an account");
    await startSession(res, rows[0].id);
    res.status(201).json(rows[0]);
  });

  app.post("/api/auth/login", async (req, res) => {
    const b = Login.parse(req.body);
    if (!allowLogin(`${req.ip}|${b.email}`, Date.now())) throw new HttpError(429, "too many attempts, try again later");
    const u = (await db.query("SELECT * FROM users WHERE email=$1", [b.email])).rows[0];
    if (!(await checkPassword(b.password, u?.password_hash))) throw new HttpError(401, "wrong email or password");
    await startSession(res, u.id);
    res.json({ id: u.id, email: u.email, name: u.name });
  });

  app.post("/api/auth/logout", async (req, res) => {
    const token = cookie(req);
    if (token) await db.query("DELETE FROM sessions WHERE token_hash=$1", [hashToken(token)]);
    res.clearCookie("session").status(204).end();
  });

  app.get("/api/me", async (req, res) => { res.json(await user(req)); });

  // ---- devices ----
  app.get("/api/devices", async (req, res) => {
    const u = await user(req);
    const { rows } = await db.query(
      `SELECT d.id, d.name, d.timezone, d.last_seen_at AS "lastSeenAt", m.role
       FROM devices d JOIN device_members m ON m.device_id=d.id WHERE m.user_id=$1 ORDER BY d.id`, [u.id]);
    const now = clock().getTime();
    res.json(rows.map((d) => ({ ...d, online: !!d.lastSeenAt && now - d.lastSeenAt.getTime() <= OFFLINE_MS })));
  });

  app.post("/api/devices", async (req, res) => {
    const u = await user(req);
    const b = NewDevice.parse(req.body);
    const token = newToken();
    const deviceId = await tx(db, async (c) => {
      const { rows } = await c.query(
        "INSERT INTO devices (name, timezone, token_hash, created_at) VALUES ($1,$2,$3,$4) RETURNING id",
        [b.name, b.timezone, hashToken(token), clock()]);
      await c.query("INSERT INTO device_members VALUES ($1,$2,'doctor')", [rows[0].id, u.id]);
      return rows[0].id;
    });
    res.status(201).json({ id: deviceId, token }); // the only time the token is shown
  });

  app.post("/api/devices/:id/token", async (req, res) => {
    const { deviceId } = await member(req, true);
    const token = newToken();
    await db.query("UPDATE devices SET token_hash=$2 WHERE id=$1", [deviceId, hashToken(token)]);
    res.json({ token });
  });

  app.put("/api/devices/:id/members", async (req, res) => {
    const { deviceId, user: me } = await member(req, true);
    const b = Member.parse(req.body);
    const u = (await db.query("SELECT id FROM users WHERE email=$1", [b.email])).rows[0];
    if (!u) throw new HttpError(404, "no account with that email");
    if (u.id === me.id) throw new HttpError(400, "you can't change your own role");
    await db.query(
      "INSERT INTO device_members VALUES ($1,$2,$3) ON CONFLICT (device_id, user_id) DO UPDATE SET role=excluded.role",
      [deviceId, u.id, b.role]);
    res.status(204).end();
  });

  // ---- schedules ----
  const edit = <T>(deviceId: number, fn: (c: Tx, now: Date) => Promise<T>) =>
    tx(db, async (c) => { await lockDevice(c, deviceId); return fn(c, clock()); });

  app.get("/api/devices/:id/schedules", async (req, res) => {
    const { deviceId } = await member(req);
    const { rows } = await db.query("SELECT * FROM schedules WHERE device_id=$1 AND active ORDER BY minute_of_day, id", [deviceId]);
    res.json(rows.map((s) => ({ id: s.id, time: hhmm(s.minute_of_day), pills: s.pills })));
  });

  app.post("/api/devices/:id/schedules", async (req, res) => {
    const { deviceId } = await member(req, true);
    const b = Schedule.parse(req.body);
    const row = await edit(deviceId, async (c, now) => {
      const n = (await c.query("SELECT count(*)::int AS n FROM schedules WHERE device_id=$1 AND active", [deviceId])).rows[0].n;
      if (n >= MAX_SCHEDULES) throw new HttpError(409, `a device can have at most ${MAX_SCHEDULES} schedules`);
      const { rows } = await c.query(
        "INSERT INTO schedules (device_id, minute_of_day, pills, created_at) VALUES ($1,$2,$3,$4) RETURNING id",
        [deviceId, minutes(b.time), b.pills, now]);
      await materialize(c, deviceId, now);
      return rows[0];
    });
    res.status(201).json({ id: row.id, ...b });
  });

  app.put("/api/devices/:id/schedules/:sid", async (req, res) => {
    const { deviceId } = await member(req, true);
    const sid = id.parse(req.params.sid);
    const b = Schedule.parse(req.body);
    await edit(deviceId, async (c, now) => {
      await materialize(c, deviceId, now); // today's row must exist at the OLD time before it moves
      const { rowCount } = await c.query(
        "UPDATE schedules SET minute_of_day=$3, pills=$4 WHERE id=$1 AND device_id=$2 AND active", [sid, deviceId, minutes(b.time), b.pills]);
      if (!rowCount) throw new HttpError(404, "no such schedule");
      await rescheduleFuture(c, sid, now);
    });
    res.json({ id: sid, ...b });
  });

  app.delete("/api/devices/:id/schedules/:sid", async (req, res) => {
    const { deviceId } = await member(req, true);
    const sid = id.parse(req.params.sid);
    await edit(deviceId, async (c) => {
      const { rowCount } = await c.query("UPDATE schedules SET active=false WHERE id=$1 AND device_id=$2 AND active", [sid, deviceId]);
      if (!rowCount) throw new HttpError(404, "no such schedule");
      await c.query("UPDATE doses SET status='cancelled' WHERE schedule_id=$1 AND status='pending'", [sid]);
    });
    res.status(204).end();
  });

  // ---- dose history ----
  async function history(deviceId: number, days: number) {
    const now = clock();
    return (await db.query(
      `SELECT d.id, d.local_date::text AS date, to_char(d.due_at AT TIME ZONE v.timezone, 'HH24:MI') AS time,
         d.due_at AS "dueAt", d.pills, d.actual_pills AS "actualPills", d.status, d.finished_at AS "finishedAt"
       FROM doses d JOIN devices v ON v.id=d.device_id
       WHERE d.device_id=$1 AND d.status<>'cancelled' AND d.due_at BETWEEN $2 AND $3 ORDER BY d.due_at DESC, d.id`,
      [deviceId, new Date(now.getTime() - days * 86_400_000), new Date(now.getTime() + 86_400_000)])).rows;
  }
  const days = z.coerce.number().int().min(1).max(366).default(30);

  app.get("/api/devices/:id/doses", async (req, res) => {
    const { deviceId } = await member(req);
    res.json(await history(deviceId, days.parse(req.query.days)));
  });

  app.get("/api/devices/:id/doses.csv", async (req, res) => {
    const { deviceId } = await member(req);
    const rows = await history(deviceId, days.parse(req.query.days));
    res.type("text/csv").attachment("pillpoint-history.csv").send(
      ["date,time,status,slot1,slot2,slot3,slot4", ...rows.map((r) => [r.date, r.time, r.status, ...r.pills].join(","))].join("\n") + "\n");
  });

  // ---- alerts ----
  app.get("/api/alerts", async (req, res) => {
    const u = await user(req);
    const { rows } = await db.query(
      `SELECT a.id, a.device_id AS "deviceId", a.dose_id AS "doseId", a.kind, a.message, a.created_at AS "createdAt",
         a.resolved_at AS "resolvedAt", a.acked_at AS "ackedAt"
       FROM alerts a JOIN device_members m ON m.device_id=a.device_id AND m.user_id=$1
       WHERE $2 OR (a.resolved_at IS NULL AND a.acked_at IS NULL) ORDER BY a.created_at DESC, a.id DESC LIMIT 200`,
      [u.id, req.query.all === "1"]);
    res.json(rows);
  });

  app.post("/api/alerts/:id/ack", async (req, res) => {
    const u = await user(req);
    const { rowCount } = await db.query(
      `UPDATE alerts a SET acked_at=coalesce(a.acked_at,$3), acked_by=coalesce(a.acked_by,$2)
       FROM device_members m WHERE a.id=$1 AND m.device_id=a.device_id AND m.user_id=$2`,
      [id.parse(req.params.id), u.id, clock()]);
    if (!rowCount) throw new HttpError(404, "no such alert");
    res.status(204).end();
  });

  // ---- device ----
  app.post("/device/v1/sync", async (req, res) => {
    const token = bearer(req);
    const dev = token && (await db.query("SELECT id FROM devices WHERE token_hash=$1", [hashToken(token)])).rows[0];
    if (!dev) throw new HttpError(401, "bad device token");
    const body = Sync.parse(req.body);
    res.json(await tx(db, (c) => sync(c, dev.id, body, clock())));
  });

  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));
  app.use((_req, _res, next) => next(new HttpError(404, "not found")));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      const i = err.issues[0]!;
      return void res.status(400).json({ error: `${i.path.join(".") || "body"}: ${i.message}` });
    }
    const status = (err as { status?: number }).status;
    if (status && status < 500) return void res.status(status).json({ error: (err as Error).message });
    console.error(err);
    res.status(500).json({ error: "something went wrong" });
  });
  return app;
}
