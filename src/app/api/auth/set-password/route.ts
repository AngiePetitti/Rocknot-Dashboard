import { NextRequest, NextResponse } from 'next/server';
import { roleFor } from '@/src/lib/users';
import { usePasswordSetup, MIN_PASSWORD } from '@/src/lib/passwordLogin';

export const dynamic = 'force-dynamic';

// A factory user chooses their own password from the one-time link an admin
// sent them. No sign-in is needed: the link's secret is the proof.
export async function POST(req: NextRequest) {
  let body: { email?: string; token?: string; password?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400 }); }
  const email = (body.email || '').toLowerCase().trim();
  const password = body.password || '';
  if (password.length < MIN_PASSWORD || password.length > 200) return NextResponse.json({ error: 'short' }, { status: 400 });
  try {
    if ((await roleFor(email)) !== 'factory' || !(await usePasswordSetup(email, body.token || '', password))) {
      return NextResponse.json({ error: 'link' }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'server' }, { status: 500 });
  }
}
