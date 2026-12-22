import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { deliver } from "../src/monitor.ts";
import { start } from "./harness.ts";

let h: Awaited<ReturnType<typeof start>>;
before(async () => { h = await start("2026-03-02T07:00:00Z"); });
after(() => h.stop());
beforeEach(() => h.at("2026-03-02T07:00:00Z"));

test("a normal dose is planned, dispensed and recorded without alerts", async () => {
  const d = await h.dispenser();
  const s = await d.schedule("08:00", [2, 0, 1, 0]);
  const { plan } = await d.sync();
  assert.equal(plan.length, 15); // today plus 14 days ahead
  assert.deepEqual(plan[0], { id: `${s}:20260302`, due: Date.parse("2026-03-02T08:00:00Z") / 1000, pills: [2, 0, 1, 0] });

  h.at("2026-03-02T08:00:20Z");
  const id = plan[0]!.id;
  const r = await d.sync([d.ev("dose_started", id, [2, 0, 1, 0]), d.ev("dose_completed", id, [2, 0, 1, 0])]);
  assert.ok(!r.plan.some((p) => p.id === id));
  h.at("2026-03-02T09:00:00Z");
  await d.sync();
  await h.monitor();
  assert.equal((await d.dose(id)).status, "dispensed");
  assert.deepEqual(await d.alerts(), []);
});

test("resending a batch after a lost reply changes nothing", async () => {
  const d = await h.dispenser();
  const id = `${await d.schedule("08:00")}:20260302`;
  h.at("2026-03-02T08:01:00Z");
  const batch = [d.ev("dose_started", id, [1, 0, 0, 0]), d.ev("dose_completed", id, [1, 0, 0, 0])];
  assert.equal((await d.sync(batch)).stored, 2);
  assert.equal((await d.sync(batch)).stored, 0);
  const both = await Promise.all([d.sync(batch), d.sync(batch)]);
  assert.deepEqual(both.map((r) => r.stored), [0, 0]);
  assert.equal((await h.db.query("SELECT 1 FROM device_events WHERE device_id=$1", [d.id])).rowCount, 2);
});

test("moving a dose that was already taken does not give a second one today", async () => {
  const d = await h.dispenser();
  const s = await d.schedule("08:00");
  h.at("2026-03-02T08:01:00Z"); // dispensed while offline, so the server hasn't heard yet
  const events = [d.ev("dose_started", `${s}:20260302`, [1, 0, 0, 0]), d.ev("dose_completed", `${s}:20260302`, [1, 0, 0, 0])];
  h.at("2026-03-02T07:50:00Z");
  await d.edit(s, "08:30");
  h.at("2026-03-02T08:10:00Z");
  const { plan } = await d.sync(events);
  assert.equal(plan[0]!.id, `${s}:20260303`);
  assert.equal(plan[0]!.due, Date.parse("2026-03-03T08:30:00Z") / 1000);
});

test("moving a dose to a time that already passed keeps today's dose where it was", async () => {
  const d = await h.dispenser();
  const s = await d.schedule("08:00");
  h.at("2026-03-02T07:30:00Z");
  await d.edit(s, "07:15");
  const { plan } = await d.sync();
  assert.equal(plan[0]!.due, Date.parse("2026-03-02T08:00:00Z") / 1000);
  assert.equal(plan[1]!.due, Date.parse("2026-03-03T07:15:00Z") / 1000);
});

test("a dose the device never dispensed becomes missed, once", async () => {
  const d = await h.dispenser();
  const id = `${await d.schedule("08:00")}:20260302`;
  h.at("2026-03-02T08:29:00Z");
  await d.sync(); await h.monitor();
  assert.equal((await d.dose(id)).status, "pending");
  h.at("2026-03-02T08:32:00Z");
  await d.sync(); await h.monitor(); await h.monitor();
  await d.sync([d.ev("dose_skipped", id)]);
  assert.equal((await d.dose(id)).status, "missed");
  assert.deepEqual(await d.alerts(), ["dose_missed"]);
});

test("an offline device is 'unconfirmed', not 'missed', and its late report clears the alert", async () => {
  const d = await h.dispenser();
  const id = `${await d.schedule("08:00")}:20260302`;
  await d.sync();
  h.at("2026-03-02T08:00:10Z");
  const events = [d.ev("dose_started", id, [1, 0, 0, 0]), d.ev("dose_completed", id, [1, 0, 0, 0])];
  h.at("2026-03-02T08:45:00Z");
  await h.monitor(); await h.monitor();
  assert.deepEqual((await d.alerts()).sort(), ["device_offline", "dose_unconfirmed"]);

  h.at("2026-03-02T11:00:00Z");
  await d.sync(events);
  assert.equal((await d.dose(id)).status, "dispensed");
  assert.deepEqual((await d.alerts()).sort(), ["device_offline (resolved)", "dose_unconfirmed (resolved)"]);
});

