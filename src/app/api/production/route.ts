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
const DOC = 'production_board';

interface BoardMeta { factoryNames: Record<string, string>; pinned: string[] }

async function load(): Promise<BoardMeta> {
  const raw = await loadDoc(DOC);
  if (!raw) return { factoryNames: {}, pinned: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<BoardMeta>;
    return {
      factoryNames: parsed.factoryNames && typeof parsed.factoryNames === 'object' ? parsed.factoryNames : {},
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter(p => typeof p === 'string') : [],
    };
  } catch {
    return { factoryNames: {}, pinned: [] };
  }
}

export async function GET() {
  if (!isChatStoreConfigured()) return NextResponse.json({ configured: false, factoryNames: {}, pinned: [] });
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
  let body: { productKey?: string; factoryName?: string; pinKey?: string; pinned?: boolean; resetFactoryLink?: boolean };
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
    } else {
      return NextResponse.json({ error: 'productKey or pinKey required' }, { status: 400 });
    }
    await saveDoc(DOC, JSON.stringify(meta));
    return NextResponse.json({ ok: true, ...meta });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
