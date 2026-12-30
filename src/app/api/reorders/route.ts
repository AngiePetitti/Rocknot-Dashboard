import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { boardAccess } from '@/src/lib/boardAccess';
import { shipReorders, getReorders, addReorder, addReorders, updateReorder, updateReorders, deleteReorder, deleteReordersByIds, isChatStoreConfigured, getKV, setKV, REORDER_STAGES, ReorderStage, ReorderPatch } from '@/src/lib/chatStore';
import { getClient } from '@/src/lib/client';

export const dynamic = 'force-dynamic';

// One-time cleanup (Dec 15 2026): the Heather Grey hoodie PO was submitted
// twice 40s apart, making two identical shipped runs. The second run's id —
// unique to that double-click — is dropped on sight; once deleted this never
// matches again.
const DUPLICATE_RUN = 'run_mxp3u9au';

export async function GET() {
  if (!isChatStoreConfigured()) return NextResponse.json({ configured: false, reorders: [] });
  try {
    let reorders = await getReorders();
    const dup = reorders.filter(r => r.po === DUPLICATE_RUN).map(r => r.id);
    if (dup.length) {
      await deleteReordersByIds(dup);
      reorders = reorders.filter(r => r.po !== DUPLICATE_RUN);
    }
    // One-time seed (Dec 29 2026, per Angie): the SPIRAL Champagne Bubbles 50"
    // run shipped 40 of the 75 ordered, and the owed 35 were never tracked.
    // Put them back in the factory queue once.
    if (getClient().id === 'rocknot' && !(await getKV('seed_spiral_cb50_short').catch(() => 'skip'))) {
      await setKV('seed_spiral_cb50_short', new Date().toISOString());
      const added = await addReorders([{
        product: 'SPIRAL Strap -  Phone / Purse - Champagne Bubbles', variant: '50" CROSSBODY', qty: 35,
        orderedDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }),
        orderedBy: 'shortfall', approvedBy: 'shortfall', po: 'run_mx8fo8j9_short',
        stageDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }),
      }]);
      reorders = [...reorders, ...added];
    }
    return NextResponse.json({ configured: true, reorders });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Reorder storage not configured' }, { status: 500 });
  let body: { product?: string; variant?: string; qty?: number; orderedDate?: string; eta?: string; lines?: { product?: string; variant?: string; qty?: number }[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  let orderedBy = '';
  if (authConfigured()) {
    const session = await getServerSession(authOptions);
    orderedBy = session?.user?.email?.split('@')[0] || '';
  }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const orderedDate = /^\d{4}-\d{2}-\d{2}$/.test(body.orderedDate || '') ? body.orderedDate! : today;
  const eta = /^\d{4}-\d{2}-\d{2}$/.test(body.eta || '') ? body.eta : undefined;

  // Production Board: one production run = several lines (the priority length
  // plus the other lengths made from the same material), sharing one PO id.
  // It goes straight to the factory queue ('ordered'): the separate approval
  // step was dropped, since only planners can place an order in the first place.
  // (Older rows may still be 'pending' and are approved from the board.)
  if (Array.isArray(body.lines)) {
    if (!(await boardAccess()).canPlan) return NextResponse.json({ error: 'Only the people who plan production can place orders' }, { status: 403 });
    const lines = body.lines
      .map(l => ({ product: (l.product || '').trim(), variant: (l.variant || '').trim(), qty: Math.max(0, Math.round(Number(l.qty) || 0)) }))
      .filter(l => l.product && l.qty > 0);
    if (lines.length === 0) return NextResponse.json({ error: 'At least one line with a positive quantity is required' }, { status: 400 });
    const po = `run_${Date.now().toString(36)}`;
    // An order placed before the board existed can be logged at the stage it is already at.
    const at = (body as { stage?: string }).stage;
    const stage = at === 'production' || at === 'shipped' ? at : 'ordered' as const;
    try {
      // Double-click guard: if an identical run (same lines, same day) already
      // exists, return it instead of logging the order twice.
      const lineKey = (l: { product: string; variant: string; qty: number }) => `${l.product}\u0000${l.variant}\u0000${l.qty}`;
      const wanted = lines.map(lineKey).sort().join('\n');
      const existing = await getReorders().catch(() => []);
      const byPo = new Map<string, typeof existing>();
      for (const r of existing) { if (r.po && r.orderedDate === orderedDate && r.status === 'open') byPo.set(r.po, [...(byPo.get(r.po) || []), r]); }
      for (const [runPo, rows] of Array.from(byPo.entries())) {
        if (rows.map(lineKey).sort().join('\n') === wanted) {
          return NextResponse.json({ ok: true, po: runPo, reorders: rows, duplicate: true });
        }
      }
      const reorders = await addReorders(lines.map(l => ({ ...l, orderedDate, orderedBy, eta, po, stage, approvedBy: orderedBy, stageDate: today })));
      return NextResponse.json({ ok: true, po, reorders });
    } catch (err) {
      return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
    }
  }

  const product = (body.product || '').trim();
  const qty = Math.max(0, Math.round(Number(body.qty) || 0));
  if (!product || qty <= 0) return NextResponse.json({ error: 'Product and a positive quantity are required' }, { status: 400 });

  try {
    const reorder = await addReorder({ product, variant: (body.variant || '').trim(), qty, orderedDate, orderedBy, eta });
    return NextResponse.json({ ok: true, reorder });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  let body: { id?: string; ids?: string[]; action?: string; qty?: number; eta?: string; stage?: string; estCompletion?: string; shipping?: string; shipMethod?: string; shipCost?: string | number; qtys?: Record<string, number>; shipQtys?: Record<string, number>; doneIds?: string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

  // A factory login may only move an order between its own three stages and
  // update its dates and shipping details: never approve, receive, delete or
  // change what was ordered.
  if (authConfigured() && (await getServerSession(authOptions))?.user?.role === 'factory') {
    const okStage = body.stage === undefined || body.stage === 'ordered' || body.stage === 'production' || body.stage === 'shipped';
    if (body.action !== 'stage' || !okStage || (body as { product?: unknown }).product !== undefined) return NextResponse.json({ error: 'The factory login cannot make this change' }, { status: 403 });
    const ids = Array.isArray(body.ids) ? body.ids : [];
    const open = new Set((await getReorders()).filter(r => r.status === 'open' && r.stage !== 'pending').map(r => r.id));
    if (ids.length === 0 || ids.some(i => !open.has(i))) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }

  // Production Board: act on a whole production run (every line id given).
  //   stage 'ordered'   — approve a request (records who approved; may carry
  //                       adjusted per-line quantities)
  //   'production' / 'shipped' — factory progress, with the estimated
  //                       completion date / shipping details
  //   'received'        — closes the lines; any other stage (re)opens them,
  //                       so a mis-tap can be undone
  // With no stage, only the dates / shipping details given are updated.
  if (body.action === 'stage') {
    const ids = (Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : []).filter(i => typeof i === 'string' && i);
    if (ids.length === 0) return NextResponse.json({ error: 'ids required' }, { status: 400 });
    const isDate = (v: unknown): v is string => typeof v === 'string' && (v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v));
    const patch: ReorderPatch = {};
    if (body.estCompletion !== undefined) { if (!isDate(body.estCompletion)) return NextResponse.json({ error: 'estCompletion must be YYYY-MM-DD' }, { status: 400 }); patch.estCompletion = body.estCompletion; }
    if (body.eta !== undefined) { if (!isDate(body.eta)) return NextResponse.json({ error: 'eta must be YYYY-MM-DD' }, { status: 400 }); patch.eta = body.eta; }
    if (typeof body.shipping === 'string') patch.shipping = body.shipping.trim().slice(0, 300);
    if (typeof body.shipMethod === 'string') patch.shipMethod = ['fast_air', 'slow_air', 'boat'].includes(body.shipMethod) ? body.shipMethod : '';
    if (typeof body.shipCost === 'string' || typeof body.shipCost === 'number') { const c = Number(String(body.shipCost).replace(/[^0-9.]/g, '')); patch.shipCost = c > 0 ? String(Math.round(c * 100) / 100) : ''; }
    if (body.qtys && typeof body.qtys === 'object') patch.qtys = body.qtys;
    // Fixing an order's title is for the planners only.
    const newName = (body as { product?: unknown }).product;
    if (newName !== undefined) {
      if (typeof newName !== 'string' || !newName.trim()) return NextResponse.json({ error: 'The title cannot be empty' }, { status: 400 });
      if (!(await boardAccess()).canPlan) return NextResponse.json({ error: 'Only the people who plan production can change a title' }, { status: 403 });
      patch.product = newName.trim().slice(0, 300);
    }
    // Sizes on this order that were already made on another order (an overlap):
    // they are closed here so nothing is made twice; the rest of the order stays.
    const doneIds = (Array.isArray(body.doneIds) ? body.doneIds : []).filter(i => typeof i === 'string' && ids.includes(i));
    if (doneIds.length > 0) {
      try {
        await updateReorders(doneIds, { status: 'received', receivedDate: today, shipping: 'Already made on another order' });
        const rest = ids.filter(i => !doneIds.includes(i));
        if (rest.length === 0 || (body.stage === undefined && Object.keys(patch).length === 0)) return NextResponse.json({ ok: true });
        ids.splice(0, ids.length, ...rest);
      } catch (err) {
        return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
      }
    }
    try {
      // Approving, and sending back to approval, is for the planners only.
      const touched = body.stage === 'ordered' || body.stage === 'pending' || body.qtys
        ? (await getReorders()).filter(r => ids.includes(r.id)) : [];
      const approving = (body.stage === 'ordered' && touched.some(r => r.stage === 'pending')) || body.stage === 'pending' || (body.qtys && touched.some(r => r.stage === 'pending'));
      if (approving && !(await boardAccess()).canPlan) return NextResponse.json({ error: 'Only the people who plan production can approve orders' }, { status: 403 });
      if (body.stage === 'received') {
        Object.assign(patch, { status: 'received', receivedDate: today });
      } else if (REORDER_STAGES.includes(body.stage as ReorderStage)) {
        Object.assign(patch, { status: 'open', receivedDate: '', stage: body.stage as ReorderStage, stageDate: today });
        if (body.stage === 'ordered') {
          let approvedBy = 'team';
          if (authConfigured()) {
            const session = await getServerSession(authOptions);
            approvedBy = session?.user?.email?.split('@')[0] || 'team';
          }
          patch.approvedBy = approvedBy;
        }
        if (body.stage === 'pending') patch.approvedBy = '';
      } else if (body.stage !== undefined) {
        return NextResponse.json({ error: 'Unknown stage' }, { status: 400 });
      } else if (Object.keys(patch).length === 0) {
        return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
      }
      // Shipping part of an order leaves the rest in production.
      if (body.stage === 'shipped' && body.shipQtys && typeof body.shipQtys === 'object') await shipReorders(ids, body.shipQtys, patch);
      else await updateReorders(ids, patch);
      return NextResponse.json({ ok: true });
    } catch (err) {
      return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
    }
  }

  if (!body.id) return NextResponse.json({ error: 'id required' }, { status: 400 });
  try {
    if (body.action === 'received') {
      await updateReorder(body.id, { status: 'received', receivedDate: today });
    } else if (body.action === 'delete') {
      await deleteReorder(body.id);
    } else if (body.action === 'edit') {
      // Update quantity and/or ETA on an open order (packing-slip corrections,
      // revised arrival dates).
      const patch: { qty?: number; eta?: string } = {};
      if (body.qty !== undefined) {
        const qty = Math.round(Number(body.qty) || 0);
        if (qty <= 0) return NextResponse.json({ error: 'Quantity must be positive' }, { status: 400 });
        patch.qty = qty;
      }
      if (body.eta !== undefined) {
        if (body.eta !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(body.eta)) {
          return NextResponse.json({ error: 'eta must be YYYY-MM-DD' }, { status: 400 });
        }
        patch.eta = body.eta;
      }
      if (patch.qty === undefined && patch.eta === undefined) {
        return NextResponse.json({ error: 'Nothing to edit' }, { status: 400 });
      }
      await updateReorder(body.id, patch);
    } else {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
