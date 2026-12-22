import { raise, resolveDose, type AlertKind } from "./alerts.ts";
import { GRACE_MS, PLAN_DAYS } from "./config.ts";
import type { Tx } from "./db.ts";

export type Device = {
  id: number; name: string; timezone: string; install_id: string | null;
  last_seen_at: Date | null; synced_through: Date | null;
};

export type DeviceEvent = {
  seq: number;
  type: "dose_started" | "dose_completed" | "dose_jammed" | "dose_interrupted" | "dose_skipped" | "boot";
  at: number; // unix seconds
  doseId?: string | undefined;
  pills?: number[] | undefined;
};

export type PlanDose = { id: string; due: number; pills: number[] };

/** Every write to a device's doses goes through this lock, so syncs, edits and the monitor cannot interleave. */
export async function lockDevice(c: Tx, id: number): Promise<Device | undefined> {
  return (await c.query("SELECT * FROM devices WHERE id=$1 FOR UPDATE", [id])).rows[0];
}

/** Local wall-clock time to an instant, in Postgres so daylight saving is handled. */
const DUE = "((d.day::date + make_interval(mins => s.minute_of_day)) AT TIME ZONE dev.timezone)";

/** Creates dose rows for the next PLAN_DAYS days. Safe to run any number of times. */
export async function materialize(c: Tx, deviceId: number, now: Date) {
  await c.query(
    `INSERT INTO doses (id, schedule_id, device_id, local_date, due_at, pills)
     SELECT s.id || ':' || to_char(d.day, 'YYYYMMDD'), s.id, dev.id, d.day::date, ${DUE}, s.pills
     FROM devices dev
     JOIN schedules s ON s.device_id = dev.id AND s.active
     CROSS JOIN LATERAL generate_series(
       ($2::timestamptz AT TIME ZONE dev.timezone)::date::timestamp - interval '1 day',
       ($2::timestamptz AT TIME ZONE dev.timezone)::date::timestamp + make_interval(days => $3),
       interval '1 day') AS d(day)
     WHERE dev.id = $1 AND ${DUE} > s.created_at
       -- already filled to the horizon: the common case, on every sync after the day's first
       AND NOT EXISTS (SELECT 1 FROM doses x WHERE x.schedule_id = s.id
         AND x.local_date = ($2::timestamptz AT TIME ZONE dev.timezone)::date + $3::int)
     ON CONFLICT DO NOTHING`,
    [deviceId, now, PLAN_DAYS],
  );
}

/**
 * Applies a schedule edit to doses that have not come due. If the new time has
 * already passed today, today's dose keeps its old time and the change starts tomorrow:
 * the patient still gets exactly one dose today.
 */
export async function rescheduleFuture(c: Tx, scheduleId: number, now: Date) {
  const due = "((doses.local_date + make_interval(mins => s.minute_of_day)) AT TIME ZONE dev.timezone)";
  await c.query(
    `UPDATE doses SET pills = s.pills, due_at = CASE WHEN ${due} > $2 THEN ${due} ELSE doses.due_at END
     FROM schedules s JOIN devices dev ON dev.id = s.device_id
     WHERE s.id = $1 AND doses.schedule_id = s.id AND doses.status = 'pending' AND doses.due_at > $2`,
    [scheduleId, now],
  );
}

/** What the device should do next. Doses already handled are absent, so it cannot repeat them. */
export async function plan(c: Tx, deviceId: number, now: Date): Promise<PlanDose[]> {
  const { rows } = await c.query(
    `SELECT id, extract(epoch FROM due_at)::int AS due, pills FROM doses
     WHERE device_id=$1 AND status='pending' AND due_at > $2 ORDER BY due_at, id`,
    [deviceId, new Date(now.getTime() - GRACE_MS)],
  );
  return rows;
}

const OUTCOME = {
  dose_completed: "dispensed", dose_jammed: "jammed", dose_interrupted: "interrupted", dose_skipped: "missed",
} as const;

