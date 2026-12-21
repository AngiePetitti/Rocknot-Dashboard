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

interface CustomItem { files: RefFile[]; id: string; kind: 'new' | 'sample'; name: string; note: string; lines: { option: string; qty: number }[]; addedBy: string; addedAt: string; /** Launch collection the card sits under (e.g. "Sandstone"). */ group?: string; /** Set when it was ordered through the Summer factory thread, e.g. "2026-12-14 · orly". */ summer?: string }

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
      addedBy: typeof c.addedBy === 'string' ? c.addedBy : '', addedAt: typeof c.addedAt === 'string' ? c.addedAt : '',
      group: typeof c.group === 'string' ? c.group.trim().slice(0, 80) : '', summer: typeof c.summer === 'string' ? c.summer.trim().slice(0, 60) : '' });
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
// one card PER PRODUCT (straps and bags go to different factories), each
// filed under its launch collection via `group`.
const F27 = (id: string, group: string, name: string, note: string, lines: [string, number][]): CustomItem => ({
  id: `f27b_${id}`, kind: 'new', name, note, group, files: [], addedBy: '2027 factory order', addedAt: '2026-12-14',
  lines: lines.map(([option, qty]) => ({ option, qty })),
});
const G_HOODIE = 'Zip-Up Hoodie — ship Tue Jan 12 (Air) · launch Fri Jan 29';
const G_EDGE = 'Edge Straps — ship Tue Jan 19 (Air) · launch Fri Feb 5';
const G_SASHA = 'Sasha — ship Fri Jan 22 (Air) · launch Fri Feb 12';
const G_STRAW = 'Straw — ship Fri Feb 26 (Boat) · launch Fri Apr 9';
const G_SAND = 'Sandstone — ship Tue Mar 2 (Air) · launch Fri Mar 19';
const G_ROSE = 'Cherry Blossom (Rose) — ship Fri Mar 12 (Boat) · launch Fri Apr 23';
const G_AQUA = 'Aqua — ship Fri Apr 9 (Boat) · launch Fri May 21';
const FACTORY_2027: CustomItem[] = [
  F27('hoodie_black', G_HOODIE, 'Zip-up hoodie — Black', 'Size mix follows Statement Strings hoodie sales since October. String colors: confirm.', [
    ['Small', 480], ['Medium', 445], ['Large', 190], ['Extra large', 85],
  ]),
  F27('hoodie_offwhite', G_HOODIE, 'Zip-up hoodie — Off-white', 'New color — the line to trim to play it safer. String colors: confirm.', [
    ['Small', 320], ['Medium', 295], ['Large', 130], ['Extra large', 55],
  ]),
  F27('edge_crystal', G_EDGE, 'Edge — Crystal with black leather', 'Already ordered Dec 4 (850 total) — only order again if more are needed.', [
    ['20"', 200], ['36"', 250], ['46"', 250], ['50"', 150],
  ]),
  F27('edge_gunmetal', G_EDGE, 'Edge — Gunmetal with black leather', 'Optional. Half the Crystal order. Confirm before ordering.', [
    ['20"', 100], ['36"', 125], ['46"', 125], ['50"', 75],
  ]),
  F27('edge_chocolate', G_EDGE, 'Edge — Chocolate rhinestones with chocolate leather', 'Matches the Crystal with black leather order. Launches Feb 26.', [
    ['20"', 200], ['36"', 250], ['46"', 250], ['50"', 150],
  ]),
  F27('sasha_zipper', G_SASHA, 'Sasha 2.0, zipper', 'Order after zipper approval.', [
    ['Champagne Bubbles', 450], ['Pink', 340], ['Gunmetal', 100], ['Antique Gold', 100],
  ]),
  F27('sasha_tote_s', G_SASHA, 'Sasha small tote — Crystal', 'Samples being approved.', [['Crystal', 300]]),
  F27('sasha_tote_l', G_SASHA, 'Sasha large tote — Crystal', 'Samples being approved.', [['Crystal', 100]]),
  F27('daniella', G_EDGE, 'Daniella bag, larger, genuine leather — Brown', 'Factory minimum 100. Launches Feb 26 with the chocolate Edge strap.', [['Brown', 100]]),
  F27('shilo', G_STRAW, 'Shilo crochet, new interior', '', [['Tan', 450], ['Black', 120]]),
  F27('zuma', G_STRAW, 'Zuma straw tote', '', [['Tan', 230], ['Black', 150]]),
  F27('strawbag', G_STRAW, 'Straw bag — Chocolate', '', [['Chocolate', 200]]),
  F27('sand_magnum', G_SAND, 'Magnum Crown — Sandstone', '', [['30"', 100], ['46"', 80], ['50"', 40]]),
  F27('sand_chain', G_SAND, 'Chain — Sandstone', '', [['30"', 285], ['46"', 280], ['50"', 255]]),
  F27('sand_petite', G_SAND, 'Petite Crown — Sandstone', '', [['30"', 135], ['46"', 215], ['50"', 150]]),
  F27('sand_twin', G_SAND, 'Twin — Sandstone', '', [['30"', 135], ['46"', 100], ['50"', 150]]),
  F27('sand_swing', G_SAND, 'Swing — Sandstone', '', [['One length', 250]]),
  F27('sand_ozzie', G_SAND, 'Ozzie — Sandstone', '', [['One length', 250]]),
  F27('sand_duo211', G_SAND, 'Duo #211 — Sage', '', [['Sage', 100]]),
  F27('sand_hezi', G_SAND, 'Hezi — Taupe', '', [['Taupe', 300]]),
  F27('sand_ori_suede', G_SAND, 'Ori, suede — Taupe', '', [['Taupe', 390]]),
  F27('sand_ori_tan', G_SAND, 'Ori — Tan', '', [['Tan', 100]]),
  F27('sand_rosling', G_SAND, 'RO Sling — White', '', [['White', 100]]),
  F27('rose_chain', G_ROSE, 'Chain — Rose', '', [['30"', 285], ['46"', 280], ['50"', 255]]),
  F27('rose_petite', G_ROSE, 'Petite Crown — Rose', '', [['30"', 135], ['46"', 215], ['50"', 150]]),
  F27('rose_magnum', G_ROSE, 'Magnum Crown — Rose', '', [['30"', 100], ['46"', 80], ['50"', 40]]),
  F27('rose_swing', G_ROSE, 'Swing — Rose', '', [['One length', 250]]),
  F27('rose_ozzie', G_ROSE, 'Ozzie — Rose', '', [['One length', 250]]),
  F27('rose_duo110', G_ROSE, 'Duo #110 — Rose', '', [['Rose', 80]]),
  F27('rose_fia', G_ROSE, 'Fia, suede — Rose', '', [['Rose', 150]]),
  F27('rose_maya', G_ROSE, 'Maya phone bag, rhinestone — Rose', '', [['Rose', 120]]),
  F27('rose_noa', G_ROSE, 'Noa — Rose', '', [['Rose', 80]]),
  F27('rose_gali', G_ROSE, 'Gali chain top — Rose', 'Size split set by Angie.', [
    ['Small', 150], ['Medium', 150], ['Large', 75], ['Extra large', 75],
  ]),
  F27('aqua_chain', G_AQUA, 'Chain — Aqua', '', [['30"', 40], ['46"', 35], ['50"', 35]]),
  F27('aqua_petite', G_AQUA, 'Petite Crown — Aqua', '', [['30"', 20], ['46"', 35], ['50"', 15]]),
  F27('aqua_magnum', G_AQUA, 'Magnum Crown — Aqua', '', [['30"', 20], ['46"', 15]]),
  F27('aqua_twin', G_AQUA, 'Twin — Aqua', '', [['30"', 20], ['46"', 15]]),
  F27('aqua_ozzie', G_AQUA, 'Ozzie — Aqua', '', [['One length', 45]]),
  F27('aqua_fia83', G_AQUA, 'Fia #83 — Aqua', '', [['Aqua', 90]]),
  F27('aqua_dalia', G_AQUA, 'Dalia — Aqua', '', [['Aqua', 25]]),
  F27('aqua_duo339', G_AQUA, 'Duo #339 — Aqua', '', [['Aqua', 55]]),
  F27('aqua_hezi', G_AQUA, 'New Hezi — Aqua', '', [['Aqua', 35]]),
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
  if (getClient().id !== 'rocknot' || meta.factory2027Imported === 'v4') return;
  if (meta.factory2027Imported === 'v3') {
    // v3 → v4 only moves Daniella under the Edge collection. No re-import:
    // edits made to the cards since v3 (quantities, photos) are kept.
    meta.custom = meta.custom.map(c => c.id === 'f27b_daniella' ? { ...c, group: G_EDGE } : c);
  } else {
    // First run clears the hand-typed new arrivals; an older import's cards
    // (ids f27*) are replaced, keeping anything added since.
    meta.custom = [
      ...meta.custom.filter(c => (meta.factory2027Imported ? !c.id.startsWith('f27') : c.kind !== 'new')),
      ...FACTORY_2027,
    ];
  }
  meta.factory2027Imported = 'v4';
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
  let body: { renameKey?: unknown; productKey?: string; factoryName?: string; pinKey?: string; pinned?: boolean; resetFactoryLink?: boolean; seasonKey?: string; until?: string; note?: string; planners?: string[]; custom?: Partial<CustomItem>; removeCustom?: string; clearCustomKind?: string; summerCustom?: { id?: string; on?: boolean }; queueOrder?: unknown; attachKey?: string; files?: unknown; needLegacy?: { product?: string; variant?: string; qty?: number }[]; importLegacy?: { product?: string; variant?: string; qty?: number; stage?: string }[]; hideLegacy?: boolean; legacyPart?: string; legacyIdx?: unknown };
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
    } else if (body.renameKey && typeof body.renameKey === 'object') {
      // An order's title was edited: its photos, factory name and place in the
      // queue follow it to the new name.
      const { from, to } = body.renameKey as { from?: unknown; to?: unknown };
      if (typeof from === 'string' && typeof to === 'string' && from && to && from !== to) {
        if (meta.attachments[from] && !meta.attachments[to]) meta.attachments[to] = meta.attachments[from];
        if (meta.factoryNames[from] && !meta.factoryNames[to]) meta.factoryNames[to] = meta.factoryNames[from];
        meta.queueOrder = meta.queueOrder.map(id => id.split('|').map(p => p === from ? to : p).join('|'));
      }
    } else if (Array.isArray(body.queueOrder)) {
      meta.queueOrder = body.queueOrder.filter((p): p is string => typeof p === 'string' && p.length < 300).slice(0, 500);
    } else if (body.summerCustom && typeof body.summerCustom === 'object' && typeof body.summerCustom.id === 'string') {
      // Mark a bag as ordered through the Summer factory (a separate thread),
      // so the team sees it is handled without a PO on this board.
      const session = authConfigured() ? await getServerSession(authOptions) : null;
      const who = session?.user?.email?.split('@')[0] || '';
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      const sid = body.summerCustom.id;
      meta.custom = meta.custom.map(c => c.id === sid ? { ...c, summer: body.summerCustom!.on ? `${today}${who ? ` · ${who}` : ''}` : '' } : c);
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
