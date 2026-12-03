import { randomBytes, timingSafeEqual } from 'crypto';
import { getKVStrict, setKV } from '@/src/lib/chatStore';

// The factory's page has no dashboard login (the factory is outside the
// company and may not be able to use Google sign-in). It is reached by a
// private link containing this unguessable token instead; anyone holding the
// link can see approved orders and update their status, nothing else.
// Resetting the token cuts off the old link.
// FACTORY_LINK_TOKEN (env) pins the token instead of storing a generated one.
const KEY = 'factory_link_token';
const ENV_TOKEN = (process.env.FACTORY_LINK_TOKEN || '').trim();

export async function getFactoryToken(createIfMissing: boolean): Promise<string | null> {
  if (ENV_TOKEN) return ENV_TOKEN;
  const existing = await getKVStrict(KEY);
  if (existing || !createIfMissing) return existing;
  return resetFactoryToken();
}

export async function resetFactoryToken(): Promise<string> {
  const token = randomBytes(18).toString('base64url');
  await setKV(KEY, token);
  return token;
}

export async function isFactoryToken(candidate: string): Promise<boolean> {
  if (!candidate || candidate.length < 16) return false;
  const real = await getFactoryToken(false).catch(() => null);
  if (!real) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(real);
  return a.length === b.length && timingSafeEqual(a, b);
}
