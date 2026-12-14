import { NextRequest, NextResponse } from 'next/server';
import { isChatStoreConfigured, addReorders } from '@/src/lib/chatStore';
import { loadDoc, saveDoc } from '@/src/lib/docStore';
import { getFactoryToken, resetFactoryToken } from '@/src/lib/factoryLink';
import { boardAccess, cleanEmails } from '@/src/lib/boardAccess';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { getClient } from '@/src/lib/client';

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
//   custom       — new arrivals and samples: things to make that are not in
//                  Shopify yet, so no selling pace can suggest them. Planners
//                  add them by hand; they wait in Needs ordering until sent
//                  for approval.
const DOC = 'production_board';

// A reference photo, video or link attached to a new arrival or sample.
interface RefFile { url: string; name: string; type: 'image' | 'video' | 'link' }
function readFiles(v: unknown): RefFile[] {
  if (!Array.isArray(v)) return [];
  return (v as Partial<RefFile>[])
    .filter(f => f && typeof f.url === 'string' && /^https:\/\/\S+$/.test(f.url) && f.url.length < 600)
    .map(f => ({ url: f.url as string, name: typeof f.name === 'string' ? f.name.slice(0, 120) : '', type: f.type === 'image' || f.type === 'video' ? f.type : 'link' as const }))
    .slice(0, 12);
}
function readAttachments(v: unknown): Record<string, RefFile[]> {
  const out: Record<string, RefFile[]> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, f] of Object.entries(v as Record<string, unknown>)) { const files = readFiles(f); if (files.length) out[k] = files; }
  return out;
}

interface CustomItem { files: RefFile[]; id: string; kind: 'new' | 'sample'; name: string; note: string; lines: { option: string; qty: number }[]; addedBy: string; addedAt: string }

function readCustom(v: unknown): CustomItem[] {
  if (!Array.isArray(v)) return [];
  const out: CustomItem[] = [];
  for (const c of v as Partial<CustomItem>[]) {
    if (!c || typeof c.id !== 'string' || typeof c.name !== 'string' || !c.name.trim()) continue;
    const lines = (Array.isArray(c.lines) ? c.lines : [])
      .map(l => ({ option: String(l?.option ?? '').trim().slice(0, 80), qty: Math.max(0, Math.round(Number(l?.qty) || 0)) }))
      .filter(l => l.qty > 0).slice(0, 30);
    if (lines.length === 0) continue;
    out.push({ id: c.id, kind: c.kind === 'sample' ? 'sample' : 'new', name: c.name.trim().slice(0, 120), note: typeof c.note === 'string' ? c.note.trim().slice(0, 300) : '', lines, files: readFiles(c.files),
      addedBy: typeof c.addedBy === 'string' ? c.addedBy : '', addedAt: typeof c.addedAt === 'string' ? c.addedAt : '' });
  }
  return out;
}

interface Season { until: string; note: string }
interface BoardMeta { factoryNames: Record<string, string>; pinned: string[]; seasonal: Record<string, Season>; planners: string[]; custom: CustomItem[]; attachments: Record<string, RefFile[]>; /** Factory queue order, most urgent first (run ids). */ queueOrder: string[]; legacyImported: string; /** Set when the owner hides the old-sheet list for good. */ legacyHidden: string; /** Old-sheet line numbers already brought in. */ legacyDone: number[]; legacyProdImported: string; legacyPreparedImported: string; /** Date the 2027 factory order replaced the hand-typed new arrivals (one-time, Rocknot). */ factory2027Imported: string }

function readSeasonal(v: unknown): Record<string, Season> {
  const out: Record<string, Season> = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, s] of Object.entries(v as Record<string, Partial<Season>>)) {
    if (s && typeof s.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.until)) out[k] = { until: s.until, note: typeof s.note === 'string' ? s.note : '' };
  }
  return out;
}

