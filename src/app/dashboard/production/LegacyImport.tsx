'use client';

import { useEffect, useMemo, useState } from 'react';
import { LEGACY_ORDERS, LEGACY_NO_QTY, matchLegacy, type LegacyStage, type InvLike } from '@/src/lib/legacyOrders';

// One-time, owner-only: bring the orders already placed with the factory (from
// the two old Google Sheets) into the board. Nothing is written until the
// owner has checked the list and pressed the button.
const SRC = { R: 'Reorder Plan', N: 'New Arrivals', O: 'ORLY ORDER tab', B: 'BFCM restock' } as const;
type RowStage = LegacyStage | 'need';
const STAGE_LABEL: Record<RowStage, string> = { need: 'Needs ordering', ordered: 'Factory queue', production: 'In production', shipped: 'Shipped' };

interface Edit { on?: boolean; qty?: string; stage?: RowStage; target?: string }

// Same line on the board and on the sheet, whatever the punctuation or the "[New]" tag.
const lineKey = (product: string, variant: string) => `${product.replace(/^\[New[^\]]*\]\s*/, '')}|${variant}`.toLowerCase().replace(/[^a-z0-9|]/g, '');

export default function LegacyImport({ inv, onDone, skipProduction, again, doneIdx, onBoard }: {
  inv: InvLike[]; onDone: (hidden: boolean, idx: number[]) => void; skipProduction?: boolean;
  /** Some lines were brought in before: the rest start unticked so nothing is added twice by accident. */
  again?: boolean; doneIdx?: number[]; onBoard?: { product: string; variant: string }[];
}) {
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState('');
  const [edits, setEdits] = useState<Record<number, Edit>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'check'>('all');
  // Lines removed from the list as duplicates. Remembered on this device until the orders are brought in.
  const [gone, setGone] = useState<number[]>([]);
  useEffect(() => { try { const v = JSON.parse(window.localStorage.getItem('pb_legacy_removed') || '[]'); if (Array.isArray(v)) setGone(v.filter(n => Number.isInteger(n))); } catch { /* none saved */ } }, []);
  const saveGone = (next: number[]) => { setGone(next); try { window.localStorage.setItem('pb_legacy_removed', JSON.stringify(next)); } catch { /* private mode */ } };

  // Every Shopify product + variant, as "Product | Variant", for matching by hand.
  const invNames = useMemo(() => Array.from(new Set(inv.map(i => `${i.product}${i.variant ? ` | ${i.variant}` : ''}`))).sort(), [inv]);
  const auto = useMemo(() => LEGACY_ORDERS.map(l => l.isNew ? null : matchLegacy(l, inv)), [inv]);
  const boxUnits = Math.max(0, Math.round(Number(box) || 0));

  const boardKeys = useMemo(() => new Set((onBoard || []).map(b => lineKey(b.product, b.variant))), [onBoard]);
  const rows = LEGACY_ORDERS.map((l, i) => {
    const e = edits[i] || {};
    const sheetName = `${l.family}${l.option ? ` · ${l.option}` : ''}`;
    const m = auto[i];
    const target = e.target ?? (m ? `${m.product}${m.variant ? ` | ${m.variant}` : ''}` : '');
    const known = !!target && invNames.includes(target);
    const defQty = l.boxes ? l.boxes * boxUnits : l.qty;
    const qty = e.qty !== undefined ? Math.max(0, Math.round(Number(e.qty) || 0)) : defQty;
    const on = e.on ?? !again;
    // What gets written: the Shopify name when matched, otherwise the sheet's own name.
    const [prod, variant] = known ? target.split(' | ') : [l.isNew ? `[New 新品] ${l.family}` : l.family, l.option];
    const needsCheck = on && (qty <= 0 || (!l.isNew && !known) || !!l.note);
    return { i, l, sheetName, target, known, qty, on, stage: (e.stage ?? l.stage) as RowStage, product: prod, variant: variant || '', needsCheck };
  }).filter(r => !gone.includes(r.i) && !(doneIdx || []).includes(r.i) && !boardKeys.has(lineKey(r.product, r.variant)) && !boardKeys.has(lineKey(r.l.family, r.l.option))).filter(r => !(skipProduction && r.l.stage !== 'ordered' && r.l.qty > 0)); // already moved into In production; box orders stay here until the box size is known
  const chosen = rows.filter(r => r.on && r.qty > 0);
  const units = chosen.reduce((s, r) => s + r.qty, 0);
  const unmatched = rows.filter(r => r.on && !r.l.isNew && !r.known).length;
  const noQty = rows.filter(r => r.on && r.qty <= 0).length;
  // Tick or untick every line currently shown (all lines, or only the ones to check).
  const setAll = (on: boolean) => setEdits(prev => { const next = { ...prev }; for (const r of shown) next[r.i] = { ...next[r.i], on }; return next; });
  const set = (i: number, e: Edit) => setEdits(prev => ({ ...prev, [i]: { ...prev[i], ...e } }));

  async function send(body: object, idx: number[] = []) {
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d?.error || 'That did not save. Try again.'); return; }
      onDone('hideLegacy' in body, idx);
      setEdits({});
    } catch { setError('That did not save. Check your connection and try again.'); }
    finally { setBusy(false); }
  }
  const run = () => {
    // "Needs ordering" lines are not orders yet. New styles go to Step 1 as new arrivals;
    // products already in Shopify are left out, since Step 1 suggests them from sales.
    const placed = chosen.filter(r => r.stage !== 'need');
    const needNew = chosen.filter(r => r.stage === 'need' && !r.known);
    const skipped = chosen.filter(r => r.stage === 'need' && r.known).length;
    if (!window.confirm(`Add ${placed.length} order lines (${placed.reduce((n, r) => n + r.qty, 0).toLocaleString()} units) to the board?${needNew.length ? ` ${needNew.length} lines go to Needs ordering as new arrivals.` : ''}${skipped ? ` ${skipped} lines marked Needs ordering are already in Shopify, so they are left for Step 1 to suggest.` : ''} This can only be done once.`)) return;
    send({ importLegacy: placed.map(r => ({ product: r.product, variant: r.variant, qty: r.qty, stage: r.stage })), needLegacy: needNew.map(r => ({ product: r.product, variant: r.variant, qty: r.qty })), legacyIdx: [...placed, ...needNew].map(r => r.i) }, [...placed, ...needNew].map(r => r.i));
  };

  if (rows.length === 0) return null;
  if (!open) {
    return (
      <div className="mb-4 bg-amber-50 border border-amber-200 rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3">
        <p className="flex-1 min-w-[240px] text-sm text-amber-900"><b>{again ? `${rows.length} lines from the old Google Sheets have not been brought in yet.` : 'Orders from the old Google Sheets are not on this board yet.'}</b> {again ? 'Open the list to carry on where you left off. Lines already on the board are not shown again, and the rest start unticked.' : `${rows.length} lines already placed with the factory are ready to check and bring in.`} Only you see this.</p>
        <button type="button" onClick={() => setOpen(true)} className="text-sm font-semibold px-3 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white">Review and bring in</button>
        <button type="button" disabled={busy} onClick={() => { if (window.confirm('Hide this list for good? Lines not brought in yet will not be offered again.')) send({ hideLegacy: true }); }} className="text-xs text-amber-800 underline">{again ? 'Done with this list' : 'Not needed'}</button>
      </div>
    );
  }

  const shown = filter === 'check' ? rows.filter(r => r.needsCheck) : rows;
  return (
    <section aria-label="Bring in orders from the old sheets" className="mb-5 bg-white border border-amber-300 rounded-2xl p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-[260px]">
          <h2 className="text-base font-bold text-gray-900">Bring in orders from the old sheets</h2>
          <p className="text-sm text-gray-600 mt-0.5">Each line is an order already placed with the factory. Untick anything that already arrived or should not come over, fix any quantity, then press the button. Lines matched to a Shopify product are subtracted from what the board suggests; unmatched lines still show in the factory steps but are not subtracted.</p>
        </div>
        <button type="button" onClick={() => setOpen(false)} className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-200 text-gray-700">Close</button>
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-3 text-sm">
        <label className="font-semibold text-gray-700">Units in 1 box
          <input type="number" min={1} value={box} onChange={e => setBox(e.target.value)} placeholder="?" className="ml-2 w-20 border border-gray-300 rounded-lg px-2 py-1.5 font-normal" />
        </label>
        <span className="text-gray-600"><b>{chosen.length}</b> lines · <b>{units.toLocaleString()}</b> units to bring in</span>
        {unmatched > 0 && <span className="text-amber-800 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-0.5">{unmatched} not matched to Shopify</span>}
        {noQty > 0 && <span className="text-red-700 bg-red-50 border border-red-200 rounded-full px-2.5 py-0.5">{noQty} with no quantity (will be skipped)</span>}
        <span className="ml-auto flex items-center gap-3">
          <button type="button" onClick={() => setAll(true)} className="font-semibold text-violet-700 hover:text-violet-900 underline">Select all</button>
          <button type="button" onClick={() => setAll(false)} className="font-semibold text-violet-700 hover:text-violet-900 underline">Deselect all</button>
          {gone.length > 0 && <span className="text-gray-600">{gone.length} removed · <button type="button" onClick={() => saveGone([])} className="font-semibold text-violet-700 hover:text-violet-900 underline">Put back</button></span>}
        </span>
        <label className="flex items-center gap-1.5 text-gray-600"><input type="checkbox" checked={filter === 'check'} onChange={e => setFilter(e.target.checked ? 'check' : 'all')} /> Show only lines to check</label>
      </div>

      <datalist id="legacy-inv">{invNames.map(n => <option key={n} value={n} />)}</datalist>
      <div className="mt-3 overflow-x-auto border border-gray-200 rounded-xl max-h-[60vh] overflow-y-auto">
        <table className="w-full text-sm min-w-[860px]">
          <thead className="bg-gray-50 text-left text-xs text-gray-600 sticky top-0">
            <tr><th className="px-2 py-2 w-8"><input type="checkbox" aria-label="Select or deselect all lines shown" checked={shown.length > 0 && shown.every(r => r.on)}
              ref={el => { if (el) el.indeterminate = shown.some(r => r.on) && !shown.every(r => r.on); }} onChange={e => setAll(e.target.checked)} /></th><th className="px-2 py-2">On the sheet</th><th className="px-2 py-2">Shopify product it counts against</th><th className="px-2 py-2 w-24">Units</th><th className="px-2 py-2 w-36">Goes to</th><th className="px-2 py-2">Note</th></tr>
          </thead>
          <tbody>
            {shown.map(r => (
              <tr key={r.i} className={`border-t border-gray-100 align-top ${r.on ? '' : 'opacity-40'}`}>
                <td className="px-2 py-1.5"><input type="checkbox" checked={r.on} onChange={e => set(r.i, { on: e.target.checked })} aria-label={`Include ${r.sheetName}`} /></td>
                <td className="px-2 py-1.5"><span className="font-semibold text-gray-900">{r.sheetName}</span><span className="block text-xs text-gray-500">{SRC[r.l.src]}{r.l.boxes ? ` · ${r.l.boxes} box` : ''}</span>
                  <button type="button" onClick={() => saveGone([...gone, r.i])} aria-label={`Remove ${r.sheetName} as a duplicate`} className="mt-0.5 text-xs font-semibold text-red-600 hover:text-red-800 underline">Remove (duplicate)</button></td>
                <td className="px-2 py-1.5">
                  {r.l.isNew ? <span className="text-xs text-violet-700 bg-violet-50 rounded-full px-2 py-0.5">New style, not in Shopify</span> : (
                    <>
                      <input list="legacy-inv" value={r.target} onChange={e => set(r.i, { target: e.target.value })} placeholder="Type to find the product" aria-label={`Shopify product for ${r.sheetName}`}
                        className={`w-full border rounded-lg px-2 py-1 text-sm ${r.known ? 'border-gray-200' : 'border-amber-400 bg-amber-50'}`} />
                      {!r.known && <span className="block text-xs text-amber-800 mt-0.5">Not matched. Pick the product, or leave it and it comes in under the sheet name.</span>}
                    </>
                  )}
                </td>
                <td className="px-2 py-1.5"><input type="number" min={0} value={edits[r.i]?.qty ?? (r.qty || '')} onChange={e => set(r.i, { qty: e.target.value })} aria-label={`Units for ${r.sheetName}`}
                  className={`w-20 border rounded-lg px-2 py-1 text-sm ${r.qty > 0 ? 'border-gray-200' : 'border-red-300 bg-red-50'}`} /></td>
                <td className="px-2 py-1.5">
                  <select value={r.stage} onChange={e => set(r.i, { stage: e.target.value as RowStage })} aria-label={`Step for ${r.sheetName}`} className="border border-gray-200 rounded-lg px-1.5 py-1 text-sm bg-white">
                    {(Object.keys(STAGE_LABEL) as RowStage[]).map(k => <option key={k} value={k}>{STAGE_LABEL[k]}</option>)}
                  </select>
                </td>
                <td className="px-2 py-1.5 text-xs text-gray-600">{r.l.note || ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-gray-500 mt-2">Left out because the sheets gave no quantity: {LEGACY_NO_QTY.join('; ')}. Add these by hand under New arrivals when you know the numbers. The Spring/Summer 2027 tab is not included.</p>
      {error && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mt-2">{error}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={run} disabled={busy || chosen.length === 0} className="text-sm font-bold px-4 py-2.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50">{busy ? 'Adding…' : `Bring in ${chosen.length} lines`}</button>
        <span className="text-xs text-gray-500">This can be done once. After that, change orders in the factory steps as usual.</span>
      </div>
    </section>
  );
}
