import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { AI_FAST } from '@/src/lib/aiModels';
import { boardAccess } from '@/src/lib/boardAccess';
import { getReorders, isChatStoreConfigured } from '@/src/lib/chatStore';
import { loadDoc, saveDoc } from '@/src/lib/docStore';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Packing lists from the factory. The factory sends a PDF listing what is in
// each carton of a shipment, under its own product names, plus the carrier's
// label PDF. This route READS a packing list and lines it up against the open
// orders on the board; it changes nothing. The board shows the result for a
// person to check, and only their confirmation moves any order.
//
// What a person confirms is remembered (factory wording → board product), so
// the next packing list that uses the same wording matches straight away.
const NAMES_DOC = 'packing_names';
interface KnownName { name: string; product: string; variant: string }

async function loadNames(): Promise<KnownName[]> {
  try {
    const raw = await loadDoc(NAMES_DOC);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(n => n && typeof n.name === 'string' && typeof n.product === 'string').map(n => ({ name: n.name, product: n.product, variant: typeof n.variant === 'string' ? n.variant : '' })) : [];
  } catch { return []; }
}

const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['date', 'tracking', 'carrier', 'cartons', 'statedTotal', 'lines'],
  properties: {
    date: { type: 'string', description: 'Packing list date as YYYY-MM-DD, or "" if none is printed' },
    tracking: { type: 'string', description: 'Waybill / tracking number with no spaces, or "" if none is printed' },
    carrier: { type: 'string', description: 'Carrier name such as DHL, FedEx, UPS, or ""' },
    cartons: { type: 'integer', description: 'Number of cartons actually listed' },
    statedTotal: { type: 'integer', description: 'The total piece count printed on the list itself, or 0 if none is printed' },
    lines: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['name', 'qty', 'cartons', 'orderIds', 'sure', 'note'],
        properties: {
          name: { type: 'string', description: 'The item exactly as the factory wrote it: product, colour and size' },
          qty: { type: 'integer', description: 'Total pieces of this item across every carton it appears in' },
          cartons: { type: 'string', description: 'Carton numbers this item is in, e.g. "RF-03, RF-07"' },
          orderIds: { type: 'array', items: { type: 'string' }, description: 'Ids of the open order lines this item fills, oldest first; empty when none fits' },
          sure: { type: 'boolean', description: 'true only when product, colour and size all clearly match' },
          note: { type: 'string', description: 'Anything a person should know, e.g. "marked sample", "sold in pairs"; else ""' },
        },
      },
    },
  },
} as const;

interface ReadLine { name: string; qty: number; cartons: string; orderIds: string[]; sure: boolean; note: string }