// The 2027 factory order (ROCKNOT_2027_Factory_Order.pdf, Dec 14 2026):
// replaces the hand-typed new arrivals once, grouped per Angie — Edge straps
// together, Sandstone together, Rose together, Aqua together.
const F27 = (id: string, name: string, note: string, lines: [string, number][]): CustomItem => ({
  id: `f27_${id}`, kind: 'new', name, note, files: [], addedBy: '2027 factory order', addedAt: '2026-12-14',
  lines: lines.map(([option, qty]) => ({ option, qty })),
});
const FACTORY_2027: CustomItem[] = [
  F27('hoodie', 'Zip-Up Hoodie', 'Ship by Tue Jan 12 · Air · Launch Fri Jan 29 · 2,000 units. Off-white is the new color — the line to trim to play it safer. String colors: confirm.', [
    ['Black · Small', 480], ['Black · Medium', 445], ['Black · Large', 190], ['Black · Extra large', 85],
    ['Off-white · Small', 320], ['Off-white · Medium', 295], ['Off-white · Large', 130], ['Off-white · Extra large', 55],
  ]),
  F27('edge', 'Edge Straps', 'Ship by Tue Jan 19 · Air · Launch Fri Feb 5. Gunmetal is optional (half the Crystal order) — confirm before ordering. Chocolate matches the Crystal/black order and launches Feb 26.', [
    ['Gunmetal, black leather · 20"', 100], ['Gunmetal, black leather · 36"', 125], ['Gunmetal, black leather · 46"', 125], ['Gunmetal, black leather · 50"', 75],
    ['Chocolate rhinestones, chocolate leather · 20"', 200], ['Chocolate rhinestones, chocolate leather · 36"', 250], ['Chocolate rhinestones, chocolate leather · 46"', 250], ['Chocolate rhinestones, chocolate leather · 50"', 150],
  ]),
  F27('sasha', 'Sasha', 'Ship by Fri Jan 22 · Air · Launch Fri Feb 12. Zipper styles go after zipper approval; totes after sample approval.', [
    ['Sasha 2.0 zipper · Champagne Bubbles', 450], ['Sasha 2.0 zipper · Pink', 340], ['Sasha 2.0 zipper · Gunmetal', 100], ['Sasha 2.0 zipper · Antique Gold', 100],
    ['Sasha small tote · Crystal', 300], ['Sasha large tote · Crystal', 100],
  ]),
  F27('daniella', 'Daniella', 'Ship by Fri Jan 22 · Air · Launch Fri Feb 26 with the chocolate Edge strap. Factory minimum 100.', [
    ['Larger, genuine leather · Brown', 100],
  ]),
  F27('straw', 'Straw', 'Ship by Fri Feb 26 · Boat · Launch Fri Apr 9 · 1,150 units.', [
    ['Shilo crochet, new interior · Tan', 450], ['Shilo crochet, new interior · Black', 120],
    ['Zuma straw tote · Tan', 230], ['Zuma straw tote · Black', 150], ['Straw bag · Chocolate', 200],
  ]),
  F27('sandstone', 'Sandstone Collection', 'Ship by Tue Mar 2 · Air · Launch Fri Mar 19 · 3,415 units. Sized to 2x the Chocolate launch.', [
    ['Magnum Crown · 30"', 100], ['Magnum Crown · 46"', 80], ['Magnum Crown · 50"', 40],
    ['Chain · 30"', 285], ['Chain · 46"', 280], ['Chain · 50"', 255],
    ['Petite Crown · 30"', 135], ['Petite Crown · 46"', 215], ['Petite Crown · 50"', 150],
    ['Twin · 30"', 135], ['Twin · 46"', 100], ['Twin · 50"', 150],
    ['Swing · one length', 250], ['Ozzie · one length', 250],
    ['Duo #211 · Sage', 100], ['Hezi · Taupe', 300], ['Ori, suede · Taupe', 390], ['Ori · Tan', 100], ['RO Sling · White', 100],
  ]),
  F27('rose', 'Cherry Blossom (Rose)', 'Ship by Fri Mar 12 · Boat · Launch Fri Apr 23 · 2,920 units. Gali size split set by Angie.', [
    ['Chain · 30"', 285], ['Chain · 46"', 280], ['Chain · 50"', 255],
    ['Petite Crown · 30"', 135], ['Petite Crown · 46"', 215], ['Petite Crown · 50"', 150],
    ['Magnum Crown · 30"', 100], ['Magnum Crown · 46"', 80], ['Magnum Crown · 50"', 40],
    ['Swing · one length', 250], ['Ozzie · one length', 250],
    ['Duo #110 · Rose', 80], ['Fia, suede · Rose', 150], ['Maya phone bag, rhinestone · Rose', 120], ['Noa · Rose', 80],
    ['Gali chain top · Small', 150], ['Gali chain top · Medium', 150], ['Gali chain top · Large', 75], ['Gali chain top · Extra large', 75],
  ]),
  F27('aqua', 'Aqua', 'Ship by Fri Apr 9 · Boat · Launch Fri May 21 · 500 units. Test color — stays small until early sales.', [
    ['Chain · 30"', 40], ['Chain · 46"', 35], ['Chain · 50"', 35],
    ['Petite Crown · 30"', 20], ['Petite Crown · 46"', 35], ['Petite Crown · 50"', 15],
    ['Magnum Crown · 30"', 20], ['Magnum Crown · 46"', 15],
    ['Twin · 30"', 20], ['Twin · 46"', 15], ['Ozzie · one length', 45],
    ['Fia #83 · Aqua', 90], ['Dalia · Aqua', 25], ['Duo #339 · Aqua', 55], ['New Hezi · Aqua', 35],
  ]),
];

