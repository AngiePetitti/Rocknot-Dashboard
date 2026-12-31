'use client';

import { useMemo, useState } from 'react';
import type { Line } from '@/src/components/production/RunCards';

// Check a reorder list against the board. Paste a list (one item per line:
// product | colour | sizes). Each item is looked up twice: in the open orders
// (is it already ordered?) and in the Shopify products (what could be ordered).
// Ticked products become order cards, one per product. Nothing is placed until
// the person presses the button.
export interface CheckRow { key: string; product: string; variant: string; currentStock: number; unitsSold90d: number; incoming: number; suggested: number }
interface Item { n: number; raw: string; label: string; sizes: string[]; urgent: boolean; orders: Line[]; rows: CheckRow[]; products: number }

const STOP = new Set(['for', 'the', 'and', 'of', 'urgent']);
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) || []).map(w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
const hit = (query: string[], hay: string) => { const h = words(hay); return query.every(q => h.some(w => w.startsWith(q))); };
const sizeOk = (sizes: string[], variant: string) => { const d: string[] = variant.match(/\d+/g) || []; return sizes.some(s => d.includes(s)); };
const STAGE: Record<string, string> = { pending: 'Waiting for approval', ordered: 'Factory queue', production: 'In production', shipped: 'Shipped, on the way' };
const fmt = (iso?: string) => iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';

export default function ListCheck({ rows, orders, today, onPlaced }: {
  rows: CheckRow[];
  /** Every open order line on the board. */
  orders: Line[];
  today: string;
  onPlaced: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [checked, setChecked] = useState('');
  const [pick, setPick] = useState<Record<string, { on?: boolean; qty?: string }>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    checked.split('\n').map(l => l.trim()).filter(Boolean).forEach(raw => {
      const parts = raw.split(/\s*[|\t]\s*/);
      const product = (parts[0] || '').replace(/^\d+[.)]?\s+/, '');
      const colours = (parts[1] || '').split(',').map(c => c.trim()).filter(Boolean);
      const sizeText = parts.slice(2).join(' ');
      const sizes = sizeText.match(/\d+/g) || [];
      const urgent = /urgent/i.test(raw);
      for (const colour of colours.length ? colours : ['']) {
        const q = words(`${product} ${colour}`).filter(w => !STOP.has(w));
        if (!q.length) continue;
        const match = (p: string, v: string) => hit(q, `${p} ${v}`);
        const narrow = <T extends { variant: string }>(list: T[]) => { const bySize = sizes.length ? list.filter(x => sizeOk(sizes, x.variant)) : []; return bySize.length ? bySize : list; };
        const o = narrow(orders.filter(l => match(l.product, l.variant)));
        const r = narrow(rows.filter(x => match(x.product, x.variant)));
        out.push({ n: out.length + 1, raw, label: `${product}${colour ? ` · ${colour}` : ''}${sizes.length ? ` · ${sizes.map(s => `${s}"`).join(', ')}` : ''}`, sizes, urgent, orders: o, rows: r.slice(0, 16), products: new Set(r.map(x => x.product)).size });
      }
    });
    return out;
  }, [checked, rows, orders]);

  const id = (it: Item, r: CheckRow) => `${it.n}|${r.key}`;
  // Ticked by default only when the item is clearly one product and nothing is on order for it yet.
  const isOn = (it: Item, r: CheckRow) => pick[id(it, r)]?.on ?? (it.products === 1 && it.orders.length === 0 && r.incoming === 0 && r.suggested > 0);
  const qty = (it: Item, r: CheckRow) => pick[id(it, r)]?.qty ?? (r.suggested > 0 ? String(r.suggested) : '');
  const chosen = items.flatMap(it => it.rows.filter(r => isOn(it, r) && Number(qty(it, r)) > 0).map(r => ({ r, q: Math.round(Number(qty(it, r))) })));
  // The same product option ticked under two list lines is ordered once.
  const unique = Array.from(new Map(chosen.map(c => [c.r.key, c])).values());
  const byProduct = new Map<string, typeof unique>();
  unique.forEach(c => byProduct.set(c.r.product, [...(byProduct.get(c.r.product) || []), c]));

  async function place() {
    if (!unique.length || busy) return;
    if (!window.confirm(`Create ${byProduct.size} order card${byProduct.size === 1 ? '' : 's'} (${unique.reduce((s, c) => s + c.q, 0).toLocaleString()} units)? They go to the Factory queue.`)) return;
    setBusy(true); setError(''); setDone('');
    let made = 0;
    try {
      for (const [product, list] of Array.from(byProduct.entries())) {
        const res = await fetch('/api/reorders', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lines: list.map(c => ({ product, variant: c.r.variant, qty: c.q })), orderedDate: today }),
        });
        if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d?.error || 'Could not place the order.'); }
        made++;
      }
      setDone(`${made} order card${made === 1 ? '' : 's'} created in the Factory queue.`);
      setPick({});
    } catch (e) {
      setError(`${made ? `${made} created, then it stopped. ` : ''}${e instanceof Error ? e.message : 'Could not place the order.'} Check the list again before retrying.`);
    } finally { setBusy(false); onPlaced(); }
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}
        className="w-full text-left mb-4 px-4 py-3 rounded-2xl border border-dashed border-violet-300 bg-violet-50 text-sm font-semibold text-violet-800 hover:bg-violet-100">
        📋 Have a reorder list? Check what is already ordered and create cards for the rest
      </button>
    );
  }
  return (
    <div className="mb-4 p-4 rounded-2xl border border-violet-200 bg-white">
      <div className="flex items-start gap-3">
        <h3 className="flex-1 text-sm font-bold text-gray-900">Check a reorder list</h3>
        <button type="button" onClick={() => setOpen(false)} className="text-sm font-semibold text-gray-500 hover:text-gray-800">Close</button>
      </div>
      <p className="text-xs text-gray-600 mt-1">One item per line, written as <b>product | colour | sizes</b>. Sizes are optional. Several colours can share a line, separated by commas.</p>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={6} aria-label="Reorder list"
        placeholder={'Bow Strap | Crystal | 30, 46, 50, 56\nSwing Strap | Denim Diamonds\nSpiral Strap | Crystal | 30, 46, 50 URGENT'}
        className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 font-mono" />
      <button type="button" disabled={!text.trim()} onClick={() => { setChecked(text); setPick({}); setDone(''); setError(''); }}
        className="mt-2 text-sm font-semibold px-4 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50">Check the list</button>

      {items.length > 0 && (
        <div className="mt-4">
          <p className="text-sm text-gray-800"><b>{items.filter(i => i.orders.length > 0).length}</b> of {items.length} items already have an open order. <b>{items.filter(i => i.orders.length === 0 && i.rows.length > 0).length}</b> are not ordered. {items.some(i => !i.orders.length && !i.rows.length) && <><b>{items.filter(i => !i.orders.length && !i.rows.length).length}</b> could not be found.</>}</p>
          <ul className="mt-3 flex flex-col gap-3">
            {items.map(it => {
              const state = it.orders.length ? { l: 'Already ordered', c: 'bg-green-100 text-green-800' } : it.rows.length ? { l: 'Not ordered', c: 'bg-amber-100 text-amber-800' } : { l: 'Not found', c: 'bg-gray-100 text-gray-700' };
              return (
                <li key={it.n} className="p-3 rounded-xl border border-gray-200">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-gray-900">{it.label}</span>
                    {it.urgent && <span className="text-[11px] font-bold rounded-full px-2 py-0.5 bg-red-100 text-red-700">Urgent</span>}
                    <span className={`text-[11px] font-bold rounded-full px-2 py-0.5 ${state.c}`}>{state.l}</span>
                  </div>
                  {it.orders.length > 0 && (
                    <ul className="mt-2 text-xs text-gray-700 flex flex-col gap-0.5">
                      {it.orders.map(o => <li key={o.id} className="break-words">On the board: <b>{o.product}{o.variant ? ` · ${o.variant}` : ''}</b> ×{o.qty.toLocaleString()} · {STAGE[o.stage || 'ordered'] || o.stage} · ordered {fmt(o.orderedDate)}</li>)}
                    </ul>
                  )}
                  {!it.orders.length && !it.rows.length && <p className="mt-2 text-xs text-gray-600">No product or open order matches these words. Try the name as it is written in Shopify.</p>}
                  {it.rows.length > 0 && (
                    <div className="mt-2">
                      <p className="text-xs font-semibold text-gray-600">{it.products > 1 ? `${it.products} products match. Tick the ones you mean:` : 'Tick what to order:'}</p>
                      <ul className="mt-1 flex flex-col gap-1.5">
                        {it.rows.map(r => (
                          <li key={r.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                            <input type="checkbox" className="w-5 h-5 accent-violet-600" checked={isOn(it, r)} aria-label={`Order ${r.product} ${r.variant}`}
                              onChange={e => setPick(p => ({ ...p, [id(it, r)]: { ...p[id(it, r)], on: e.target.checked } }))} />
                            <span className="flex-1 min-w-[12rem] break-words text-gray-900">{r.product}{r.variant ? ` · ${r.variant}` : ''}</span>
                            <span className="text-xs text-gray-600">{r.currentStock} in stock · {r.unitsSold90d} sold in 90 days{r.incoming > 0 ? ` · ${r.incoming} already on order` : ''}</span>
                            <input type="number" min={0} inputMode="numeric" value={qty(it, r)} placeholder="Qty" aria-label={`Quantity for ${r.product} ${r.variant}`}
                              onChange={e => setPick(p => ({ ...p, [id(it, r)]: { on: Number(e.target.value) > 0 ? true : p[id(it, r)]?.on, qty: e.target.value } }))}
                              className="w-24 rounded-lg border border-gray-300 px-2 py-1.5 text-sm text-gray-900" />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {error && <p role="alert" className="mt-3 text-sm font-semibold text-red-700">{error}</p>}
          {done && <p role="status" className="mt-3 text-sm font-semibold text-green-700">✓ {done}</p>}
          <button type="button" disabled={!unique.length || busy} onClick={place}
            className="mt-3 text-sm font-semibold px-4 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50">
            {busy ? 'Creating…' : unique.length ? `Create ${byProduct.size} order card${byProduct.size === 1 ? '' : 's'} (${unique.reduce((s, c) => s + c.q, 0).toLocaleString()} units)` : 'Tick products and enter quantities to create cards'}
          </button>
          <p className="mt-2 text-xs text-gray-500">The quantity is the board&apos;s suggestion where it has one. Change it or type your own. Urgent items can be moved to the top of the Factory queue afterwards.</p>
        </div>
      )}
    </div>
  );
}
