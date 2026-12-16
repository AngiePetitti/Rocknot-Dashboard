'use client';

import { useEffect, useMemo, useState } from 'react';
import Card from '@/src/components/ui/Card';
import { cachedJson } from '@/src/lib/clientCache';
import { formatCurrency } from '@/src/lib/utils';
import MonthlyHistoryChart, { type MonthPoint } from '@/src/components/charts/MonthlyHistoryChart';

/**
 * Month-by-month history for long ranges (3 months and up): revenue, ad
 * spend, MER and new-customer CAC per calendar month. Full months inside the
 * range plus the current month to date; a leading partial month is skipped
 * and said so.
 */
export function monthsInRange(from: string, to: string): Array<{ key: string; from: string; to: string; partial: boolean }> {
  const out: Array<{ key: string; from: string; to: string; partial: boolean }> = [];
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  let y = fy, m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    const first = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const last = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    const isCurrent = y === ty && m === tm;
    const startsInside = first >= from;
    if (startsInside) out.push({ key: first.slice(0, 7), from: first, to: isCurrent && to < last ? to : last, partial: isCurrent && to < last });
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

const shiftYear = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`.replace(/-02-29$/, '-02-28');
// The same date one calendar month earlier, clamped to that month's length
// (Mar 31 -> Feb 28/29; Dec 5 -> Nov 5).
const shiftMonth = (d: string) => {
  const [y, m, day] = d.split('-').map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(py, pm, 0).getDate();
  return `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
};