async function load(): Promise<BoardMeta> {
  const raw = await loadDoc(DOC);
  if (!raw) return { factoryNames: {}, pinned: [], seasonal: {}, planners: [], custom: [], attachments: {}, queueOrder: [], legacyImported: '', legacyHidden: '', legacyDone: [], legacyProdImported: '', legacyPreparedImported: '', factory2027Imported: '' };
  try {
    const parsed = JSON.parse(raw) as Partial<BoardMeta>;
    return {
      factoryNames: parsed.factoryNames && typeof parsed.factoryNames === 'object' ? parsed.factoryNames : {},
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter(p => typeof p === 'string') : [],
      seasonal: readSeasonal(parsed.seasonal),
      planners: cleanEmails(parsed.planners),
      custom: readCustom(parsed.custom),
      attachments: readAttachments(parsed.attachments),
      queueOrder: Array.isArray(parsed.queueOrder) ? parsed.queueOrder.filter(p => typeof p === 'string').slice(0, 500) : [],
      legacyImported: typeof parsed.legacyImported === 'string' ? parsed.legacyImported : '',
      legacyHidden: typeof parsed.legacyHidden === 'string' ? parsed.legacyHidden : '',
      legacyDone: Array.isArray(parsed.legacyDone) ? parsed.legacyDone.filter((n: unknown) => Number.isInteger(n)) : [],
      legacyProdImported: typeof parsed.legacyProdImported === 'string' ? parsed.legacyProdImported : '',
      legacyPreparedImported: typeof parsed.legacyPreparedImported === 'string' ? parsed.legacyPreparedImported : '',
      factory2027Imported: typeof parsed.factory2027Imported === 'string' ? parsed.factory2027Imported : '',
    };
  } catch {
    return { factoryNames: {}, pinned: [], seasonal: {}, planners: [], custom: [], attachments: {}, queueOrder: [], legacyImported: '', legacyHidden: '', legacyDone: [], legacyProdImported: '', legacyPreparedImported: '', factory2027Imported: '' };
  }
}

// One-time swap (per Angie, Dec 14 2026): drop the hand-typed new arrivals
// and put in the 2027 factory order, grouped by drop/color. Samples stay.
async function applyFactory2027(meta: BoardMeta): Promise<void> {
  if (getClient().id !== 'rocknot' || meta.factory2027Imported) return;
  meta.custom = [...meta.custom.filter(c => c.kind !== 'new'), ...FACTORY_2027];
  meta.factory2027Imported = '2026-12-14';
  await saveDoc(DOC, JSON.stringify(meta));
}

