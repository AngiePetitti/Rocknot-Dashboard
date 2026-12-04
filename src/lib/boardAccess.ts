import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { isOwner } from '@/src/lib/users';
import { loadDoc } from '@/src/lib/docStore';

// Who may plan production: use step 1 (send a product for approval) and step 2
// (approve or decline) of the Production Board. The agency owners always can;
// they add anyone else by email from the board itself. Everyone else on the
// team still sees and updates the factory queue, production and shipping.

export const cleanEmails = (v: unknown): string[] =>
  Array.from(new Set((Array.isArray(v) ? v : [])
    .map(e => (typeof e === 'string' ? e : '').toLowerCase().trim())
    .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))).slice(0, 20);

export async function boardPlanners(): Promise<string[]> {
  const raw = await loadDoc('production_board').catch(() => null);
  try { return cleanEmails(raw ? JSON.parse(raw).planners : []); } catch { return []; }
}

export interface BoardAccess { canPlan: boolean; canManage: boolean }

export async function boardAccess(planners?: string[]): Promise<BoardAccess> {
  // Local / preview without sign-in configured: nothing to check against.
  if (!authConfigured()) return { canPlan: true, canManage: true };
  const session = await getServerSession(authOptions);
  const email = (session?.user?.email || '').toLowerCase().trim();
  // A factory login sees the board but never plans or manages it.
  if (!email || session?.user?.role === 'factory') return { canPlan: false, canManage: false };
  if (isOwner(email)) return { canPlan: true, canManage: true };
  return { canPlan: (planners ?? await boardPlanners()).includes(email), canManage: false };
}
