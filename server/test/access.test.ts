import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { start } from "./harness.ts";

let h: Awaited<ReturnType<typeof start>>;
before(async () => { h = await start("2026-03-02T07:00:00Z"); });
after(() => h.stop());

test("patients can look but not change, strangers see nothing, anonymous gets 401", async () => {
  const d = await h.dispenser();
  const s = await d.schedule("08:00");
  const patient = await h.user();
  const stranger = await h.user();
  await d.doctor.call("PUT", `/api/devices/${d.id}/members`, { email: patient.email, role: "patient" });

  const path = `/api/devices/${d.id}/schedules`;
  const body = { time: "09:00", pills: [9, 9, 9, 9] };
  assert.equal((await patient.call("GET", path)).status, 200);
  assert.equal((await stranger.call("GET", path)).status, 404);
  assert.equal((await h.call("GET", path)).status, 401);
  for (const [who, want] of [[patient, 403], [stranger, 404]] as const) {
    assert.equal((await who.call("POST", path, body)).status, want);
    assert.equal((await who.call("PUT", `${path}/${s}`, body)).status, want);
    assert.equal((await who.call("DELETE", `${path}/${s}`)).status, want);
    assert.equal((await who.call("POST", `/api/devices/${d.id}/token`)).status, want);
    assert.equal((await who.call("PUT", `/api/devices/${d.id}/members`, { email: who.email, role: "doctor" })).status, want);
  }
});

test("a doctor can't edit another device's schedule through their own device", async () => {
  const a = await h.dispenser();
  const b = await h.dispenser();
  const s = await b.schedule("08:00");
  assert.equal((await a.edit(s, "09:00")).status, 404);
  assert.equal((await a.doctor.call("DELETE", `/api/devices/${a.id}/schedules/${s}`)).status, 404);
});

test("one device can't report another device's doses", async () => {
  const a = await h.dispenser();
  const b = await h.dispenser();
  const dose = `${await b.schedule("08:00")}:20260302`;
  await a.sync([a.ev("dose_started", dose), a.ev("dose_completed", dose)]);
  assert.equal((await b.dose(dose)).status, "pending");
});

test("rotating a token locks out the old one", async () => {
  const d = await h.dispenser();
  const { body } = await d.doctor.call("POST", `/api/devices/${d.id}/token`);
  const sync = (t: string) => h.call("POST", "/device/v1/sync", { installId: "install-1", queued: 0, events: [] }, { authorization: `Bearer ${t}` });
  assert.equal((await sync(d.token)).status, 401);
  assert.equal((await sync(body.token)).status, 200);
});

test("logout ends the session, and wrong passwords are limited", async () => {
  const u = await h.user();
  assert.equal((await u.call("GET", "/api/me")).status, 200);
  await u.call("POST", "/api/auth/logout");
  assert.equal((await u.call("GET", "/api/me")).status, 401);
  const codes: number[] = [];
  for (let i = 0; i < 11; i++) codes.push((await h.call("POST", "/api/auth/login", { email: u.email, password: "nope" })).status);
  assert.deepEqual(codes, [...Array(10).fill(401), 429]);
});

test("bad input is a 400 that names the field", async () => {
  const d = await h.dispenser();
  const path = `/api/devices/${d.id}/schedules`;
  for (const b of [{ time: "25:00", pills: [1, 0, 0, 0] }, { time: "08:00", pills: [0, 0, 0, 0] }, { time: "08:00", pills: [11, 0, 0, 0] }, {}]) {
    assert.equal((await d.doctor.call("POST", path, b)).status, 400);
  }
  assert.match((await d.doctor.call("POST", "/api/devices", { name: "x", timezone: "Mars/Base" })).body.error, /timezone/);
  assert.equal((await h.call("POST", "/device/v1/sync", { installId: "install-1" }, { authorization: `Bearer ${d.token}` })).status, 400);
});

test("alerts can be acknowledged only by members, and history exports as CSV", async () => {
  const d = await h.dispenser();
  await d.schedule("08:00", [2, 0, 0, 1]);
  h.at("2026-03-02T08:35:00Z");
  await d.sync(); await h.monitor();
  const [alert] = (await d.doctor.call("GET", "/api/alerts")).body;
  assert.match(alert.message, /Mar 2, 8:00.AM dose was missed/);
  assert.equal((await (await h.user()).call("POST", `/api/alerts/${alert.id}/ack`)).status, 404);
  assert.equal((await d.doctor.call("POST", `/api/alerts/${alert.id}/ack`)).status, 204);
  assert.deepEqual((await d.doctor.call("GET", "/api/alerts")).body, []);
  const csv = await d.doctor.call("GET", `/api/devices/${d.id}/doses.csv?days=1`);
  assert.match(csv.body, /2026-03-02,08:00,missed,2,0,0,1/);
  h.at("2026-03-02T07:00:00Z");
});