export function when(dose: { due_at: Date }, dev: Device) {
  return dose.due_at.toLocaleString("en-US", {
    timeZone: dev.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

/** Stores one event and updates its dose. Returns false when the event was already stored. */
export async function applyEvent(c: Tx, dev: Device, installId: string, e: DeviceEvent, now: Date): Promise<boolean> {
  const at = new Date(e.at * 1000);
  const ins = await c.query(
    `INSERT INTO device_events (device_id, install_id, seq, type, dose_id, pills, occurred_at, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [dev.id, installId, e.seq, e.type, e.doseId ?? null, e.pills ?? null, at, now],
  );
  if (ins.rowCount === 0) return false;
  if (e.type === "boot" || !e.doseId) return true;

  const dose = (await c.query("SELECT * FROM doses WHERE id=$1 AND device_id=$2", [e.doseId, dev.id])).rows[0];
  if (!dose) return true; // kept in the log; nothing to update

  const t = when(dose, dev);
  const alert = (kind: AlertKind, message: string) =>
    raise(c, { deviceId: dev.id, doseId: dose.id, kind, message: `${dev.name}: ${message}`, now });

  if (e.type === "dose_started") {
    if (["dispensing", "dispensed", "jammed", "interrupted"].includes(dose.status)) return true;
    await c.query("UPDATE doses SET status='dispensing', started_at=$2 WHERE id=$1", [dose.id, at]);
    await resolveDose(c, dose.id, ["dose_missed", "dose_unconfirmed"], now);
    // The device was offline during an edit and followed its old copy of the plan.
    if (dose.status === "cancelled" || (e.pills && String(e.pills) !== String(dose.pills))) {
      await alert("dose_stale_plan", `the ${t} dose was dispensed from an outdated schedule`);
    }
    return true;
  }

  // What the device saw overrides what the server inferred, but a real outcome is final.
  if (["dispensed", "jammed", "interrupted"].includes(dose.status)) return true;
  const status = OUTCOME[e.type];
  if (status === "missed" && ["cancelled", "dispensing"].includes(dose.status)) return true;
  await c.query("UPDATE doses SET status=$2, finished_at=$3, actual_pills=$4 WHERE id=$1",
    [dose.id, status, at, e.pills ?? null]);
  await resolveDose(c, dose.id, status === "missed" ? ["dose_unconfirmed"] : ["dose_missed", "dose_unconfirmed"], now);

  if (status === "missed") await alert("dose_missed", `the ${t} dose was missed`);
  if (status === "jammed") await alert("dose_jammed", `the ${t} dose jammed after ${e.pills?.join(", ") ?? "?"} pills (slots 1-4). Check the dispenser`);
  if (status === "interrupted") await alert("dose_interrupted", `lost power during the ${t} dose. Some pills may be out; it will not retry`);
  return true;
}

export async function sync(
  c: Tx, deviceId: number,
  body: { installId: string; firmware?: string | undefined; queued: number; events: DeviceEvent[] },
  now: Date,
) {
  const dev = (await lockDevice(c, deviceId))!;
  let stored = 0;
  for (const e of body.events) if (await applyEvent(c, dev, body.installId, e, now)) stored++;

  // Wiped storage means the device forgot what it dispensed. For doses already
  // due we cannot rule out that they came out, so ask a person instead of dispensing.
  if (dev.install_id && dev.install_id !== body.installId) {
    const { rows } = await c.query(
      "UPDATE doses SET status='unconfirmed', withheld=true WHERE device_id=$1 AND status='pending' AND due_at<=$2 RETURNING *",
      [dev.id, now]);
    for (const d of rows) {
      await raise(c, { deviceId: dev.id, doseId: d.id, kind: "dose_unconfirmed", now,
        message: `${dev.name}: storage was reset, so the ${when(d, dev)} dose was held back. Check whether it was taken` });
    }
  }

  await c.query(
    `UPDATE devices SET install_id=$2, firmware=coalesce($3, firmware), last_seen_at=$4,
       synced_through=CASE WHEN $5 THEN $4 ELSE synced_through END WHERE id=$1`,
    [dev.id, body.installId, body.firmware ?? null, now, body.queued === 0]);
  await c.query(
    "UPDATE alerts SET resolved_at=$2 WHERE device_id=$1 AND kind='device_offline' AND resolved_at IS NULL", [dev.id, now]);

  await materialize(c, dev.id, now);
  return { serverTime: Math.floor(now.getTime() / 1000), graceSeconds: GRACE_MS / 1000, stored, plan: await plan(c, dev.id, now) };
}
