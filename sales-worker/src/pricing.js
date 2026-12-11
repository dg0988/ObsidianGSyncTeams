/**
 * GSync Teams pricing: one-time, per business, by number of users.
 * 3 users = $87 ($29 per user) and 30 users = $750 ($25 per user); the per-user price falls evenly in between.
 * Each user may use GSync Teams on DEVICES_PER_USER devices.
 */
export const MIN_USERS = 3;
export const MAX_USERS = 30;
export const DEVICES_PER_USER = 2;
/** Length of the free trial, per Google account and device. */
export const TRIAL_DAYS = 14;

const PER_USER_AT_MIN = 29; // 3 users: $87
const PER_USER_AT_MAX = 25; // 30 users: $750

/** Whole-dollar price for `users` users, or null if out of range. */
export function priceFor(users) {
	const n = Number(users);
	if (!Number.isInteger(n) || n < MIN_USERS || n > MAX_USERS) return null;
	const perUser = PER_USER_AT_MIN - ((n - MIN_USERS) * (PER_USER_AT_MIN - PER_USER_AT_MAX)) / (MAX_USERS - MIN_USERS);
	return Math.floor(n * perUser + 1e-9);
}
