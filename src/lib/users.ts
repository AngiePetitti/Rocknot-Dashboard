// User/role store for dashboard access. Bootstrap admins come from the
// AUTH_ADMINS env var (permanent — can't be removed via the UI, so you can
// never lock yourself out). Everyone else is managed from the admin UI and
// stored in a "Users" tab of the same Google Sheet the calendar uses.

import { JWT } from 'google-auth-library';
import type { Role } from '@/src/lib/auth';
import { normalizeRole } from '@/src/lib/access';
import { getClient } from '@/src/lib/client';
import { getKVStrict, setKV } from '@/src/lib/chatStore';
import { hasPassword } from '@/src/lib/passwordLogin';

const SHEET_ID = (process.env.CALENDAR_SHEET_ID || '').trim();
const TAB = 'Users';

function envList(name: string): string[] {
  return (process.env[name] || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
}
// Agency owners: always admins on every client dashboard, never removable or
// demotable from the Team & Access tab, whatever AUTH_ADMINS says on a given
// deployment. Other admins can add and remove everyone else.
export const OWNER_EMAILS = ['info@area6marketing.com', 'petittillc@gmail.com'];
export const isOwner = (email: string) => OWNER_EMAILS.includes(email.toLowerCase().trim());
export const envAdmins = () => Array.from(new Set([...OWNER_EMAILS, ...envList('AUTH_ADMINS')]));
export const envMembers = () => envList('AUTH_MEMBERS');

// The client profile's starting admins (owner, operator…): admins until the
// Team & Access store exists, then copied into it once (flag in Settings KV)
// so they can be demoted or removed there like anyone else.
const profileAdmins = () => (getClient().startingAdmins ?? []).map(e => e.toLowerCase().trim()).filter(Boolean);
let profileAdminsSeeded = false;

export interface StoredUser { email: string; role: Role; }
export interface ListedUser { email: string; role: Role; locked: boolean; source: 'owner' | 'env' | 'sheet'; hasPassword?: boolean; }

function storeConfigured(): boolean {
  return Boolean(SHEET_ID && (process.env.GCP_SERVICE_ACCOUNT_KEY || '').trim());
}

let jwt: JWT | null = null;
async function token(): Promise<string> {
  if (!jwt) {
    const creds = JSON.parse((process.env.GCP_SERVICE_ACCOUNT_KEY || '').trim());
    jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  }
  const t = await jwt.getAccessToken();
  if (!t.token) throw new Error('No Google token');
  return t.token;
}
async function api(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
    cache: 'no-store',
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message || `Sheets ${res.status}`);
  return json;
}

async function ensureTab(): Promise<void> {
  const meta = await api('?fields=sheets.properties.title');
  const has = (meta.sheets || []).some((s: { properties?: { title?: string } }) => s.properties?.title === TAB);
  if (!has) {
    await api(':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title: TAB } } }] }) });
    await api(`/values/${TAB}!A1?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['Email', 'Role']] }) });
  }
}

let cache: { at: number; users: StoredUser[] } | null = null;
export async function getStoredUsers(strict = false): Promise<StoredUser[]> {
  if (!storeConfigured()) return [];
  if (cache && Date.now() - cache.at < 10_000) return cache.users;
  try {
    await ensureTab();
    const d = await api(`/values/${TAB}!A2:B`);
    const users: StoredUser[] = (d.values || [])
      .map((r: string[]) => ({ email: (r[0] || '').toLowerCase().trim(), role: normalizeRole(r[1]) }))
      .filter((u: StoredUser) => u.email);
    cache = { at: Date.now(), users };
    return await seedProfileAdmins(users);
  } catch (err) {
    // strict: the caller must not mistake 'the list could not be read' for 'not on the list'.
    if (strict && !cache) throw err;
    return cache?.users ?? [];
  }
}

async function seedProfileAdmins(users: StoredUser[]): Promise<StoredUser[]> {
  if (profileAdminsSeeded) return users;
  const list = profileAdmins();
  if (!list.length) { profileAdminsSeeded = true; return users; }
  try {
    // Remember each email copied, so one added to the profile later is still
    // copied once — and one an admin removed is never re-added.
    const done = new Set((await getKVStrict('profile_admins_seeded') || '').split(',').map(e => e.trim()).filter(e => e.includes('@')));
    const pending = list.filter(e => !done.has(e));
    if (!pending.length) { profileAdminsSeeded = true; return users; }
    const missing = pending.filter(e => !users.some(u => u.email === e) && !isEnvManaged(e));
    const next: StoredUser[] = missing.length ? [...users, ...missing.map(email => ({ email, role: 'admin' as Role }))] : users;
    if (missing.length) await writeStoredUsers(next);
    await setKV('profile_admins_seeded', Array.from(new Set([...Array.from(done), ...pending])).join(','));
    profileAdminsSeeded = true;
    return next;
  } catch {
    return users; // try again on the next read; until then they stay admins via roleFor
  }
}

async function writeStoredUsers(users: StoredUser[]): Promise<void> {
  await ensureTab();
  await api(`/values/${TAB}!A2:B:clear`, { method: 'POST', body: '{}' });
  await api(`/values/${TAB}!A1?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [['Email', 'Role'], ...users.map(u => [u.email, u.role === 'admin' ? 'Admin' : u.role === 'partner' ? 'Partner' : u.role === 'sales' ? 'Sales' : u.role === 'factory' ? 'Factory' : 'Team'])] }),
  });
  cache = { at: Date.now(), users };
}

