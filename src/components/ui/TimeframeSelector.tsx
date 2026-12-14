'use client';

import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { useState, useRef, useEffect } from 'react';
import { TIMEFRAMES } from '@/src/lib/utils';
import { useClient } from '@/src/components/ClientProvider';
import { parseCompareMode, customCompareRange, compareLabel, type CompareMode } from '@/src/lib/timeframes';

export default function TimeframeSelector() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Kailee P only: whole-month quick pick, an empty "To" so both dates are
  // deliberate, and the day count. Other clients keep the original panel.
  const monthPick = useClient().id === 'kaileep';
  // Kailee P only (Airin's ask): compare to last year matched by weekday, or
  // to any range she picks.
  const compareExtras = monthPick;
  const current = searchParams.get('tf') || '30d';
  const dateFrom = searchParams.get('date_from') || '';
  const dateTo = searchParams.get('date_to') || '';
  const compareOn = searchParams.get('compare') === 'true';
  const compareTo: CompareMode = parseCompareMode(searchParams.get('compare_to'));
  const customCompare = customCompareRange(compareTo);
  const compareIsCustom = customCompare !== null;

  const [showCustom, setShowCustom] = useState(current === 'custom');
  // "To" starts empty on purpose: defaulting it to today meant picking a
  // "From" in a past month and tapping Apply silently asked for a range
  // running up to today (a year of data for "last November").
  const [from, setFrom] = useState(dateFrom || '');
  const [to, setTo] = useState(dateTo || (monthPick ? '' : getTodayStr()));
  const [month, setMonth] = useState(dateFrom && dateTo && dateFrom.slice(0, 7) === dateTo.slice(0, 7) ? dateFrom.slice(0, 7) : '');
  const [compare, setCompare] = useState(compareOn);
  const [showCompareCustom, setShowCompareCustom] = useState(false);
  const [cmpFrom, setCmpFrom] = useState(customCompare?.from || '');
  const [cmpTo, setCmpTo] = useState(customCompare?.to || '');
  const panelRef = useRef<HTMLDivElement>(null);

  function getTodayStr() {
    return new Date().toISOString().split('T')[0];
  }

  function handlePreset(value: string) {
    setShowCustom(false);
    const params = new URLSearchParams(searchParams.toString());
    params.set('tf', value);
    params.delete('date_from');
    params.delete('date_to');
    // keep compare setting
    if (compare) params.set('compare', 'true');
    else params.delete('compare');
    router.push(`${pathname}?${params.toString()}`);
  }

  function applyRange(f: string, t: string) {
    if (!f || !t) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tf', 'custom');
    params.set('date_from', f);
    params.set('date_to', t);
    if (compare) params.set('compare', 'true');
    else params.delete('compare');
    router.push(`${pathname}?${params.toString()}`);
  }

  function handleCustomApply() { applyRange(from, to); }

  // Whole-month quick pick ("last November"): first to last day, capped at today.
  function handleMonthPick(ym: string) {
    setMonth(ym);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const [y, m] = ym.split('-').map(Number);
    const first = `${ym}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    let last = `${ym}-${String(lastDay).padStart(2, '0')}`;
    const today = getTodayStr();
    if (last > today) last = today;
    setFrom(first); setTo(last);
    applyRange(first, last);
  }

  const rangeDays = from && to && to >= from ? Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000) + 1 : 0;

  function handleCompareToggle(val: boolean) {
    setCompare(val);
    if (current === 'custom' && from && to) return; // apply on submit
    const params = new URLSearchParams(searchParams.toString());
    if (val) params.set('compare', 'true');
    else params.delete('compare');
    router.push(`${pathname}?${params.toString()}`);
  }

  // Comparison basis: the period right before, the same dates last month, or
  // the same dates last year. Turning a basis on also turns compare on.
  function handleCompareTo(mode: CompareMode) {
    setCompare(true);
    setShowCompareCustom(false);
    const params = new URLSearchParams(searchParams.toString());
    params.set('compare', 'true');
    if (mode === 'prior') params.delete('compare_to'); else params.set('compare_to', mode);
    router.push(`${pathname}?${params.toString()}`);
  }

  // Custom comparison range: picked in its own small panel, applied as
  // compare_to=custom:from:to so every API that forwards compare_to gets it.
  function handleCompareCustomApply() {
    if (!cmpFrom || !cmpTo || cmpTo < cmpFrom) return;
    handleCompareTo(`custom:${cmpFrom}:${cmpTo}`);
  }

  // Calculate what the prior period label would be
  function priorPeriodLabel(): string {
    if (current === 'custom' && from && to) {
      const days = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000) + 1;
      const priorTo = new Date(new Date(from).getTime() - 86400000).toISOString().split('T')[0];
      const priorFrom = new Date(new Date(from).getTime() - days * 86400000).toISOString().split('T')[0];
      return `${priorFrom} → ${priorTo}`;
    }
    const labels: Record<string, string> = {
      today: 'Yesterday',
      yesterday: '2 days ago',
      '7d': 'Prior 7 days',
      '14d': 'Prior 14 days',
      '30d': 'Prior 30 days',
      mtd: 'Same days last month',
      last_month: 'Month before',
      '3m': 'Prior 3 months',
      '6m': 'Prior 6 months',
      ytd: 'Prior year',
    };
    return labels[current] || 'Prior period';
  }

  return (
    <div className="flex flex-col gap-2 items-start w-full">
      <div className="flex flex-wrap gap-1.5 items-center">
        {TIMEFRAMES.map(tf => (
          <button
            key={tf.value}
            onClick={() => handlePreset(tf.value)}
            className={`px-2.5 py-1 sm:px-3 sm:py-1.5 rounded-lg text-[11px] sm:text-xs font-semibold transition-all ${
              current === tf.value && !showCustom
                ? 'bg-violet-400 text-white shadow-sm'
                : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
            }`}
          >
            <span className="sm:hidden">{tf.shortLabel}</span>
            <span className="hidden sm:inline">{tf.label}</span>
          </button>
        ))}
        <button
          onClick={() => setShowCustom(v => !v)}
          className={`px-2.5 py-1 sm:px-3 sm:py-1.5 rounded-lg text-[11px] sm:text-xs font-semibold transition-all ${
            current === 'custom' || showCustom
              ? 'bg-violet-400 text-white shadow-sm'
              : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
          }`}
        >
          Custom
        </button>
      </div>

      {/* Compare toggle + basis — one row on desktop, two on phones */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-0.5">
        <label className="flex items-center gap-1.5 cursor-pointer select-none">
          <div
            onClick={() => handleCompareToggle(!compare)}
            className={`w-8 h-4 rounded-full transition-colors relative cursor-pointer ${compare ? 'bg-violet-400' : 'bg-gray-200'}`}
          >
            <div className={`absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-transform ${compare ? 'translate-x-4' : 'translate-x-0.5'}`} />
          </div>
          <span className="text-xs text-gray-500 font-medium whitespace-nowrap">
            Compare to {compareTo === 'prior' ? priorPeriodLabel().toLowerCase() : compareTo === 'month' ? 'last month' : compareTo === 'year' ? 'last year' : compareLabel(compareTo)}
          </span>
        </label>
        <div className="inline-flex items-center rounded-lg bg-gray-100 p-0.5">
          {([
            ['prior', 'Prior period', 'Prior'],
            ['month', 'Month over month', 'MoM'],
            ['year', 'Year over year', 'YoY'],
            ...(compareExtras ? [['year_dow', 'Last year, same weekdays', 'YoY wkday']] as const : []),
          ] as ReadonlyArray<readonly [CompareMode, string, string]>).map(([mode, label, short]) => (
            <button key={mode} type="button" onClick={() => handleCompareTo(mode)} title={label}
              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap transition-colors ${compare && compareTo === mode ? 'bg-white text-violet-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              <span className="sm:hidden">{short}</span>
              <span className="hidden sm:inline">{label}</span>
            </button>
          ))}
          {compareExtras && (
            <button type="button" onClick={() => setShowCompareCustom(v => !v)} title="Compare to a range you pick"
              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold whitespace-nowrap transition-colors ${(compare && compareIsCustom) || showCompareCustom ? 'bg-white text-violet-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              Custom
            </button>
          )}
        </div>
      </div>

      {/* Custom comparison range panel (Kailee P) */}
      {compareExtras && showCompareCustom && (
        <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2 sm:gap-3 bg-white border border-gray-200 rounded-xl p-3 shadow-md w-full sm:w-auto">
          <span className="text-xs text-gray-500 font-medium sm:pb-2">Compare to</span>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400 font-medium">From</label>
            <input
              type="date"
              value={cmpFrom}
              max={cmpTo || getTodayStr()}
              onChange={e => setCmpFrom(e.target.value)}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400 font-medium">To</label>
            <input
              type="date"
              value={cmpTo}
              min={cmpFrom}
              max={getTodayStr()}
              onChange={e => setCmpTo(e.target.value)}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
          </div>
          <button
            onClick={handleCompareCustomApply}
            disabled={!cmpFrom || !cmpTo || cmpTo < cmpFrom}
            className="px-4 py-1.5 bg-violet-400 text-white text-xs font-semibold rounded-lg hover:bg-violet-500 disabled:opacity-40 transition-colors"
          >
            Apply
          </button>
        </div>
      )}

      {/* Custom date range panel */}
      {showCustom && (
        <div ref={panelRef} className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2 sm:gap-3 bg-white border border-gray-200 rounded-xl p-3 shadow-md w-full sm:w-auto">
          {monthPick && (
            <>
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-400 font-medium">Whole month</label>
                <input
                  type="month"
                  value={month}
                  max={getTodayStr().slice(0, 7)}
                  onChange={e => handleMonthPick(e.target.value)}
                  className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-violet-300"
                />
              </div>
              <span className="hidden sm:block text-[11px] text-gray-300 pb-2">or</span>
            </>
          )}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400 font-medium">From</label>
            <input
              type="date"
              value={from}
              max={to || getTodayStr()}
              onChange={e => { setFrom(e.target.value); setMonth(''); }}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-gray-400 font-medium">To</label>
            <input
              type="date"
              value={to}
              min={from}
              max={getTodayStr()}
              onChange={e => { setTo(e.target.value); setMonth(''); }}
              className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 text-gray-700 focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
          </div>
          <div className="flex flex-col gap-1">
            {monthPick && rangeDays > 0 && <span className="text-[11px] text-gray-400">{rangeDays} day{rangeDays === 1 ? '' : 's'}{rangeDays > 120 ? ' · long ranges load slowly' : ''}</span>}
            <button
              onClick={handleCustomApply}
              disabled={!from || !to}
              className="px-4 py-1.5 bg-violet-400 text-white text-xs font-semibold rounded-lg hover:bg-violet-500 disabled:opacity-40 transition-colors"
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