test("nothing is called missed while the device still has events queued", async () => {
  const d = await h.dispenser();
  const id = `${await d.schedule("08:00")}:20260302`;
  h.at("2026-03-02T08:35:00Z");
  await d.sync([], { queued: 3 }); await h.monitor();
  assert.equal((await d.dose(id)).status, "pending");
});

test("jams and power cuts alert and are never retried", async () => {
  const d = await h.dispenser();
  const a = `${await d.schedule("08:00")}:20260302`;
  const b = `${await d.schedule("08:05")}:20260302`;
  h.at("2026-03-02T08:06:00Z");
  const { plan } = await d.sync([
    d.ev("dose_started", a, [1, 0, 0, 0]), d.ev("dose_jammed", a, [0, 0, 0, 0]),
    d.ev("dose_started", b, [1, 0, 0, 0]), d.ev("dose_interrupted", b)]);
  assert.ok(!plan.some((p) => p.id === a || p.id === b));
  assert.deepEqual(await d.alerts(), ["dose_jammed", "dose_interrupted"]);
});

test("a cancelled dose dispensed from an old plan raises an alert", async () => {
  const d = await h.dispenser();
  const s = await d.schedule("08:00");
  await d.sync();
  await d.doctor.call("DELETE", `/api/devices/${d.id}/schedules/${s}`);
  h.at("2026-03-02T08:01:00Z");
  const r = await d.sync([d.ev("dose_started", `${s}:20260302`, [1, 0, 0, 0]), d.ev("dose_completed", `${s}:20260302`, [1, 0, 0, 0])]);
  assert.deepEqual(r.plan, []);
  assert.equal((await d.dose(`${s}:20260302`)).status, "dispensed");
  assert.deepEqual(await d.alerts(), ["dose_stale_plan"]);
});

test("a wiped device is not told to dispense a dose it may have given already", async () => {
  const d = await h.dispenser();
  const id = `${await d.schedule("08:00")}:20260302`;
  await d.sync();
  h.at("2026-03-02T08:10:00Z");
  const { plan } = await d.sync([], { installId: "install-2" });
  assert.ok(!plan.some((p) => p.id === id));
  h.at("2026-03-02T09:00:00Z");
  await d.sync([], { installId: "install-2" }); await h.monitor();
  assert.equal((await d.dose(id)).status, "unconfirmed");
  assert.deepEqual(await d.alerts(), ["dose_unconfirmed"]);
});

test("8 AM stays 8 AM local across daylight saving", async () => {
  h.at("2026-03-07T17:00:00Z"); // clocks change in Los Angeles on March 8
  const d = await h.dispenser("America/Los_Angeles");
  await d.schedule("08:00");
  h.at("2026-03-07T15:00:00Z");
  const { plan } = await d.sync();
  const due = (day: string) => plan.find((p) => p.id.endsWith(day))?.due;
  assert.equal(due("20260308"), Date.parse("2026-03-08T15:00:00Z") / 1000);
  assert.equal(due("20260309"), Date.parse("2026-03-09T15:00:00Z") / 1000);
});

test("a failed notification is retried and then sent once", async () => {
  const d = await h.dispenser();
  await d.schedule("08:00");
  h.at("2026-03-02T08:35:00Z");
  await d.sync(); await h.monitor();
  await h.db.query("UPDATE notifications SET sent_at=now() WHERE alert_id NOT IN (SELECT id FROM alerts WHERE device_id=$1)", [d.id]);

  let sent = 0;
  await deliver(h.db, async () => { throw new Error("down"); }, h.now());
  await deliver(h.db, async () => { sent++; }, h.now());
  assert.equal(sent, 0, "waits before retrying");
  h.at("2026-03-02T08:36:00Z");
  await Promise.all([deliver(h.db, async () => { sent++; }, h.now()), deliver(h.db, async () => { sent++; }, h.now())]);
  h.at("2026-03-02T10:00:00Z");
  await deliver(h.db, async () => { sent++; }, h.now());
  assert.equal(sent, 1);
});
