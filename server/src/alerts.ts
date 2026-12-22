import type { Tx } from "./db.ts";

export type AlertKind =
  | "dose_missed" | "dose_unconfirmed" | "dose_jammed"
  | "dose_interrupted" | "dose_stale_plan" | "device_offline";

/** Creates an alert and queues its notification. Repeats with the same key do nothing. */
export async function raise(
  c: Tx,
  a: { deviceId: number; doseId?: string; kind: AlertKind; key?: string; message: string; now: Date },
) {
  const { rows } = await c.query(
    `INSERT INTO alerts (device_id, dose_id, kind, dedupe_key, message, created_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [a.deviceId, a.doseId ?? null, a.kind, `${a.kind}:${a.key ?? a.doseId}`, a.message, a.now],
  );
  if (rows[0]) {
    await c.query("INSERT INTO notifications (alert_id, next_attempt_at) VALUES ($1,$2)", [rows[0].id, a.now]);
  }
}

export async function resolveDose(c: Tx, doseId: string, kinds: AlertKind[], now: Date) {
  await c.query(
    "UPDATE alerts SET resolved_at=$3 WHERE dose_id=$1 AND kind=ANY($2) AND resolved_at IS NULL",
    [doseId, kinds, now],
  );
}