export default function MonthlyHistory({ from, to, targetMer, targetCac, targetFullyLoadedMer, defaultYoY }: { from: string; to: string; targetMer?: number; targetCac?: number; targetFullyLoadedMer?: number; defaultYoY?: boolean }) {
  const months = useMemo(() => monthsInRange(from, to), [from, to]);
  const [rows, setRows] = useState<Record<string, MonthPoint>>({});
  // Comparison: same month last YEAR, or the previous MONTH (same day span
  // when the current month is partial). Remembered per browser.
  type Cmp = 'off' | 'year' | 'month';
  const [cmp, setCmp] = useState<Cmp>(() => {
    try {
      const v = localStorage.getItem('monthly_history_cmp');
      if (v === 'off' || v === 'year' || v === 'month') return v;
      const legacy = localStorage.getItem('monthly_history_yoy');
      if (legacy) return legacy === '1' ? 'year' : 'off';
    } catch { /* ignore */ }
    return defaultYoY ? 'year' : 'off';
  });
  const setCompare = (mode: Cmp) => setCmp(prev => {
    const n = prev === mode ? 'off' : mode;
    try { localStorage.setItem('monthly_history_cmp', n); } catch { /* ignore */ }
    return n;
  });
  const yoy = cmp !== 'off';
  const shiftFor = cmp === 'month' ? shiftMonth : shiftYear;
  const [lyRows, setLyRows] = useState<Record<string, NonNullable<MonthPoint['ly']>>>({});
  // Last year's sheet gives one marketing total per month; other = total − that month's ad spend.
  const [lyOther, setLyOther] = useState<Record<string, { other: number; total: number }>>({});
  useEffect(() => {
    setLyRows({}); setLyOther({});
    if (!yoy) return;
    months.forEach(mo => {
      const f = shiftFor(mo.from), t = shiftFor(mo.to);
      cachedJson<{ metrics?: Record<string, number | undefined> }>(`/api/windsor?tf=custom&date_from=${f}&date_to=${t}`, d => {
        const m = d?.metrics; if (!m) return;
        const spend = m.totalAdSpend ?? 0; const newC = m.newCustomers ?? 0;
        setLyRows(prev => ({ ...prev, [mo.key]: { revenue: m.totalRevenue ?? 0, adSpend: spend, mer: m.mer ?? null, ncac: newC > 0 && spend > 0 ? spend / newC : null, newCustomers: newC } }));
      }, () => {});
      fetch(`/api/expenses?tf=custom&date_from=${f}&date_to=${t}`, { cache: 'no-store' })
        .then(async r => (r.ok ? r.json() : null))
        .then(d => { if (d && !d.error && d.range) setLyOther(prev => ({ ...prev, [mo.key]: { other: Number(d.range.nonAdMarketing) || 0, total: Number(d.range.priorYearTotalMarketing) || 0 } })); })
        .catch(() => {});
    });
  }, [cmp, months]); // eslint-disable-line react-hooks/exhaustive-deps
  const [failed, setFailed] = useState(0);
  // Other marketing per month from the budgeting sheet (admin-only endpoint;
  // when it is not available the fully loaded panel simply does not show).
  // other = non-ad marketing; fee = the agency management fee, which is paid
  // marketing (in paid MER and new-customer CAC with the ad spend).
  const [other, setOther] = useState<Record<string, { other: number; fee: number }>>({});
  const [otherOk, setOtherOk] = useState(false);
  useEffect(() => {
    setRows({}); setFailed(0); setOther({}); setOtherOk(false);
    months.forEach(mo => {
      fetch(`/api/expenses?tf=custom&date_from=${mo.from}&date_to=${mo.to}`, { cache: 'no-store' })
        .then(async r => (r.ok ? r.json() : null))
        .then(d => { if (d && !d.error && d.range) { setOther(prev => ({ ...prev, [mo.key]: { other: Number(d.range.nonAdMarketing) || 0, fee: Number(d.range.managementFee) || 0 } })); setOtherOk(true); } })
        .catch(() => {});
      cachedJson<{ metrics?: Record<string, number | undefined> }>(`/api/windsor?tf=custom&date_from=${mo.from}&date_to=${mo.to}`, d => {
        const m = d?.metrics; if (!m) return;
        const spend = m.totalAdSpend ?? 0; const newC = m.newCustomers ?? 0;
        const label = new Date(`${mo.from}T12:00:00`).toLocaleDateString('en-US', { month: 'short' }) + (mo.partial ? ' MTD' : '');
        setRows(prev => ({ ...prev, [mo.key]: { month: mo.key, label, partial: mo.partial, revenue: m.totalRevenue ?? 0, adSpend: spend, mer: m.mer ?? null, ncac: newC > 0 && spend > 0 ? spend / newC : null, newCustomers: newC } }));
      }, () => setFailed(f => f + 1));
    });
  }, [months]);

  if (months.length < 1) return null;
  const data = (months.map(mo => rows[mo.key]).filter(Boolean) as MonthPoint[]).map(d => {
    const rec = other[d.month];
    const o = rec ? rec.other : undefined;
    const fee = rec?.fee ?? 0;
    const paidSpend = d.adSpend + fee;
    const merSales = d.mer != null ? d.mer * d.adSpend : 0;
    // Paid MER and new-customer CAC carry the month's management fee with the ad spend.
    const mer = fee > 0 && merSales > 0 ? merSales / paidSpend : d.mer;
    const ncac = fee > 0 && d.newCustomers > 0 ? paidSpend / d.newCustomers : d.ncac;
    const fl = o != null && d.newCustomers > 0 ? (paidSpend + o) / d.newCustomers : null;
    const flMer = o != null && paidSpend + o > 0 && merSales > 0 ? merSales / (paidSpend + o) : null;
    const ly = yoy ? lyRows[d.month] ?? null : null;
    const lyRec = lyOther[d.month];
    const lyO = lyRec ? (lyRec.other > 0 ? lyRec.other : lyRec.total > 0 ? Math.max(0, lyRec.total - (ly?.adSpend ?? 0)) : null) : null;
    const lyFl = ly && lyO != null && (ly.newCustomers ?? 0) > 0 ? ((ly.adSpend ?? 0) + lyO) / (ly.newCustomers ?? 1) : null;
    const lyMerSales = ly && ly.mer != null ? ly.mer * (ly.adSpend ?? 0) : 0;
    const lyFlMer = ly && lyO != null && (ly.adSpend ?? 0) + lyO > 0 && lyMerSales > 0 ? lyMerSales / ((ly.adSpend ?? 0) + lyO) : null;
    return { ...d, mer, ncac, managementFee: fee, otherMarketing: o ?? null, flCac: fl, flMer, ly: ly ? { ...ly, flCac: lyFl, flMer: lyFlMer } : null };
  });
  const loading = data.length + failed < months.length;
  const skippedStart = from.slice(8) !== '01';
  const totals = data.reduce((s, d) => ({ revenue: s.revenue + d.revenue, spend: s.spend + d.adSpend, fee: s.fee + d.managementFee, newC: s.newC + d.newCustomers }), { revenue: 0, spend: 0, fee: 0, newC: 0 });
  const paidTotal = totals.spend + totals.fee;
  return (
    <Card accentColor="#c4b5fd" className="mb-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div>
          <h2 className="text-sm font-bold text-gray-700">{months.length === 1 ? (months[0].partial ? 'This month so far' : 'Last month') : 'Month by month'}</h2>
          <p className="text-xs text-gray-400">
            {data.length ? `${data[0].label} – ${data[data.length - 1].label}` : 'Loading…'}{skippedStart ? ` · the range starts on ${from}, so the first partial month is left out` : ''}{loading ? ' · loading…' : ''}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {!loading && data.length > 0 && (
            <p className="text-xs text-gray-500 tabular-nums">
              {formatCurrency(totals.revenue)} revenue · {formatCurrency(totals.spend)} ad spend{totals.fee > 0 ? ` + ${formatCurrency(totals.fee)} fee` : ''} · MER {paidTotal > 0 ? `${(data.reduce((s, d) => s + (d.mer ?? 0) * (d.adSpend + d.managementFee), 0) / paidTotal).toFixed(2)}x` : '—'}{totals.newC > 0 ? ` · CAC $${Math.round(paidTotal / totals.newC)}` : ''}
            </p>
          )}
          <span className="flex items-center gap-1.5">
            <button type="button" onClick={() => setCompare('year')} className={`text-[11px] font-semibold px-2.5 py-1 rounded-lg border ${cmp === 'year' ? 'bg-violet-50 text-violet-700 border-violet-200' : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'}`}>{cmp === 'year' ? '✓ vs last year' : 'vs last year'}</button>
            <button type="button" onClick={() => setCompare('month')} className={`text-[11px] font-semibold px-2.5 py-1 rounded-lg border ${cmp === 'month' ? 'bg-violet-50 text-violet-700 border-violet-200' : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'}`}>{cmp === 'month' ? '✓ vs last month' : 'vs last month'}</button>
          </span>
        </div>
      </div>
      {data.length === 0 ? <p className="text-xs text-gray-400 py-8 text-center">Loading month-by-month history…</p> : <MonthlyHistoryChart data={data} targetMer={targetMer} targetCac={targetCac} targetFullyLoadedMer={targetFullyLoadedMer} showFullyLoaded={otherOk} compareYoY={yoy} compareLabel={cmp === 'month' ? 'Last month' : 'Last year'} />}
      <p className="text-[11px] text-gray-400 mt-3">Each month on the Overview&apos;s own basis: revenue is total sales, MER uses this dashboard&apos;s MER basis, new-customer CAC is ad spend{totals.fee > 0 ? ' plus the agency management fee' : ''} ÷ Shopify first-time buyers{otherOk ? `; fully loaded MER and CAC add the month's other marketing from the budgeting sheet (${totals.fee > 0 ? '' : 'agency, '}content, email/SMS, tools, photoshoots, SEO). For last year the sheet holds one marketing total per month, so other marketing is that total minus the ad spend` : ''}. The current month is month to date.{yoy ? ` Grey bars are ${cmp === 'month' ? 'the previous month (same day span for the current month)' : 'the same calendar month last year (same days for the current month)'}; the line under each chart shows the change.` : ''}</p>
    </Card>
  );
}
