import { NextRequest, NextResponse } from 'next/server';
import { getClient } from '@/src/lib/client';
import { getReorders, updateReorders, shipReorders, ReorderPatch } from '@/src/lib/chatStore';
import { loadDoc } from '@/src/lib/docStore';
import { isFactoryToken } from '@/src/lib/factoryLink';
import { fetchProductImages, imageForName } from '@/src/lib/productImages';
import { shopifyConfigured } from '@/src/lib/shopifyAuth';

export const dynamic = 'force-dynamic';

// The factory's view of the Production Board, reached by private link (no
// dashboard login). It exposes ONLY approved orders — product, photo, the
// factory's own name for it, quantities and dates — and lets the factory
// move them Ready → In production → Shipped. No sales, stock or pricing.

const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

async function allowed(token: string): Promise<boolean> {
  return Boolean(getClient().inventory.productionBoard) && await isFactoryToken(token);
}

export async function GET(_req: NextRequest, { params }: { params: { token: string } }) {
  if (!(await allowed(params.token))) return NextResponse.json({ error: 'This link is not valid.' }, { status: 404 });
  try {
    const [reorders, images, metaRaw] = await Promise.all([
      getReorders(),
      shopifyConfigured() ? fetchProductImages() : Promise.resolve(new Map<string, string>()),
      loadDoc('production_board').catch(() => null),
    ]);
    let factoryNames: Record<string, string> = {};
    let attachments: Record<string, { url: string; name: string; type: string }[]> = {};
    let queueOrder: string[] = [];
    try { const m = metaRaw ? JSON.parse(metaRaw) : {}; factoryNames = m.factoryNames || {}; attachments = m.attachments && typeof m.attachments === 'object' ? m.attachments : {}; queueOrder = Array.isArray(m.queueOrder) ? m.queueOrder : []; } catch { /* none saved */ }
    const lines = reorders
      .filter(r => r.status === 'open' && r.stage !== 'pending')
      .map(r => ({
        id: r.id, product: r.product, variant: r.variant, qty: r.qty, stage: r.stage, po: r.po,
        orderedDate: r.orderedDate, eta: r.eta, estCompletion: r.estCompletion, shipping: r.shipping, shipMethod: r.shipMethod, shipCost: r.shipCost, origQty: r.origQty, stageDate: r.stageDate,
        status: r.status,
      }));
    const imagesOut: Record<string, string> = {};
    const names: Record<string, string> = {};
    const files: Record<string, { url: string; name: string; type: string }[]> = {};
    for (const l of lines) {
      const k = clean(l.product);
      if (!(k in imagesOut)) imagesOut[k] = imageForName(l.product, images);
      if (factoryNames[k]) names[k] = factoryNames[k];
      if (Array.isArray(attachments[k])) files[k] = attachments[k];
    }
    return NextResponse.json({ brand: getClient().name, lines, images: imagesOut, factoryNames: names, attachments: files, queueOrder });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: { token: string } }) {
  if (!(await allowed(params.token))) return NextResponse.json({ error: 'This link is not valid.' }, { status: 404 });
  let body: { ids?: string[]; stage?: string; estCompletion?: string; shipping?: string; shipMethod?: string; shipCost?: string | number; eta?: string; qtys?: Record<string, number>; doneIds?: string[]; shipQtys?: Record<string, number> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const ids = (Array.isArray(body.ids) ? body.ids : []).filter(i => typeof i === 'string' && i);
  if (ids.length === 0) return NextResponse.json({ error: 'ids required' }, { status: 400 });
  const isDate = (v: unknown): v is string => typeof v === 'string' && (v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v));
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  const patch: ReorderPatch = {};
  // The factory may move an order between its own three stages only — it
  // cannot approve, receive, delete or change what was ordered. It can ship
  // part of an order; the rest stays in production.
  if (body.stage !== undefined) {
    if (body.stage !== 'ordered' && body.stage !== 'production' && body.stage !== 'shipped') {
      return NextResponse.json({ error: 'Unknown stage' }, { status: 400 });
    }
    patch.stage = body.stage; patch.stageDate = today;
  }
  if (body.estCompletion !== undefined) { if (!isDate(body.estCompletion)) return NextResponse.json({ error: 'Date must be YYYY-MM-DD' }, { status: 400 }); patch.estCompletion = body.estCompletion; }
  if (body.eta !== undefined) { if (!isDate(body.eta)) return NextResponse.json({ error: 'Date must be YYYY-MM-DD' }, { status: 400 }); patch.eta = body.eta; }
  if (typeof body.shipping === 'string') patch.shipping = body.shipping.trim().slice(0, 300);
  if (typeof body.shipMethod === 'string') patch.shipMethod = ['fast_air', 'slow_air', 'boat'].includes(body.shipMethod) ? body.shipMethod : '';
  if (typeof body.shipCost === 'string' || typeof body.shipCost === 'number') { const c = Number(String(body.shipCost).replace(/[^0-9.]/g, '')); patch.shipCost = c > 0 ? String(Math.round(c * 100) / 100) : ''; }
  // The factory may correct quantities (e.g. to full boxes); what was first ordered is kept beside it.
  if (body.qtys && typeof body.qtys === 'object') patch.qtys = Object.fromEntries(Object.entries(body.qtys).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 1e6).map(([k, v]) => [k, Math.round(Number(v))]));
  const doneIds = (Array.isArray(body.doneIds) ? body.doneIds : []).filter(i => typeof i === 'string' && ids.includes(i));
  if (Object.keys(patch).length === 0 && doneIds.length === 0) return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });

  try {
    // Only lines the factory can see (approved and still open) may be touched.
    const visible = new Set((await getReorders()).filter(r => r.status === 'open' && r.stage !== 'pending').map(r => r.id));
    let okIds = ids.filter(i => visible.has(i));
    if (okIds.length === 0) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    // Sizes already made on another order: closed here so nothing is made twice.
    const done = doneIds.filter(i => visible.has(i));
    if (done.length > 0) {
      await updateReorders(done, { status: 'received', receivedDate: today, shipping: 'Already made on another order' });
      okIds = okIds.filter(i => !done.includes(i));
      if (okIds.length === 0 || Object.keys(patch).length === 0) return NextResponse.json({ ok: true });
    }
    if (patch.stage === 'shipped' && body.shipQtys && typeof body.shipQtys === 'object') await shipReorders(okIds, body.shipQtys, patch);
    else await updateReorders(okIds, patch);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
