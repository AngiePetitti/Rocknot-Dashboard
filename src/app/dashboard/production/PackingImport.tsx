'use client';

import { useMemo, useState } from 'react';
import type { Line } from '@/src/components/production/RunCards';

// Bring in a packing list from the factory. The file is read on the server and
// lined up against the open orders; nothing changes until the person checks
// the matches here and presses one of the two buttons at the bottom.
interface ReadLine { name: string; qty: number; cartons: string; orderIds: string[]; sure: boolean; note: string }
interface ReadResult { date: string; tracking: string; carrier: string; cartons: number; statedTotal: number; lines: ReadLine[] }
interface Row extends ReadLine { target: string; on: boolean; picked: boolean }

const STAGE: Record<string, string> = { ordered: 'factory queue', production: 'in production', shipped: 'shipped' };
const plusDays = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

export default function PackingImport({ lines, factoryNames, clean, today, onDone }: {
  /** Open order lines that are past approval. */
  lines: Line[];
  /** What the factory calls each product, keyed by clean(product). */
  factoryNames: Record<string, string>;
  clean: (s: string) => string;
  today: string;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<File | null>(null);
  const [label, setLabel] = useState<File | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [read, setRead] = useState<ReadResult | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [tracking, setTracking] = useState('');
  const [carrier, setCarrier] = useState('');
  const [method, setMethod] = useState('fast_air');
  const [eta, setEta] = useState('');
  const [done, setDone] = useState('');

  const byId = useMemo(() => new Map(lines.map(l => [l.id, l])), [lines]);
  const sorted = useMemo(() => [...lines].sort((a, b) => a.product.localeCompare(b.product) || a.variant.localeCompare(b.variant) || a.orderedDate.localeCompare(b.orderedDate)), [lines]);
  const same = (a: Line, b: Line) => clean(a.product) === clean(b.product) && clean(a.variant) === clean(b.variant);

  // Share each packed quantity out over the order lines it fills: the chosen
  // line first, then any other open order for the same product and option
  // (oldest first). Anything beyond that is "more than was ordered".
  const plan = useMemo(() => {
    const left = new Map(lines.map(l => [l.id, l.qty]));
    const ship: Record<string, number> = {};
    const over: Record<string, number> = {};
    const notes = rows.map(r => {
      const target = byId.get(r.target);
      if (!r.on || !target) return null;
      const others = lines.filter(l => l.id !== target.id && same(l, target)).sort((a, b) => a.orderedDate.localeCompare(b.orderedDate));
      let rest = r.qty;
      for (const l of [target, ...others]) {
        const take = Math.min(rest, left.get(l.id) || 0);
        if (take <= 0) continue;
        ship[l.id] = (ship[l.id] || 0) + take;
        left.set(l.id, (left.get(l.id) || 0) - take);
        rest -= take;
      }
      if (rest > 0) over[target.id] = (over[target.id] || 0) + rest;
      const ordered = [target, ...others].reduce((s, l) => s + l.qty, 0);
      const stillOpen = [target, ...others].reduce((s, l) => s + (left.get(l.id) || 0), 0);
      if (rest > 0) return { tone: 'amber', text: `${rest} more than was ordered (${ordered}). The order is raised to match.` };
      if (stillOpen > 0) return { tone: 'blue', text: `Part of the order: ${r.qty} of ${ordered}. The other ${stillOpen} stay open.` };
      return { tone: 'green', text: 'Fills the order.' };
    });
    return { ship, over, notes };
  }, [rows, lines, byId]); // eslint-disable-line react-hooks/exhaustive-deps

  const matched = rows.filter(r => r.on && byId.has(r.target));
  const pieces = matched.reduce((s, r) => s + r.qty, 0);
  const total = rows.reduce((s, r) => s + r.qty, 0);
  const unmatched = rows.filter(r => !byId.has(r.target));
  const unsure = matched.filter(r => !r.sure && !r.picked).length;

  async function readFiles() {
    if (!list) { setError('Choose the packing list file first.'); return; }
    setError(''); setDone(''); setBusy('Reading the packing list. This takes about a minute…');
    try {
      const fd = new FormData();
      fd.append('list', list);
      if (label) fd.append('label', label);
      fd.append('hints', JSON.stringify(Object.fromEntries(lines.filter(l => factoryNames[clean(l.product)]).map(l => [l.product, factoryNames[clean(l.product)]]))));
      const res = await fetch('/api/production/packing', { method: 'POST', body: fd });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d?.ok) throw new Error(d?.error || 'The packing list could not be read. Try again.');
      const r = d as ReadResult;
      setRead(r);
      setRows(r.lines.map(l => ({ ...l, target: l.orderIds[0] || '', on: l.orderIds.length > 0, picked: false })));
      setTracking(r.tracking || ''); setCarrier(r.carrier || '');
      const guess = r.date ? plusDays(r.date, 7) : '';
      setEta(guess && guess >= today ? guess : today);
    } catch (e) { setError(e instanceof Error ? e.message : 'The packing list could not be read. Try again.'); }
    setBusy('');
  }

  async function patch(body: Record<string, unknown>) {
    const res = await fetch('/api/reorders', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stage', ...body }) });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d?.error || 'An order could not be updated'); }
  }

  async function apply(receive: boolean) {
    const { ship, over } = plan;
    const ids = Object.keys(ship).filter(id => ship[id] > 0);
    if (ids.length === 0) { setError('Tick at least one matched line first.'); return; }
    const what = receive ? 'received' : 'shipped';
    if (!window.confirm(`Mark ${pieces.toLocaleString()} pieces on ${ids.length} order line${ids.length === 1 ? '' : 's'} as ${what}?`)) return;
    setError('');
    const shipping = [carrier.trim(), tracking.trim()].filter(Boolean).join(' ') + (read?.date ? `${carrier || tracking ? ' · ' : ''}packing list ${read.date}` : '');
    const fields = { shipping, shipMethod: method, ...(receive ? {} : { eta }) };
    try {
      // 1. Where the factory sent more than was ordered, the order is raised first.
      const overIds = Object.keys(over);
      if (overIds.length > 0) {
        setBusy('Updating quantities…');
        await patch({ ids: overIds, qtys: Object.fromEntries(overIds.map(id => [id, (byId.get(id)?.qty || 0) + over[id]])) });
      }
      // 2. Orders that ship in full go in one step; an order that ships in
      //    part is split on the server, one order at a time.
      const whole = (id: string) => ship[id] >= (byId.get(id)?.qty || 0);
      const runKey = (l: Line) => `${l.po || l.orderedDate}|${clean(l.product)}|${l.stage || 'ordered'}`;
      const groups = new Map<string, string[]>();
      ids.forEach(id => { const l = byId.get(id); if (!l) return; const k = runKey(l); groups.set(k, [...(groups.get(k) || []), id]); });
      const partGroups = Array.from(groups.values()).filter(g => g.some(id => !whole(id)));
      const wholeIds = Array.from(groups.values()).filter(g => g.every(whole)).flat();
      if (wholeIds.length > 0) {
        setBusy('Marking orders shipped…');
        await patch({ ids: wholeIds, stage: 'shipped', ...fields });
      }
      for (let i = 0; i < partGroups.length; i++) {
        setBusy(`Splitting part shipments (${i + 1} of ${partGroups.length})…`);
        await patch({ ids: partGroups[i], stage: 'shipped', shipQtys: Object.fromEntries(partGroups[i].map(id => [id, ship[id] + (over[id] || 0)])), ...fields });
      }
      if (receive) {
        setBusy('Marking orders received…');
        await patch({ ids, stage: 'received' });
      }
      // 3. Remember the factory's wording for next time.
      const names = matched.map(r => { const l = byId.get(r.target)!; return { name: r.name, product: l.product, variant: l.variant }; });
      fetch('/api/production/packing', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ names }) }).catch(() => {});
      setDone(`✓ ${pieces.toLocaleString()} pieces on ${ids.length} order line${ids.length === 1 ? '' : 's'} marked ${what}${tracking ? ` with tracking ${carrier ? carrier + ' ' : ''}${tracking}` : ''}.${unmatched.length ? ` ${unmatched.length} item${unmatched.length === 1 ? ' was' : 's were'} not on the board and left alone.` : ''}`);
      setRead(null); setRows([]); setList(null); setLabel(null);
    } catch (e) {
      setError(`${e instanceof Error ? e.message : 'Something went wrong'}. Some orders may already be updated: check the cards below before trying again.`);
    }
    setBusy('');
    onDone();
  }

  const setRow = (i: number, p: Partial<Row>) => setRows(prev => prev.map((r, j) => j === i ? { ...r, ...p } : r));
  const tone: Record<string, string> = { green: 'text-emerald-700', blue: 'text-blue-700', amber: 'text-amber-700' };
  const input = 'border border-gray-300 rounded-lg px-2 py-1.5 text-sm bg-white';

  if (!open) return (
    <div className="mb-3">
      {done && <p className="mb-2 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-xl px-4 py-2.5">{done}</p>}
      <button type="button" onClick={() => { setOpen(true); setDone(''); }} className="w-full text-left bg-white border border-gray-200 hover:border-violet-300 rounded-xl px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold text-gray-900 text-sm">📦 Got a packing list from the factory?</span>
        <span className="text-xs text-gray-500 flex-1 min-w-[12rem]">Upload it and the board matches it to your open orders, adds the tracking number, and marks them shipped or received.</span>
        <span className="text-xs font-semibold text-violet-700">Bring it in ▼</span>
      </button>
    </div>
  );

  return (
    <div className="mb-4 bg-white border border-violet-200 rounded-2xl px-4 py-4">
      <div className="flex items-start gap-3 mb-3">
        <div className="flex-1">
          <h3 className="font-semibold text-gray-900">📦 Bring in a packing list</h3>
          <p className="text-xs text-gray-500 mt-0.5">Nothing changes until you check the matches and press a button at the bottom.</p>
        </div>
        <button type="button" disabled={!!busy} onClick={() => { setOpen(false); setRead(null); setRows([]); setError(''); }} className="text-xs font-semibold text-gray-500 hover:text-gray-800">Close ▲</button>
      </div>

      {done && <p className="mb-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm rounded-xl px-4 py-2.5">{done}</p>}
      {error && <p role="alert" className="mb-3 bg-red-50 border border-red-200 text-red-800 text-sm rounded-xl px-4 py-2.5">{error}</p>}

      {!read && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm text-gray-700">
            <span className="block font-semibold mb-1">1. Packing list (PDF or photo)</span>
            <input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" disabled={!!busy} onChange={e => setList(e.target.files?.[0] || null)} className="block w-full text-sm" />
          </label>
          <label className="text-sm text-gray-700">
            <span className="block font-semibold mb-1">2. DHL label file, if you have it (optional)</span>
            <input type="file" accept="application/pdf,image/png,image/jpeg,image/webp" disabled={!!busy} onChange={e => setLabel(e.target.files?.[0] || null)} className="block w-full text-sm" />
            <span className="block text-xs text-gray-500 mt-1">Used only for the tracking number. You can also type it in the next step.</span>
          </label>
          <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
            <button type="button" disabled={!!busy || !list} onClick={readFiles} className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-sm font-semibold">Read packing list</button>
            {busy && <span className="text-sm text-gray-600" role="status">{busy}</span>}
          </div>
        </div>
      )}

      {read && (
        <>
          <div className="bg-gray-50 border border-gray-200 rounded-xl px-3 py-2.5 mb-3 text-sm text-gray-700 flex flex-wrap gap-x-5 gap-y-1">
            <span>Packing list date: <b>{read.date || 'not shown'}</b></span>
            <span>Cartons: <b>{read.cartons || '?'}</b></span>
            <span>Pieces read: <b>{total.toLocaleString()}</b></span>
            {read.statedTotal > 0 && (read.statedTotal === read.lines.reduce((s, l) => s + l.qty, 0)
              ? <span className="text-emerald-700">✓ Same as the total printed on the list ({read.statedTotal.toLocaleString()})</span>
              : <span className="text-amber-700 font-semibold">⚠ The list prints a total of {read.statedTotal.toLocaleString()}, so check the quantities below.</span>)}
          </div>

          <div className="grid gap-3 sm:grid-cols-4 mb-3">
            <label className="text-xs font-semibold text-gray-700">Carrier
              <input value={carrier} onChange={e => setCarrier(e.target.value)} placeholder="DHL" className={`${input} mt-1 block w-full font-normal`} />
            </label>
            <label className="text-xs font-semibold text-gray-700">Tracking number
              <input value={tracking} onChange={e => setTracking(e.target.value)} placeholder="Type it if it is missing" className={`${input} mt-1 block w-full font-normal`} />
            </label>
            <label className="text-xs font-semibold text-gray-700">How it shipped
              <select value={method} onChange={e => setMethod(e.target.value)} className={`${input} mt-1 block w-full font-normal`}>
                <option value="fast_air">Fastest air</option><option value="slow_air">Slow air</option><option value="boat">By boat</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-gray-700">Expected arrival (if still on the way)
              <input type="date" value={eta} onChange={e => setEta(e.target.value)} className={`${input} mt-1 block w-full font-normal`} />
            </label>
          </div>

          <p className="text-sm text-gray-700 mb-2">
            <b>{matched.length}</b> of {rows.length} items matched to an open order ({pieces.toLocaleString()} pieces).
            {unsure > 0 && <span className="text-amber-700"> {unsure} marked <b>Check</b>: the factory&apos;s name is different from yours, so make sure it is the right product.</span>}
          </p>

          <div className="flex flex-col gap-1.5 mb-3">
            {rows.map((r, i) => {
              const note = plan.notes[i];
              const has = byId.has(r.target);
              return (
                <div key={i} className={`border rounded-lg px-3 py-2 grid gap-x-3 gap-y-1.5 sm:grid-cols-[auto_minmax(0,1fr)_5.5rem_minmax(0,1.4fr)] items-center ${!has ? 'border-gray-200 bg-gray-50' : !r.sure && !r.picked ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
                  <input type="checkbox" aria-label={`Include ${r.name}`} checked={r.on && has} disabled={!has} onChange={e => setRow(i, { on: e.target.checked })} className="h-4 w-4" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-gray-900 break-words">{r.name}</p>
                    <p className="text-xs text-gray-500 break-words">{r.cartons}{r.note ? ` · ${r.note}` : ''}</p>
                  </div>
                  <label className="text-xs text-gray-500">Pieces
                    <input type="number" min={0} value={r.qty} onChange={e => setRow(i, { qty: Math.max(0, Math.round(Number(e.target.value) || 0)) })} className={`${input} block w-full`} />
                  </label>
                  <div className="min-w-0">
                    <select aria-label={`Order for ${r.name}`} value={r.target} onChange={e => setRow(i, { target: e.target.value, on: !!e.target.value, picked: true })} className={`${input} block w-full`}>
                      <option value="">Not on the board (leave alone)</option>
                      {sorted.map(l => <option key={l.id} value={l.id}>{l.product}{l.variant ? ` · ${l.variant}` : ''} · {l.qty} ordered {l.orderedDate} ({STAGE[l.stage || 'ordered'] || l.stage})</option>)}
                    </select>
                    {has && !r.sure && !r.picked && <p className="text-xs font-semibold text-amber-700 mt-1">Check: is this the right product?</p>}
                    {note && <p className={`text-xs mt-1 ${tone[note.tone]}`}>{note.text}</p>}
                    {!has && <p className="text-xs text-gray-500 mt-1">No open order found. Pick one if it is there under another name.</p>}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" disabled={!!busy || matched.length === 0} onClick={() => apply(false)} className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-sm font-semibold">Mark as shipped (on the way)</button>
            <button type="button" disabled={!!busy || matched.length === 0} onClick={() => apply(true)} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-semibold">Mark as received</button>
            <button type="button" disabled={!!busy} onClick={() => { setRead(null); setRows([]); setError(''); }} className="text-sm font-semibold text-gray-500 hover:text-gray-800">Start over</button>
            {busy && <span className="text-sm text-gray-600" role="status">{busy}</span>}
          </div>
          <p className="text-xs text-gray-400 mt-2">Marking an order received closes it on this board. Stock counts still come from Shopify, so receive the shipment there as usual.</p>
        </>
      )}
    </div>
  );
}
