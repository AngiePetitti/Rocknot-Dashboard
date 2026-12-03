import { NextRequest, NextResponse } from 'next/server';
import { isChatStoreConfigured } from '@/src/lib/chatStore';
import { loadDoc, saveDoc } from '@/src/lib/docStore';
import { getFactoryToken, resetFactoryToken } from '@/src/lib/factoryLink';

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
const DOC = 'production_board';

interface Season { until: string; note: string }
interface BoardMeta { factoryNames: Record<string, string>; pinned: string[]; seasonal: Record<string, Season> }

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
  if (!raw) return { factoryNames: {}, pinned: [], seasonal: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<BoardMeta>;
    return {
      factoryNames: parsed.factoryNames && typeof parsed.factoryNames === 'object' ? parsed.factoryNames : {},
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter(p => typeof p === 'string') : [],
      seasonal: readSeasonal(parsed.seasonal),
    };
  } catch {
    return { factoryNames: {}, pinned: [], seasonal: {} };
  }
}

export async function GET() {
  if (!isChatStoreConfigured()) return NextResponse.json({ configured: false, factoryNames: {}, pinned: [], seasonal: {} });
  try {
    // The factory's private link (created the first time the board loads).
    const factoryToken = await getFactoryToken(true).catch(() => null);
    return NextResponse.json({ configured: true, ...(await load()), factoryPath: factoryToken ? `/factory/${factoryToken}` : null });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Storage not configured' }, { status: 500 });
  let body: { productKey?: string; factoryName?: string; pinKey?: string; pinned?: boolean; resetFactoryLink?: boolean; seasonKey?: string; until?: string; note?: string };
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
    if (typeof body.productKey === 'string' && body.productKey) {
      const name = (body.factoryName || '').trim().slice(0, 120);
      if (name) meta.factoryNames[body.productKey] = name; else delete meta.factoryNames[body.productKey];
    } else if (typeof body.pinKey === 'string' && body.pinKey) {
      const set = new Set(meta.pinned);
      if (body.pinned) set.add(body.pinKey); else set.delete(body.pinKey);
      meta.pinned = Array.from(set);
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
