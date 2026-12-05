import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { loadDoc, saveDoc } from '@/src/lib/docStore';

export const dynamic = 'force-dynamic';

// Launch playbook — the standard checklist every launch/sale goes through
// (emails, SMS, banners, discount codes, content…), materialized per
// calendar event so nothing gets forgotten. Template is editable; per-event
// check state is keyed by calendar event id.

export interface TemplateItem { label: string; daysBefore: number }
export interface EventChecks { [label: string]: { done: boolean; by?: string; at?: string } }
interface Store { template: TemplateItem[]; byEvent: Record<string, EventChecks>; skipped?: string[] }

const DOC = 'launch_playbook';

const DEFAULT_TEMPLATE: TemplateItem[] = [
  { label: 'Inventory received & counted', daysBefore: 7 },
  { label: 'Tease email scheduled in Klaviyo', daysBefore: 7 },
  { label: 'Launch-day email built & scheduled', daysBefore: 3 },
  { label: 'SMS launch message drafted & scheduled', daysBefore: 3 },
  { label: 'Discount code created & test-ordered', daysBefore: 3 },
  { label: 'Product pages built & proofread (hidden until launch)', daysBefore: 2 },
  { label: 'Website banner / homepage hero ready', daysBefore: 2 },
  { label: 'Ad creatives uploaded & scheduled', daysBefore: 2 },
  { label: 'Organic social content scheduled', daysBefore: 1 },
  { label: 'Influencer / UGC posts confirmed', daysBefore: 1 },
  { label: 'Last-chance email scheduled', daysBefore: 0 },
  // Rocknot app went live Nov 2026 — every launch pushes to app users too.
  { label: 'Shopney app push notification scheduled', daysBefore: 1 },
];

// Items added to the playbook AFTER a team saved a custom template would
// never appear for them; merge any default the stored template is missing
// (matched by label) so new standard steps reach every client.
function withNewDefaults(template: TemplateItem[]): TemplateItem[] {
  const have = new Set(template.map(t => t.label.toLowerCase()));
  const missing = DEFAULT_TEMPLATE.filter(d => !have.has(d.label.toLowerCase()));
  return missing.length ? [...template, ...missing] : template;
}

async function load(): Promise<Store> {
  try {
    return await loadStrict();
  } catch { /* reads can degrade to the default for display */ }
  return { template: DEFAULT_TEMPLATE, byEvent: {} };
}

// For WRITE paths: a storage read failure throws — saving on top of a
// failed read replaced the whole store with one checkbox and wiped
// everything the team had checked.
async function loadStrict(): Promise<Store> {
  const raw = await loadDoc(DOC);
  if (raw) {
    const parsed = JSON.parse(raw) as Store;
    if (Array.isArray(parsed.template) && parsed.template.length) return { template: withNewDefaults(parsed.template), byEvent: parsed.byEvent || {}, skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [] };
  }
  return { template: DEFAULT_TEMPLATE, byEvent: {} };
}

export async function GET() {
  const store = await load();
  return NextResponse.json(store);
}

// Replace the template (admin) — items as [{label, daysBefore}]
export async function PUT(req: NextRequest) {
  if (authConfigured()) {
    const session = await getServerSession(authOptions);
    if (session?.user?.role !== 'admin') return NextResponse.json({ error: 'Only admins can edit the playbook' }, { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const template = (Array.isArray(body.template) ? body.template : [])
    .map((t: { label?: string; daysBefore?: number }) => ({
      label: String(t.label || '').slice(0, 200).trim(),
      daysBefore: Math.max(0, Math.min(60, Math.round(Number(t.daysBefore) || 0))),
    }))
    .filter((t: TemplateItem) => t.label)
    .slice(0, 40);
  if (!template.length) return NextResponse.json({ error: 'Template needs at least one item' }, { status: 400 });
  let store: Store;
  try {
    store = await loadStrict();
  } catch {
    return NextResponse.json({ error: 'Storage is busy — try saving the playbook again in a few seconds.' }, { status: 503 });
  }
  store.template = template;
  await saveDoc(DOC, JSON.stringify(store));
  return NextResponse.json({ ok: true, template });
}

// Toggle one item for one event
export async function PATCH(req: NextRequest) {
  let by: string | undefined;
  if (authConfigured()) {
    const session = await getServerSession(authOptions);
    if (!session?.user) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
    by = session.user.name || session.user.email?.split('@')[0] || undefined;
  }
  const body = await req.json().catch(() => ({}));
  const eventId = String(body.eventId || '');
  const label = String(body.label || '').slice(0, 200);
  const skipOp = typeof body.skip === 'boolean';
  if (!eventId || (!label && !skipOp)) return NextResponse.json({ error: 'eventId and label (or skip) required' }, { status: 400 });
  let store: Store;
  try {
    store = await loadStrict();
  } catch {
    return NextResponse.json({ error: 'Storage is busy (Sheets quota) — tap the box again in a few seconds.' }, { status: 503 });
  }
  // Skip / restore a whole launch's checklist — a launch that isn't
  // happening shouldn't sit red forever.
  if (skipOp) {
    const set = new Set(store.skipped || []);
    if (body.skip) set.add(eventId); else set.delete(eventId);
    store.skipped = Array.from(set).slice(-200);
    await saveDoc(DOC, JSON.stringify(store));
    return NextResponse.json({ ok: true, skipped: store.skipped });
  }
  const checks = store.byEvent[eventId] || {};
  checks[label] = { done: Boolean(body.done), ...(by ? { by } : {}), at: new Date().toISOString() };
  store.byEvent[eventId] = checks;
  // Keep the doc from growing forever — cap at the 60 most recently touched events.
  const ids = Object.keys(store.byEvent);
  if (ids.length > 60) {
    const latest = (c: EventChecks) => Math.max(0, ...Object.values(c).map(v => Date.parse(v.at || '') || 0));
    for (const id of ids.sort((a, b) => latest(store.byEvent[a]) - latest(store.byEvent[b])).slice(0, ids.length - 60)) {
      delete store.byEvent[id];
    }
  }
  await saveDoc(DOC, JSON.stringify(store));
  return NextResponse.json({ ok: true, checks });
}
