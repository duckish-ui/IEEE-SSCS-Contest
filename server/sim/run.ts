/**
 * Fault-injection simulator. Runs many dispensers against the real API and a real Postgres in
 * virtual time, while cutting power, dropping networks, losing replies and editing schedules.
 * A separate record of every motor run is then compared with what the server believes.
 *
 *   npm run sim -- --devices 100 --days 3 --seed 1
 *   npm run sim -- --naive      control: dispensed doses tracked only in RAM
 */
import { parseArgs } from "node:util";
import { start } from "../test/harness.ts";
import { SimDevice, type SyncFn } from "./device.ts";

const { values } = parseArgs({ options: {
  devices: { type: "string", default: "100" }, days: { type: "string", default: "3" },
  seed: { type: "string", default: "1" }, naive: { type: "boolean", default: false },
} });
const DEVICES = Number(values.devices), DAYS = Number(values.days);
const TICK = 5 * 60_000;
const T0 = Date.parse("2026-03-02T00:00:00Z");

// Chances per device per 5-minute tick, far worse than real life on purpose.
const P = { netDrop: 0.01, netBack: 0.05, powerCut: 0.004, powerBack: 0.3, replyLost: 0.1, cutMidDose: 0.05, jam: 0.02, edit: 0.002 };

let state = Number(values.seed) >>> 0;
const rand = () => { // mulberry32: same seed, same faults
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const chance = (p: number) => rand() < p;
const time = () => `${String(Math.floor(rand() * 24)).padStart(2, "0")}:${String(Math.floor(rand() * 12) * 5).padStart(2, "0")}`;

const wall = performance.now();
const h = await start(new Date(T0).toISOString());
const count = { powerCuts: 0, midDose: 0, outages: 0, lostReplies: 0, edits: 0, syncs: 0 };
/** Ground truth, kept outside the device and server: motor runs and full deliveries per dose. */
const motorRuns = new Map<string, number>();
const delivered = new Set<string>();

const doctor = await h.user();
const fleet = [];
for (let i = 0; i < DEVICES; i++) {
  const { body } = await doctor.call("POST", "/api/devices", { name: `Sim ${i}`, timezone: "UTC" });
  const schedules: number[] = [];
  for (const t of ["08:00", "12:00", "16:00", "21:00"]) {
    schedules.push((await doctor.call("POST", `/api/devices/${body.id}/schedules`, { time: t, pills: [1, 1, 0, 0] })).body.id);
  }
  fleet.push({ id: body.id as number, token: body.token as string, schedules, dev: new SimDevice(`install-${i}`, values.naive), net: true, power: true });
}

type Unit = (typeof fleet)[number];
const sender = (u: Unit, loseReply: boolean): SyncFn => async (body) => {
  count.syncs++;
  const r = await h.call("POST", "/device/v1/sync", body, { authorization: `Bearer ${u.token}` });
  if (r.status !== 200) throw new Error(`sync failed: ${r.status} ${JSON.stringify(r.body)}`);
  return loseReply ? null : r.body;
};

// All dice are rolled before any network call, so the outcome depends only on the seed.
async function step(u: Unit, tick: number, now: number) {
  if (!u.power) {
    if (!chance(P.powerBack)) return;
    u.power = true;
    u.dev.reboot();
  } else if (chance(P.powerCut)) {
    u.power = false; count.powerCuts++;
    return;
  }
  if (u.net ? chance(P.netDrop) : chance(P.netBack)) { u.net = !u.net; if (!u.net) count.outages++; }
  if (u.net) u.dev.setClock(now);

  const lose = chance(P.replyLost), cut = chance(P.cutMidDose), jam = chance(P.jam);
  const move = chance(P.edit) ? { sid: u.schedules[Math.floor(rand() * 4)]!, time: time() } : undefined;

  const d = u.dev.next(now);
  if (d) {
    u.dev.begin(d, now);
    motorRuns.set(d.id, (motorRuns.get(d.id) ?? 0) + 1);
    if (cut) { u.power = false; count.powerCuts++; count.midDose++; }
    else { u.dev.finish(d, now, jam ? [1, 0, 0, 0] : d.pills, jam); if (!jam) delivered.add(d.id); }
  }
  if (move) {
    count.edits++;
    const r = await doctor.call("PUT", `/api/devices/${u.id}/schedules/${move.sid}`, { time: move.time, pills: [1, 1, 0, 0] });
    if (r.status !== 200) throw new Error(`edit failed: ${r.status}`);
  }
  if (u.power && u.net && (tick + u.id) % 3 === 0) {
    if (lose) count.lostReplies++;
    await u.dev.sync(sender(u, lose));
  }
}

const ticks = (DAYS * 86_400_000) / TICK;
for (let i = 0; i < ticks; i++) {
  h.set(new Date(T0 + i * TICK));
  await Promise.all(fleet.map((u) => step(u, i, Math.floor(h.now().getTime() / 1000))));
  if (i % 6 === 0) await h.monitor();
}

// Let every device reconnect and upload what it has, then judge everything that came due.
const end = new Date(T0 + ticks * TICK);
for (let i = 1; i <= 12; i++) {
  h.set(new Date(end.getTime() + i * TICK));
  const now = Math.floor(h.now().getTime() / 1000);
  await Promise.all(fleet.map(async (u) => {
    if (!u.power) { u.dev.reboot(); u.power = true; }
    u.dev.setClock(now);
    u.dev.next(now); // reports skipped doses; new ones are left alone so the books can close
    await u.dev.sync(sender(u, false));
  }));
  await h.monitor();
}

const doses = (await h.db.query("SELECT id, status FROM doses WHERE due_at < $1 AND status <> 'cancelled'", [end])).rows;
const kinds = new Map<string, string[]>();
for (const a of (await h.db.query("SELECT dose_id, kind FROM alerts WHERE dose_id IS NOT NULL AND resolved_at IS NULL")).rows) {
  kinds.set(a.dose_id, [...(kinds.get(a.dose_id) ?? []), a.kind]);
}
const stored = (await h.db.query("SELECT count(*)::int AS n FROM device_events")).rows[0].n as number;
const produced = fleet.reduce((n, u) => n + u.dev.flash.seq, 0);
const by = (s: string) => doses.filter((d) => d.status === s).length;
const FAULT = ["dose_missed", "dose_unconfirmed", "dose_jammed", "dose_interrupted"];

const checks = {
  "doses dispensed twice": [...motorRuns.values()].filter((n) => n > 1).length,
  "device events lost": produced - stored,
  "delivered doses not recorded as dispensed": doses.filter((d) => delivered.has(d.id) && d.status !== "dispensed").length,
  "doses recorded as dispensed but not delivered": doses.filter((d) => d.status === "dispensed" && !delivered.has(d.id)).length,
  "failed or missed doses without an alert": doses.filter((d) => d.status !== "dispensed" && !kinds.get(d.id)?.some((k) => FAULT.includes(k))).length,
  "dispensed doses with an open false alarm": doses.filter((d) => d.status === "dispensed" && kinds.get(d.id)?.some((k) => FAULT.includes(k))).length,
  "doses left unresolved": by("pending") + by("dispensing"),
};

console.log(`${values.naive ? "NAIVE CONTROL: " : ""}${DEVICES} devices, ${DAYS} days, seed ${values.seed}, ${((performance.now() - wall) / 1000).toFixed(0)}s`);
console.log("faults:", count);
console.log("doses due:", doses.length, Object.fromEntries(["dispensed", "missed", "jammed", "interrupted", "unconfirmed"].map((s) => [s, by(s)])));
for (const [name, n] of Object.entries(checks)) console.log(`${n === 0 ? "ok  " : "FAIL"} ${name}: ${n}`);
await h.stop();
process.exitCode = Object.values(checks).some((n) => n !== 0) ? 1 : 0;