// Resolve a role at sign-in. Env admins always win; then the sheet; then env
// members. Not found → null (denied). Never throws unless strict, where an unreadable list throws.
export async function roleFor(email?: string | null, strict = false): Promise<Role | null> {
  const e = (email || '').toLowerCase().trim();
  if (!e) return null;
  if (envAdmins().includes(e)) return 'admin';
  const stored = await getStoredUsers(strict);
  const u = stored.find(x => x.email === e);
  if (u) return u.role;
  if (envMembers().includes(e)) return 'team';
  // Not yet copied into the store (or no store yet): profile admins are admins.
  if (!profileAdminsSeeded && profileAdmins().includes(e)) return 'admin';
  return null;
}

// For the admin UI: env admins (locked) + everyone in the sheet.
export async function listUsers(): Promise<ListedUser[]> {
  const stored = await getStoredUsers();
  const seen = new Set<string>();
  const out: ListedUser[] = [];
  for (const e of envAdmins()) { out.push({ email: e, role: 'admin', locked: true, source: isOwner(e) ? 'owner' : 'env' }); seen.add(e); }
  for (const e of envMembers()) if (!seen.has(e) && !stored.some(u => u.email === e)) { out.push({ email: e, role: 'team', locked: true, source: 'env' }); seen.add(e); }
  for (const u of stored) if (!seen.has(u.email)) { out.push({ ...u, locked: false, source: 'sheet' }); seen.add(u.email); }
  // Until they're copied into the store they can't be edited — shown as locked.
  if (!profileAdminsSeeded) for (const e of profileAdmins()) if (!seen.has(e)) { out.push({ email: e, role: 'admin', locked: true, source: 'env' }); seen.add(e); }
  // Factory users may have a password sign-in (set by an admin).
  await Promise.all(out.filter(u => u.role === 'factory').map(async u => { u.hasPassword = await hasPassword(u.email).catch(() => false); }));
  return out.sort((a, b) => (a.role === b.role ? a.email.localeCompare(b.email) : a.role === 'admin' ? -1 : 1));
}

const isEnvManaged = (email: string) => envAdmins().includes(email) || envMembers().includes(email);

export async function upsertUser(email: string, role: Role): Promise<void> {
  const e = email.toLowerCase().trim();
  if (!e || !e.includes('@')) throw new Error('Enter a valid email');
  if (isOwner(e)) throw new Error('This is an agency owner account — it is permanent and cannot be changed.');
  if (isEnvManaged(e)) throw new Error('This user is managed via env vars and can\'t be edited here.');
  const stored = await getStoredUsers();
  const idx = stored.findIndex(u => u.email === e);
  if (idx >= 0) stored[idx].role = role; else stored.push({ email: e, role });
  await writeStoredUsers(stored);
}

export async function removeUser(email: string): Promise<void> {
  const e = email.toLowerCase().trim();
  if (isOwner(e)) throw new Error('This is an agency owner account — it is permanent and cannot be removed.');
  if (isEnvManaged(e)) throw new Error('This user is managed via env vars and can\'t be removed here.');
  const stored = await getStoredUsers();
  await writeStoredUsers(stored.filter(u => u.email !== e));
}
