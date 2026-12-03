import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { getKV, getKVStrict, setKV } from '@/src/lib/chatStore';

// Email + password sign-in for people who cannot use Google (the factory in
// China, where Google is blocked). An admin sets the password in Team &
// Access; only a salted scrypt hash is stored, never the password itself.

const key = (email: string) => `login_pw_${email.toLowerCase().trim()}`;
const failKey = (email: string) => `login_fail_${email.toLowerCase().trim()}`;
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;

export const MIN_PASSWORD = 8;

export async function setPassword(email: string, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
  if (password.length > 200) throw new Error('Password is too long');
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 32).toString('hex');
  await setKV(key(email), ['scrypt', salt, hash].join(':'));
  await setKV(failKey(email), '');
}

export async function clearPassword(email: string): Promise<void> {
  if (await getKV(key(email))) await setKV(key(email), '');
}

export async function hasPassword(email: string): Promise<boolean> {
  return Boolean(((await getKV(key(email))) || '').startsWith('scrypt:'));
}

/** True only for the right password. Locks for 15 minutes after 8 wrong tries. */
export async function verifyPassword(email: string, password: string): Promise<boolean> {
  const stored = (await getKVStrict(key(email))) || '';
  const [kind, salt, hash] = stored.split(':');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const [n, at] = ((await getKV(failKey(email))) || '').split('|').map(Number);
  const locked = n >= MAX_FAILS && Date.now() - (at || 0) < LOCK_MS;
  if (locked) return false;
  const given = scryptSync(password.slice(0, 200), salt, 32);
  const want = Buffer.from(hash, 'hex');
  const ok = given.length === want.length && timingSafeEqual(given, want);
  try {
    if (!ok) await setKV(failKey(email), `${(n >= MAX_FAILS ? 0 : n || 0) + 1}|${Date.now()}`);
    else if (n) await setKV(failKey(email), '');
  } catch { /* counting is best-effort */ }
  return ok;
}

// ── Let someone choose their own password ──
// An admin creates a one-time link (valid 7 days) and sends it to the person.
// Only a hash of the link's secret is stored, and it stops working once used.
const setupKey = (email: string) => `login_setup_${email.toLowerCase().trim()}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SETUP_MS = 7 * 24 * 60 * 60 * 1000;

export async function createSetupToken(email: string): Promise<string> {
  const token = randomBytes(24).toString('hex');
  await setKV(setupKey(email), `${sha(token)}|${Date.now() + SETUP_MS}`);
  return token;
}

/** Sets the password if the link's secret is right and not expired, then retires the link. */
export async function usePasswordSetup(email: string, token: string, password: string): Promise<boolean> {
  const [hash, until] = ((await getKVStrict(setupKey(email))) || '').split('|');
  if (!hash || !token || Date.now() > Number(until)) return false;
  const a = Buffer.from(hash, 'hex'); const b = Buffer.from(sha(token), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  await setPassword(email, password);
  await setKV(setupKey(email), '');
  return true;
}
