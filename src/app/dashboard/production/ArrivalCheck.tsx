'use client';

import { useMemo, useState } from 'react';
import type { Line } from '@/src/components/production/RunCards';

// No packing list? Look at Shopify instead. Stock that was added in Shopify
// after an order was placed is lined up against the shipped orders, oldest
// first, so the ones that have clearly arrived can be marked received in one
// go. Nothing changes until the person presses the button.
interface StockIn { product: string; variant: string; day: string; qty: number; reason: string }
interface Found { line: Line; got: number; days: string[]; state: 'yes' | 'part' | 'no' }

const fmt = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export default function ArrivalCheck({ lines, normKey, onDone }: {
  /** Open order lines already marked shipped. */
  lines: Line[];
  normKey: (product: string, variant: string) => string;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [stockIn, setStockIn] = useState<StockIn[] | null>(null);
  const [days, setDays] = useState(90);
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState('');
  // Pieces arrived, typed by the person, per line id (overrides what Shopify suggests).
  const [amt, setAmt] = useState<Record<string, string>>({});

  // Each stock increase is used once: the oldest order for that product
  // option takes it first, and only increases dated on or after the order.
  const found = useMemo<Found[]>(() => {
    if (!stockIn) return [];
    const pool = stockIn.map(s => ({ ...s, key: normKey(s.product, s.variant.replace(/^default title$/i, '')), left: s.qty })).sort((a, b) => a.day.localeCompare(b.day));
    return [...lines].sort((a, b) => a.orderedDate.localeCompare(b.orderedDate)).map(line => {
      const key = normKey(line.product, line.variant);
      // Orders carried over from the old sheets are dated the day they were
      // brought in, not the day they were placed, so those look 3 weeks further back.
      const from = (line.po || '').startsWith('oldsheet_') ? new Date(new Date(`${line.orderedDate}T12:00:00`).getTime() - 21 * 864e5).toISOString().slice(0, 10) : line.orderedDate;
      let need = line.qty; let got = 0; const used: string[] = [];
      for (const s of pool) {
        if (need <= 0) break;
        if (s.key !== key || s.left <= 0 || s.day < from) continue;
        const take = Math.min(need, s.left);
        s.left -= take; need -= take; got += take;
        used.push(`+${s.qty} on ${fmt(s.day)} (${s.reason})`);
      }
      return { line, got, days: used, state: got >= line.qty * 0.9 ? 'yes' : got > 0 ? 'part' : 'no' } as Found;
    }).sort((a, b) => ({ yes: 0, part: 1, no: 2 }[a.state] - { yes: 0, part: 1, no: 2 }[b.state]) || a.line.product.localeCompare(b.line.product));
  }, [stockIn, lines, normKey]);

  // How many pieces of a line count as arrived: what was typed, else what Shopify shows.
  const arrived = (f: Found) => amt[f.line.id] !== undefined && amt[f.line.id] !== ''
    ? Math.max(0, Math.min(f.line.qty, Math.round(Number(amt[f.line.id]) || 0)))
    : f.state === 'yes' ? f.line.qty : f.got;
  const isOn = (f: Found) => (f.state === 'yes' ? !off[f.line.id] : off[f.line.id] === false) && arrived(f) > 0;
  const ticked = found.filter(isOn);
  const count = (s: Found['state']) => found.filter(f => f.state === s).length;

  async function check() {
    setError(''); setDone(''); setBusy('Checking Shopify…');
    try {
      const res = await fetch('/api/production/arrivals', { cache: 'no-store' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d?.ok) throw new Error(d?.error || 'Shopify could not be checked. Try again.');
      setStockIn(d.stockIn || []); setDays(d.days || 90); setOff({}); setAmt({});
    } catch (e) { setError(e instanceof Error ? e.message : 'Shopify could not be checked. Try again.'); }
    setBusy('');
  }

  async function receive() {
    const ids = ticked.map(f => f.line.id);
    if (ids.length === 0) return;
    const units = ticked.reduce((s, f) => s + arrived(f), 0);
    if (!window.confirm(`Mark ${ids.length} order line${ids.length === 1 ? '' : 's'} (${units.toLocaleString()} pieces) as received?`)) return;
    setError(''); setBusy('Marking orders received…');
    try {
      // An order that only partly arrived is split first: the part Shopify
      // shows is received, the rest stays open as shipped. One order at a time.
      const groups = new Map<string, Found[]>();
      ticked.filter(f => arrived(f) < f.line.qty).forEach(f => { const k = `${f.line.po || f.line.orderedDate}|${f.line.product}`; groups.set(k, [...(groups.get(k) || []), f]); });
      let n = 0;
      for (const g of Array.from(groups.values())) {
        setBusy(`Splitting part arrivals (${++n} of ${groups.size})…`);
        const r = await fetch('/api/reorders', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stage', ids: g.map(f => f.line.id), stage: 'shipped', shipQtys: Object.fromEntries(g.map(f => [f.line.id, arrived(f)])) }) });
        if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(`${d?.error || 'An order could not be split'}. Some orders may already be updated: check again before retrying`); }
      }
      setBusy('Marking orders received…');
      const res = await fetch('/api/reorders', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stage', ids, stage: 'received' }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d?.error || 'The orders could not be updated'); }
      setDone(`✓ ${ids.length} order line${ids.length === 1 ? '' : 's'} (${units.toLocaleString()} pieces) marked received. You can undo any of them under "Recently received" below.`);
    } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong. Try again.'); }
    setBusy(''); setStockIn(null);
    onDone();
  }

  if (lines.length === 0 && !done) return null;
  const badge = { yes: ['Stock arrived', 'bg-emerald-100 text-emerald-800'], part: ['Only part', 'bg-amber-100 text-amber-800'], no: ['No increase found', 'bg-gray-100 text-gray-600'] } as const;

  return (
    <div className={`mb-3 bg-white border rounded-xl px-4 py-3 ${open ? 'border-violet-200' : 'border-gray-200'}`}>
      {done && <p className="mb-2 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-lg px-3 py-2">{done}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-gray-900 text-sm">🔎 No packing list?</span>
        <span className="text-xs text-gray-500 flex-1 min-w-[12rem]">Check Shopify for stock that was added after each shipped order, and mark those orders received.</span>
        <button type="button" disabled={!!busy} onClick={() => { if (!open) { setOpen(true); if (!stockIn) check(); } else setOpen(false); }} className="text-xs font-semibold text-violet-700">{open ? 'Close ▲' : `Check ${lines.length} shipped order line${lines.length === 1 ? '' : 's'} ▼`}</button>
      </div>
      {open && (
        <div className="mt-3">
          {error && <p role="alert" className="mb-2 bg-red-50 border border-red-200 text-red-800 text-sm rounded-lg px-3 py-2">{error} <button type="button" onClick={check} className="underline font-semibold">Try again</button></p>}
          {busy && !stockIn && <p role="status" className="text-sm text-gray-600">{busy}</p>}
          {stockIn && (
            <>
              <p className="text-sm text-gray-700 mb-2">
                Looked at stock added in Shopify over the last {days} days. <b className="text-emerald-700">{count('yes')}</b> look received, <b className="text-amber-700">{count('part')}</b> only in part, <b>{count('no')}</b> show no increase.
                <span className="block text-xs text-gray-500 mt-0.5">This is a best guess from stock counts, not proof of delivery: a count typed in for another reason looks the same. Untick anything that has not arrived, or type how many pieces arrived if you know the real number.</span>
              </p>
              <div className="flex flex-col gap-1 mb-3 max-h-[28rem] overflow-y-auto">
                {found.map(f => {
                  const on = isOn(f); const n = arrived(f);
                  return (
                    <div key={f.line.id} className={`flex flex-wrap items-center gap-x-3 gap-y-0.5 border rounded-lg px-3 py-2 text-sm ${on ? 'border-emerald-300 bg-emerald-50' : 'border-gray-200 bg-white'}`}>
                      <input type="checkbox" aria-label={`Receive ${f.line.product} ${f.line.variant}`} checked={on} disabled={n === 0} onChange={e => setOff(p => ({ ...p, [f.line.id]: !e.target.checked }))} className="h-4 w-4" />
                      <span className="font-semibold text-gray-900 flex-1 min-w-[12rem] break-words">{f.line.product}{f.line.variant ? ` · ${f.line.variant}` : ''}</span>
                      <span className="text-gray-600">{f.line.qty} ordered {fmt(f.line.orderedDate)}</span>
                      <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${badge[f.state][1]}`}>{badge[f.state][0]}{f.state === 'part' ? `: ${f.got} of ${f.line.qty}` : ''}</span>
                      <label className="text-xs text-gray-600 flex items-center gap-1.5">Arrived
                        <input type="number" min={0} max={f.line.qty} value={amt[f.line.id] ?? String(n)} onChange={e => { setAmt(p => ({ ...p, [f.line.id]: e.target.value })); setOff(p => ({ ...p, [f.line.id]: false })); }} className="w-20 border border-gray-300 rounded-md px-2 py-1 text-sm bg-white" />
                      </label>
                      {n > 0 && n < f.line.qty && <span className="w-full pl-7 text-xs text-amber-800">{on ? 'Receives' : 'Tick to receive'} these {n}. The other {f.line.qty - n} stay open as shipped.</span>}
                      {f.days.length > 0 && <span className="w-full pl-7 text-xs text-gray-500">Shopify: {f.days.join(', ')}</span>}
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" disabled={!!busy || ticked.length === 0} onClick={receive} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-semibold">Mark {ticked.length} ticked as received</button>
                <button type="button" disabled={!!busy} onClick={check} className="text-sm font-semibold text-gray-500 hover:text-gray-800">Check again</button>
                {busy && <span role="status" className="text-sm text-gray-600">{busy}</span>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
