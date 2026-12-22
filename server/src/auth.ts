import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const newToken = () => randomBytes(32).toString("base64url");
/** Tokens are random, so a fast hash is enough to make a leaked database useless for login. */
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scrypt(pw, salt, 32)).toString("hex")}`;
}

const DUMMY = `${"00".repeat(16)}:${"00".repeat(32)}`;

/** Does the same work when the user doesn't exist, so timing doesn't reveal which emails do. */
export async function checkPassword(pw: string, stored: string | undefined) {
  const [salt, hash] = (stored ?? DUMMY).split(":") as [string, string];
  const same = timingSafeEqual(await scrypt(pw, Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
  return same && stored !== undefined;
}

/** Fixed-window limiter. In memory, so it is per server process. */
export function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string, now: number) => {
    if (hits.size > 10_000) for (const [k, h] of hits) if (h.reset <= now) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.reset <= now) return hits.set(key, { n: 1, reset: now + windowMs }), true;
    return ++h.n <= max;
  };
}
