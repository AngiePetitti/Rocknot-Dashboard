import { Timeframe } from '@/src/lib/mockData';
import { mtdRange } from '@/src/lib/utils';

export function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

export function todayPst(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/** The date range a dashboard timeframe covers (same rules as /api/windsor). */
export function timeframeRange(tf: Timeframe | 'custom', dateFrom?: string | null, dateTo?: string | null): { from: string; to: string } {
  const todayStr = todayPst();
  const yesterdayStr = addDays(todayStr, -1);
  if (tf === 'custom' && dateFrom && dateTo) return { from: dateFrom, to: dateTo };
  if (tf === 'today') return { from: todayStr, to: todayStr };
  if (tf === 'yesterday') return { from: yesterdayStr, to: yesterdayStr };
  if (tf === '7d') return { from: addDays(todayStr, -7), to: todayStr };
  if (tf === '14d') return { from: addDays(todayStr, -14), to: todayStr };
  if (tf === '30d') return { from: addDays(todayStr, -30), to: todayStr };
  if (tf === 'mtd') return mtdRange(todayStr, yesterdayStr);
  if (tf === '3m') return { from: addDays(todayStr, -90), to: todayStr };
  if (tf === '6m') return { from: addDays(todayStr, -180), to: todayStr };
  if (tf === 'ytd') return { from: `${todayStr.split('-')[0]}-01-01`, to: todayStr };
  if (tf === 'last_month') {
    const [y, m] = todayStr.split('-').map(Number);
    return {
      from: new Date(y, m - 2, 1).toLocaleDateString('en-CA'),
      to: new Date(y, m - 1, 0).toLocaleDateString('en-CA'),
    };
  }
  return { from: addDays(todayStr, -30), to: todayStr };
}

// ── Comparison basis ──────────────────────────────────────────────────────
// 'prior' = the period right before (same length); 'month' = the same dates
// one month earlier; 'year' = the same dates one year earlier; 'year_dow' =
// 52 weeks earlier, so each day lines up with the same weekday last year;
// 'custom:YYYY-MM-DD:YYYY-MM-DD' = a range the user picked. The custom range
// travels inside the mode string so every API route that already forwards
// compare_to supports it without changes.
export type CompareMode = 'prior' | 'month' | 'year' | 'year_dow' | `custom:${string}`;

const CUSTOM_RE = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/;

export function parseCompareMode(v: string | null | undefined): CompareMode {
  if (v === 'month' || v === 'year' || v === 'year_dow') return v;
  const m = v ? CUSTOM_RE.exec(v) : null;
  if (m && m[1] <= m[2]) return `custom:${m[1]}:${m[2]}`;
  return 'prior';
}

/** The custom comparison range carried by a 'custom:from:to' mode, or null. */
export function customCompareRange(mode: CompareMode): { from: string; to: string } | null {
  const m = CUSTOM_RE.exec(mode);
  return m ? { from: m[1], to: m[2] } : null;
}

export const COMPARE_LABELS: Record<string, string> = { prior: 'prior period', month: 'same period last month', year: 'same period last year', year_dow: 'same weekdays last year' };

/** Human label for a comparison basis ("same weekdays last year", "Nov 1 – Nov 14, 2025"). */
export function compareLabel(mode: CompareMode): string {
  const c = customCompareRange(mode);
  return c ? `${c.from} – ${c.to}` : (COMPARE_LABELS[mode] ?? 'prior period');
}

/** Short "vs …" label for deltas. */
export function compareDeltaLabel(mode: CompareMode): string {
  if (mode === 'month') return 'vs last month';
  if (mode === 'year') return 'vs last year';
  if (mode === 'year_dow') return 'vs last year, same weekdays';
  if (customCompareRange(mode)) return 'vs custom range';
  return 'vs prior period';
}

/** Shift a YYYY-MM-DD back by whole months, clamping the day to the target month's length. */
export function shiftMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const target = new Date(y, m - 1 - months, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(d, last)).toLocaleDateString('en-CA');
}

/**
 * The comparison range for a current range. 'prior' keeps the dashboard's
 * existing rules (month-to-date and last month compare to the month before,
 * aligned to the same day; everything else to the equal-length window just
 * before). 'month' and 'year' shift the exact dates back.
 */
export function priorRangeFor(mode: CompareMode, tf: Timeframe | 'custom', from: string, to: string): { from: string; to: string; label: string } {
  const custom = customCompareRange(mode);
  if (custom) return { from: custom.from, to: custom.to, label: `${custom.from} – ${custom.to}` };
  // 52 weeks back keeps every day on the same weekday as last year.
  if (mode === 'year_dow') { const f = addDays(from, -364), t = addDays(to, -364); return { from: f, to: t, label: `${f} – ${t}` }; }
  if (mode === 'year') { const f = shiftMonths(from, 12), t = shiftMonths(to, 12); return { from: f, to: t, label: `${f} – ${t}` }; }
  if (mode === 'month') { const f = shiftMonths(from, 1), t = shiftMonths(to, 1); return { from: f, to: t < f ? f : t, label: `${f} – ${t}` }; }
  if (tf === 'last_month' || tf === 'mtd') {
    const [y, m] = from.split('-').map(Number);
    const pFrom = new Date(y, m - 2, 1).toLocaleDateString('en-CA');
    const pTo = tf === 'mtd' ? new Date(y, m - 2, Number(to.slice(8, 10))).toLocaleDateString('en-CA') : new Date(y, m - 1, 0).toLocaleDateString('en-CA');
    const t = pTo < pFrom ? pFrom : pTo;
    return { from: pFrom, to: t, label: `${pFrom} – ${t}` };
  }
  if (tf === 'ytd') { const f = shiftMonths(from, 12), t = shiftMonths(to, 12); return { from: f, to: t, label: `${f} – ${t}` }; }
  const days = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1);
  const f = addDays(from, -days), t = addDays(from, -1);
  return { from: f, to: t, label: `${f} – ${t}` };
}
