import { raise, resolveDose } from "./alerts.ts";
import { CONFIRM_MS, DISPENSE_TIMEOUT_MS, GRACE_MS, MAX_NOTIFY_ATTEMPTS, OFFLINE_MS, SKEW_MS } from "./config.ts";
import { tx, type Db, type Tx } from "./db.ts";
import { lockDevice, materialize, when } from "./doses.ts";

async function checkDevice(c: Tx, id: number, now: Date) {
  const dev = await lockDevice(c, id);
  if (!dev) return;
  await materialize(c, id, now);
  const t = now.getTime();

  const { rows } = await c.query(
    `SELECT * FROM doses WHERE device_id=$1 AND status IN ('pending','dispensing','unconfirmed') AND due_at < $2`,
    [id, new Date(t - GRACE_MS)]);

  for (const d of rows) {
    const closed = d.due_at.getTime() + GRACE_MS + SKEW_MS;
    // The device has reported everything it did up to synced_through. If that is past
    // the window and this dose never started, it was missed. Otherwise we don't know.
    const heard = !!dev.synced_through && dev.synced_through.getTime() >= closed;
    const set = (status: string) => c.query("UPDATE doses SET status=$2 WHERE id=$1", [d.id, status]);

    if (!d.started_at && !d.withheld && heard) {
      await set("missed");
      await resolveDose(c, d.id, ["dose_unconfirmed"], now);
      await raise(c, { deviceId: id, doseId: d.id, kind: "dose_missed", now, message: `${dev.name}: the ${when(d, dev)} dose was missed` });
    } else if (
      (d.status === "pending" && t > closed + CONFIRM_MS) ||
      (d.status === "dispensing" && t > d.started_at.getTime() + DISPENSE_TIMEOUT_MS)
    ) {
      await set("unconfirmed");
      await raise(c, { deviceId: id, doseId: d.id, kind: "dose_unconfirmed", now,
        message: `${dev.name}: can't confirm the ${when(d, dev)} dose because the dispenser hasn't reported back` });
    }
  }

  if (dev.last_seen_at && t - dev.last_seen_at.getTime() > OFFLINE_MS) {
    await raise(c, { deviceId: id, kind: "device_offline", key: `${id}:${dev.last_seen_at.getTime()}`, now,
      message: `${dev.name} is offline. It keeps dispensing from its saved schedule` });
  }
}

/** One pass over every device. Runs are safe to repeat or overlap: each device is locked and alerts are deduplicated. */
export async function runMonitor(db: Db, now: Date) {
  const { rows } = await db.query("SELECT id FROM devices ORDER BY id");
  for (const { id } of rows) {
    try {
      await tx(db, (c) => checkDevice(c, id, now));
    } catch (err) {
      console.error(`monitor failed for device ${id}:`, err); // one bad device must not silence the rest
    }
  }
}

export type Notify = (alert: { id: number; kind: string; message: string }) => Promise<void>;

/**
 * Delivers queued notifications. Each row is leased before sending, so two workers don't
 * both send it, and a crash mid-send leads to a retry: a repeated alert beats a lost one.
 */
export async function deliver(db: Db, notify: Notify, now: Date) {
  const { rows } = await db.query(
    `UPDATE notifications n SET attempts = attempts + 1,
       next_attempt_at = $1::timestamptz + make_interval(secs => 30 * power(2, attempts))
     FROM alerts a
     WHERE a.id = n.alert_id AND n.alert_id IN (
       SELECT alert_id FROM notifications WHERE sent_at IS NULL AND next_attempt_at <= $1 AND attempts < $2
       ORDER BY next_attempt_at LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING a.id, a.kind, a.message`,
    [now, MAX_NOTIFY_ATTEMPTS]);
  await Promise.all(rows.map(async (a) => {
    try {
      await notify(a);
      await db.query("UPDATE notifications SET sent_at=$2, last_error=NULL WHERE alert_id=$1", [a.id, now]);
    } catch (err) {
      await db.query("UPDATE notifications SET last_error=$2 WHERE alert_id=$1", [a.id, String(err).slice(0, 300)]);
    }
  }));
}

/** Posts to a Slack- or Discord-style webhook, or logs when no URL is set. */
export function webhook(url: string | undefined): Notify {
  return async (a) => {
    if (!url) return console.log(`[alert] ${a.message}`);
    const res = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: a.message, content: a.message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`webhook returned ${res.status}`);
  };
}
