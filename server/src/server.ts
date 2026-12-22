import { createApp } from "./app.ts";
import { connect, migrate } from "./db.ts";
import { deliver, runMonitor, webhook } from "./monitor.ts";

export async function serve(databaseUrl: string) {
  const db = connect(databaseUrl);
  await migrate(db);
  const notify = webhook(process.env.ALERT_WEBHOOK_URL);
  const port = Number(process.env.PORT ?? 3000);
  const server = createApp({ db, secureCookies: process.env.SECURE_COOKIES === "1" })
    .listen(port, () => console.log(`PillPoint on http://localhost:${port}`));

  let stopping = false;
  let timer: NodeJS.Timeout;
  const tick = async () => {
    try {
      await runMonitor(db, new Date());
      await deliver(db, notify, new Date());
    } catch (err) {
      console.error("monitor pass failed:", err);
    }
    if (!stopping) timer = setTimeout(tick, 30_000); // rescheduled after finishing, so passes never pile up
  };
  void tick();

  return async () => {
    stopping = true;
    clearTimeout(timer);
    await new Promise((r) => { server.close(r); server.closeIdleConnections(); });
    await db.end();
  };
}
