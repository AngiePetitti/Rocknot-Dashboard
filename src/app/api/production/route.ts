import { NextRequest, NextResponse } from 'next/server';
import { isChatStoreConfigured } from '@/src/lib/chatStore';
import { loadDoc, saveDoc } from '@/src/lib/docStore';
import { getFactoryToken, resetFactoryToken } from '@/src/lib/factoryLink';
import { boardAccess, cleanEmails } from '@/src/lib/boardAccess';

export const dynamic = 'force-dynamic';

// Production Board settings shared by the whole team:
//   factoryNames — what the factory calls each product (its own name or code,
//                  e.g. "Golden Shadow" for Champagne Bubbles), keyed by the
//                  product's normalised title.
//   pinned       — product+variant keys someone marked as a priority request,
//                  so they sort first even when the stock numbers alone would
//                  not put them there.
//   seasonal     — products saved for a later season: hidden from the reorder
//                  lists until the date, then brought back as a reminder.
//   planners     — emails (besides the agency owners) allowed to use steps 1
//                  and 2: send for approval, approve, decline.
const DOC = 'production_board';

interface Season { until: string; note: string }
interface BoardMeta { factoryNames: Record<string, string>; pinned: string[]; seasonal: Record<string, Season>; planners: string[] }

function readSeasonal(v: unknown): Record<string, Season> {
  const out: Record<string, Season> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, s] of Object.entries(v as Record<string, Partial<Season>>)) {
    if (s && typeof s.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.until)) out[k] = { until: s.until, note: typeof s.note === 'string' ? s.note : '' };
  }
  return out;
}

async function load(): Promise<BoardMeta> {
  const raw = await loadDoc(DOC);
  if (!raw) return { factoryNames: {}, pinned: [], seasonal: {}, planners: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<BoardMeta>;
    return {
      factoryNames: parsed.factoryNames && typeof parsed.factoryNames === 'object' ? parsed.factoryNames : {},
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter(p => typeof p === 'string') : [],
      seasonal: readSeasonal(parsed.seasonal),
      planners: cleanEmails(parsed.planners),
    };
  } catch {
    return { factoryNames: {}, pinned: [], seasonal: {}, planners: [] };
  }
}

export async function GET() {
  if (!isChatStoreConfigured()) return NextResponse.json({ configured: false, factoryNames: {}, pinned: [], seasonal: {} });
  try {
    // The factory's private link (created the first time the board loads).
    const factoryToken = await getFactoryToken(true).catch(() => null);
    const meta = await load();
    const access = await boardAccess(meta.planners);
    // Only the people who manage the list see who is on it.
    return NextResponse.json({ configured: true, ...meta, planners: access.canManage ? meta.planners : [], ...access, factoryPath: factoryToken ? `/factory/${factoryToken}` : null });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Storage not configured' }, { status: 500 });
  let body: { productKey?: string; factoryName?: string; pinKey?: string; pinned?: boolean; resetFactoryLink?: boolean; seasonKey?: string; until?: string; note?: string; planners?: string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  if (body.resetFactoryLink) {
    try {
      return NextResponse.json({ ok: true, factoryPath: `/factory/${await resetFactoryToken()}` });
    } catch (err) {
      return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
    }
  }
  try {
    // load() throws on a storage failure, so a quota blip can never be saved
    // back as an empty board.
    const meta = await load();
    // Factory names, priority stars and saved-for-later are part of planning.
    if (!Array.isArray(body.planners) && !(await boardAccess(meta.planners)).canPlan) {
      return NextResponse.json({ error: 'Only the people who plan production can change this' }, { status: 403 });
    }
    if (typeof body.productKey === 'string' && body.productKey) {
      const name = (body.factoryName || '').trim().slice(0, 120);
      if (name) meta.factoryNames[body.productKey] = name; else delete meta.factoryNames[body.productKey];
    } else if (typeof body.pinKey === 'string' && body.pinKey) {
      const set = new Set(meta.pinned);
      if (body.pinned) set.add(body.pinKey); else set.delete(body.pinKey);
      meta.pinned = Array.from(set);
    } else if (Array.isArray(body.planners)) {
      if (!(await boardAccess(meta.planners)).canManage) return NextResponse.json({ error: 'Only the owner can change this' }, { status: 403 });
      meta.planners = cleanEmails(body.planners);
    } else if (typeof body.seasonKey === 'string' && body.seasonKey) {
      // A date saves the product for later; no date brings it back.
      const until = typeof body.until === 'string' ? body.until : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(until)) meta.seasonal[body.seasonKey] = { until, note: (body.note || '').trim().slice(0, 120) };
      else delete meta.seasonal[body.seasonKey];
    } else {
      return NextResponse.json({ error: 'productKey, pinKey or seasonKey required' }, { status: 400 });
    }
    await saveDoc(DOC, JSON.stringify(meta));
    return NextResponse.json({ ok: true, ...meta });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
