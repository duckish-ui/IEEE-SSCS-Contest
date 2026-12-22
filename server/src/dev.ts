// Local demo: throwaway database, gone when you press Ctrl+C.
import { tempPostgres } from "./devdb.ts";
import { serve } from "./server.ts";

const pg = await tempPostgres();
const stop = await serve(pg.url);
process.once("SIGINT", () => void stop().then(pg.stop).then(() => process.exit(0)));
