import { serve } from "./server.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("set DATABASE_URL, or use `npm run dev` for a throwaway database");
const stop = await serve(url);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void stop().then(() => process.exit(0)));