export async function GET() {
  if (!isChatStoreConfigured()) return NextResponse.json({ configured: false, factoryNames: {}, pinned: [], seasonal: {}, custom: [], attachments: {} });
  try {
    // The factory's private link (created the first time the board loads).
    const factoryToken = await getFactoryToken(true).catch(() => null);
    const meta = await load();
    await applyFactory2027(meta);
    const access = await boardAccess(meta.planners);
    // Only the people who manage the list see who is on it.
    return NextResponse.json({ configured: true, ...meta, planners: access.canManage ? meta.planners : [], ...access, factoryPath: factoryToken ? `/factory/${factoryToken}` : null });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Storage not configured' }, { status: 500 });
  let body: { productKey?: string; factoryName?: string; pinKey?: string; pinned?: boolean; resetFactoryLink?: boolean; seasonKey?: string; until?: string; note?: string; planners?: string[]; custom?: Partial<CustomItem>; removeCustom?: string; clearCustomKind?: string; queueOrder?: unknown; attachKey?: string; files?: unknown; needLegacy?: { product?: string; variant?: string; qty?: number }[]; importLegacy?: { product?: string; variant?: string; qty?: number; stage?: string }[]; hideLegacy?: boolean; legacyPart?: string; legacyIdx?: unknown };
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
    await applyFactory2027(meta);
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
    } else if (body.custom && typeof body.custom === 'object') {
      // Add a new arrival or sample (or replace one, when its id is given).
      const session = authConfigured() ? await getServerSession(authOptions) : null;
      const id = typeof body.custom.id === 'string' && body.custom.id ? body.custom.id : `c_${Date.now().toString(36)}`;
      const [item] = readCustom([{ ...body.custom, id, addedBy: session?.user?.email?.split('@')[0] || '', addedAt: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) }]);
      if (!item) return NextResponse.json({ error: 'A name and at least one quantity are required' }, { status: 400 });
      meta.custom = [...meta.custom.filter(c => c.id !== id), item];
    } else if (Array.isArray(body.importLegacy) || body.hideLegacy) {
      // One-time carry-over of the orders placed before the board existed.
      if (!(await boardAccess(meta.planners)).canManage) return NextResponse.json({ error: 'Only the owner can do this' }, { status: 403 });
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      if (Array.isArray(body.importLegacy)) {
        // The in-production orders are moved over on their own, ahead of the reviewed list.
        const part = body.legacyPart === 'production' || body.legacyPart === 'prepared' ? body.legacyPart : '';
        const done = part === 'production' ? meta.legacyProdImported : part === 'prepared' ? meta.legacyPreparedImported : '';
        // The reviewed list can be brought in a few lines at a time; each line only once.
        if (done || (part && meta.legacyImported)) return NextResponse.json({ error: 'The old sheets were already brought in. Nothing was added again.' }, { status: 409 });
        const lines = body.importLegacy
          .map(l => ({ product: String(l.product || '').trim().slice(0, 200), variant: String(l.variant || '').trim().slice(0, 120), qty: Math.max(0, Math.round(Number(l.qty) || 0)),
            stage: (l.stage === 'production' || l.stage === 'shipped' ? l.stage : 'ordered') as 'ordered' | 'production' | 'shipped' }))
          .filter(l => l.product && l.qty > 0).slice(0, 600);
        // Lines not ordered yet go to Step 1 as new arrivals (one entry per style), not to the factory.
        const need = new Map<string, { option: string; qty: number }[]>();
        for (const l of Array.isArray(body.needLegacy) ? body.needLegacy.slice(0, 300) : []) {
          const name = String(l?.product || '').replace(/^\[New[^\]]*\]\s*/, '').trim().slice(0, 120);
          const qty = Math.max(0, Math.round(Number(l?.qty) || 0));
          if (!name || qty <= 0) continue;
          need.set(name, [...(need.get(name) || []), { option: String(l?.variant || '').trim().slice(0, 80), qty }]);
        }
        let n = 0;
        need.forEach((opts, name) => { meta.custom.push(...readCustom([{ id: `c_old${Date.now().toString(36)}${n++}`, kind: 'new', name, note: 'From the old reorder sheet', lines: opts, addedBy: 'old sheet', addedAt: today }])); });
        if (lines.length === 0 && need.size === 0) return NextResponse.json({ error: 'Nothing to bring in' }, { status: 400 });
        const session = authConfigured() ? await getServerSession(authOptions) : null;
        const by = session?.user?.email?.split('@')[0] || 'old sheet';
        if (lines.length > 0) await addReorders(lines.map(l => ({ ...l, orderedDate: today, orderedBy: 'old sheet', approvedBy: by, po: `oldsheet_${l.stage}`, stageDate: today })));
      }
      const partDone = Array.isArray(body.importLegacy) ? body.legacyPart : '';
      if (partDone === 'production') meta.legacyProdImported = today;
      else if (partDone === 'prepared') meta.legacyPreparedImported = today;
      else if (body.hideLegacy) meta.legacyHidden = today;
      else {
        meta.legacyImported = today;
        const idx = Array.isArray(body.legacyIdx) ? body.legacyIdx.filter((n: unknown) => Number.isInteger(n)) as number[] : [];
        meta.legacyDone = Array.from(new Set([...meta.legacyDone, ...idx])).slice(0, 2000);
      }
    } else if (typeof body.attachKey === 'string' && body.attachKey) {
      // Reference files for an order that has been placed, by product key.
      const files = readFiles(body.files);
      if (files.length) meta.attachments[body.attachKey] = files; else delete meta.attachments[body.attachKey];
    } else if (Array.isArray(body.queueOrder)) {
      meta.queueOrder = body.queueOrder.filter((p): p is string => typeof p === 'string' && p.length < 300).slice(0, 500);
    } else if (typeof body.clearCustomKind === 'string' && (body.clearCustomKind === 'new' || body.clearCustomKind === 'sample')) {
      meta.custom = meta.custom.filter(c => c.kind !== body.clearCustomKind);
    } else if (typeof body.removeCustom === 'string' && body.removeCustom) {
      meta.custom = meta.custom.filter(c => c.id !== body.removeCustom);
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
