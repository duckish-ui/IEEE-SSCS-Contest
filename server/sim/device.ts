import type { DeviceEvent, PlanDose } from "../src/doses.ts";

/**
 * The firmware's dose logic (firmware/include/dose_engine.h) in TypeScript, so thousands of
 * device-days can run in seconds. Keep the two in step.
 *
 * `flash` survives a power cut. Everything else is RAM and is lost.
 */
type Flash = {
  installId: string; seq: number; plan: PlanDose[]; events: DeviceEvent[];
  handled: string[]; started: string | null; grace: number;
};

export type SyncFn = (body: object) => Promise<{ graceSeconds: number; serverTime: number; plan: PlanDose[] } | null>;

export class SimDevice {
  flash: Flash;
  private clockSet = false;
  /** Naive mode is the control: handled doses live only in RAM, so a reboot forgets them. */
  private ram: string[] = [];

  constructor(installId: string, private readonly naive = false) {
    this.flash = { installId, seq: 0, plan: [], events: [], handled: [], started: null, grace: 1800 };
  }

  private log(type: DeviceEvent["type"], now: number, d?: PlanDose, pills?: number[]) {
    this.flash.events.push({ seq: this.flash.seq++, type, at: now, doseId: d?.id, pills });
  }
  private get handled() { return this.naive ? this.ram : this.flash.handled; }

  /** Power restored. The clock is unknown until the network is back (no battery-backed clock). */
  reboot() { this.clockSet = false; this.ram = []; }

  /** Once the time is known, reports a dose the power cut left half finished. It never restarts it. */
  setClock(now: number) {
    if (this.clockSet) return;
    this.clockSet = true;
    const d = this.flash.plan.find((p) => p.id === this.flash.started);
    if (this.flash.started) this.log("dose_interrupted", now, d ?? { id: this.flash.started, due: 0, pills: [] });
    this.flash.started = null;
  }

  /** The dose to dispense now, if any. Doses past the grace window are skipped and reported. */
  next(now: number): PlanDose | undefined {
    if (!this.clockSet) return;
    for (const d of this.flash.plan) {
      if (d.due > now) break;
      if (this.handled.includes(d.id)) continue;
      if (now < d.due + this.flash.grace) return d;
      this.handled.push(d.id);
      this.log("dose_skipped", now, d);
    }
  }

  /** Saved BEFORE the motor moves: after a crash we may under-dispense, never double-dispense. */
  begin(d: PlanDose, now: number) {
    this.handled.push(d.id);
    if (!this.naive) this.flash.started = d.id;
    this.log("dose_started", now, d, d.pills);
  }
  finish(d: PlanDose, now: number, pills: number[], jammed: boolean) {
    this.flash.started = null;
    this.log(jammed ? "dose_jammed" : "dose_completed", now, d, pills);
  }

  /** Events are deleted only after the server confirms them, so a lost reply means a resend. */
  async sync(send: SyncFn): Promise<boolean> {
    const batch = this.flash.events.slice(0, 20);
    const res = await send({
      installId: this.flash.installId, firmware: "sim", queued: this.flash.events.length - batch.length, events: batch,
    });
    if (!res) return false;
    this.flash.events.splice(0, batch.length);
    this.flash.plan = res.plan;
    this.flash.grace = res.graceSeconds;
    this.flash.handled = this.flash.handled.slice(-200);
    this.setClock(res.serverTime);
    return true;
  }
}