export async function POST(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Storage not configured' }, { status: 500 });
  if (!(await boardAccess()).canPlan) return NextResponse.json({ error: 'Only the people who plan production can bring in a packing list' }, { status: 403 });
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!apiKey) return NextResponse.json({ error: 'Reading packing lists is not switched on yet (no AI key on this dashboard)' }, { status: 503 });

  let form: FormData;
  try { form = await req.formData(); } catch { return NextResponse.json({ error: 'Invalid upload' }, { status: 400 }); }
  const list = form.get('list');
  const label = form.get('label');
  if (!(list instanceof File) || list.size === 0) return NextResponse.json({ error: 'Choose the packing list file first' }, { status: 400 });
  const okType = (f: File) => f.type === 'application/pdf' || /^image\/(png|jpeg|webp|gif)$/.test(f.type);
  if (!okType(list) || (label instanceof File && label.size > 0 && !okType(label))) return NextResponse.json({ error: 'Upload a PDF or a photo (PNG or JPG)' }, { status: 400 });
  if (list.size + (label instanceof File ? label.size : 0) > 4 * 1024 * 1024) return NextResponse.json({ error: 'These files are too large (4 MB at most together)' }, { status: 400 });

  // Factory names typed on the board, sent along as hints (product → name).
  let hints: Record<string, string> = {};
  try { const h = JSON.parse(String(form.get('hints') || '{}')); if (h && typeof h === 'object') hints = h; } catch { /* no hints */ }

  // DHL label files are named with the waybill number, so the number is read
  // from the name and the 17 pages of labels never need to be read.
  let tracking = '';
  let labelToRead: File | null = null;
  if (label instanceof File && label.size > 0) {
    const m = label.name.replace(/\.[a-z0-9]+$/i, '').match(/(?:^|[^0-9])(\d{10,12})$/);
    if (m) tracking = m[1]; else labelToRead = label;
  }

  try {
    const [orders, names] = await Promise.all([getReorders(), loadNames()]);
    const open = orders.filter(r => r.status === 'open' && r.stage !== 'pending');
    const orderLines = open.map(r => `${r.id} | ${r.product} | ${r.variant || '-'} | ${r.qty} | ordered ${r.orderedDate} | ${r.stage}${hints[r.product] ? ` | factory calls it: ${hints[r.product]}` : ''}`).join('\n');
    const known = names.slice(-400).map(n => `"${n.name}" = ${n.product} | ${n.variant || '-'}`).join('\n');

    const block = async (f: File): Promise<Anthropic.ContentBlockParam> => {
      const data = Buffer.from(await f.arrayBuffer()).toString('base64');
      return f.type === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
        : { type: 'image', source: { type: 'base64', media_type: f.type as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif', data } };
    };
    const content: Anthropic.ContentBlockParam[] = [await block(list)];
    if (labelToRead) content.push(await block(labelToRead));
    content.push({ type: 'text', text: `The first file is a packing list from a jewellery and accessories factory: a table of cartons, and inside each carton the items and how many pieces.${labelToRead ? ' The second file is the carrier label for the same shipment; read the waybill / tracking number and carrier from it.' : ''}

Read every row. The same item often appears in several cartons: add those together so each item (product + colour + size) appears ONCE with its total pieces. Keep the factory's own wording for the name. Count carefully; the list usually prints its own total, report that separately as statedTotal without changing your own counts to fit it.

Then match each item to the brand's OPEN ORDERS below. The factory uses its own product and colour names, which differ from the brand's, so match on meaning: product type, colour and size (inches). Size must agree when both sides give one. If several open order lines are for the same product, colour and size, list all their ids, oldest order first. If nothing fits, leave orderIds empty; do not force a match. Set sure to false whenever the colour or product name had to be guessed.

${known ? `NAMES A PERSON HAS ALREADY CONFIRMED (factory wording = brand product | option). Trust these:\n${known}\n\n` : ''}OPEN ORDERS (id | product | option | pieces ordered | date | stage):
${orderLines || '(none)'}` });

    const client = new Anthropic({ apiKey });
    const res = await client.messages.stream({
      model: AI_FAST, max_tokens: 32000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content }],
    }).finalMessage();
    if (res.stop_reason === 'refusal') return NextResponse.json({ error: 'The packing list could not be read. Try a clearer file.' }, { status: 422 });
    if (res.stop_reason === 'max_tokens') return NextResponse.json({ error: 'This packing list is too long to read in one go. Split it and try again.' }, { status: 422 });
    const text = res.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('');
    const parsed = JSON.parse(text) as { date: string; tracking: string; carrier: string; cartons: number; statedTotal: number; lines: ReadLine[] };

    const ids = new Set(open.map(r => r.id));
    const lines = (Array.isArray(parsed.lines) ? parsed.lines : []).map(l => ({
      name: String(l.name || '').slice(0, 200).trim(),
      qty: Math.max(0, Math.round(Number(l.qty) || 0)),
      cartons: String(l.cartons || '').slice(0, 200),
      orderIds: (Array.isArray(l.orderIds) ? l.orderIds : []).filter(i => typeof i === 'string' && ids.has(i)),
      sure: Boolean(l.sure),
      note: String(l.note || '').slice(0, 200),
    })).filter(l => l.name && l.qty > 0);
    return NextResponse.json({
      ok: true,
      date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : '',
      tracking: tracking || String(parsed.tracking || '').replace(/\s+/g, '').slice(0, 40),
      carrier: String(parsed.carrier || (tracking ? 'DHL' : '')).slice(0, 30),
      cartons: Math.max(0, Math.round(Number(parsed.cartons) || 0)),
      statedTotal: Math.max(0, Math.round(Number(parsed.statedTotal) || 0)),
      lines,
    });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return NextResponse.json({ error: 'Too busy right now. Try again in a minute.' }, { status: 429 });
    if (err instanceof Anthropic.APIError) return NextResponse.json({ error: `The packing list could not be read (${err.status ?? 'error'}). Try again.` }, { status: 502 });
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}

// Remember which board product each factory wording was confirmed as.
export async function PUT(req: NextRequest) {
  if (!isChatStoreConfigured()) return NextResponse.json({ error: 'Storage not configured' }, { status: 500 });
  if (!(await boardAccess()).canPlan) return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
  let body: { names?: KnownName[] };
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400 }); }
  const add = (Array.isArray(body.names) ? body.names : [])
    .filter(n => n && typeof n.name === 'string' && n.name.trim() && typeof n.product === 'string' && n.product.trim())
    .map(n => ({ name: n.name.trim().slice(0, 200), product: n.product.trim().slice(0, 200), variant: typeof n.variant === 'string' ? n.variant.trim().slice(0, 100) : '' }));
  if (add.length === 0) return NextResponse.json({ ok: true });
  try {
    const key = (s: string) => s.toLowerCase().replace(/\s+/g, ' ');
    const fresh = new Set(add.map(n => key(n.name)));
    const next = [...(await loadNames()).filter(n => !fresh.has(key(n.name))), ...add].slice(-1000);
    await saveDoc(NAMES_DOC, JSON.stringify(next));
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
