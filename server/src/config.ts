const MIN = 60_000;

/** How late a dose may still be dispensed. After this it is skipped, never made up. */
export const GRACE_MS = 30 * MIN;
/** Allowance for clock skew between device and server. */
export const SKEW_MS = 1 * MIN;
/** Extra wait after the grace window before calling a silent dose "unconfirmed". */
export const CONFIRM_MS = 10 * MIN;
/** A dose that started but never reported an end within this is "unconfirmed". */
export const DISPENSE_TIMEOUT_MS = 15 * MIN;
export const OFFLINE_MS = 15 * MIN;
/** Days of doses sent ahead, so the device keeps working without internet. */
export const PLAN_DAYS = 14;
export const MAX_SCHEDULES = 8;
export const SESSION_MS = 7 * 24 * 60 * MIN;
export const MAX_NOTIFY_ATTEMPTS = 8;
