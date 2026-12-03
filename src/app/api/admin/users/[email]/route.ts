import { normalizeRole } from '@/src/lib/access';
import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { listUsers, upsertUser, removeUser, roleFor } from '@/src/lib/users';
import { setPassword, clearPassword, createSetupToken } from '@/src/lib/passwordLogin';

export const dynamic = 'force-dynamic';

async function requireAdmin() {
  if (!authConfigured()) return true;
  const session = await getServerSession(authOptions);
  return session?.user?.role === 'admin';
}

export async function PATCH(req: NextRequest, { params }: { params: { email: string } }) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  try {
    const { role, password, setupLink } = await req.json() as { role?: string; password?: string; setupLink?: boolean };
    const email = decodeURIComponent(params.email).toLowerCase().trim();
    // A one-time link the person opens to choose their own password.
    if (setupLink) {
      if ((await roleFor(email)) !== 'factory') return NextResponse.json({ error: 'A password can only be set for a Factory user' }, { status: 400 });
      const token = await createSetupToken(email);
      return NextResponse.json({ users: await listUsers(), setupPath: `/login/set-password?email=${encodeURIComponent(email)}&token=${token}` });
    }
    // A password sign-in exists only for the factory role (no Google in China).
    if (typeof password === 'string') {
      if ((await roleFor(email)) !== 'factory') return NextResponse.json({ error: 'A password can only be set for a Factory user' }, { status: 400 });
      if (password) await setPassword(email, password); else await clearPassword(email);
      return NextResponse.json({ users: await listUsers() });
    }
    await upsertUser(email, normalizeRole(role));
    if (normalizeRole(role) !== 'factory') await clearPassword(email).catch(() => {});
    return NextResponse.json({ users: await listUsers() });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 400 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: { email: string } }) {
  if (!(await requireAdmin())) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  try {
    await removeUser(decodeURIComponent(params.email));
    await clearPassword(decodeURIComponent(params.email)).catch(() => {});
    return NextResponse.json({ users: await listUsers() });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 400 });
  }
}
