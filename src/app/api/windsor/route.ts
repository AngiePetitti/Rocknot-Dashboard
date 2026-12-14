import { NextRequest, NextResponse } from 'next/server';
import { parseCompareMode, priorRangeFor } from '@/src/lib/timeframes';
import { Timeframe } from '@/src/lib/mockData';
import { isBigQueryConfigured } from '@/src/lib/bigquery';
import { getOverview, fetchShopifyDaily, fetchShopifyTotals, fetchShopifyCustomerSplit, fetchOrdersApiDay } from '@/src/lib/bqOverview';

// True for a one-day range landing on today or yesterday (LA time) — the days
// Shopify's analytics feed can trail its own admin, badly so under Black
// Friday order volume. Those days get a real-time Orders API cross-check.
function rangeEndsRecent(from: string, to: string): boolean {
  if (from > to) return false;
  const laToday = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  return to <= laToday && (Date.parse(laToday) - Date.parse(to)) <= 86400000;
}
const oneDayRecent = (from: string, to: string): boolean => from === to && rangeEndsRecent(from, to);
import { fetchMarketplaceTotals } from '@/src/lib/channel';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/src/lib/auth';

// Partner (agency) logins get the ads view only: customer revenue split and
// marketplace notes never leave the server for them.
async function partnerSession(): Promise<boolean> {
  try { const s = await getServerSession(authOptions); return s?.user?.role === 'partner'; } catch { return false; }
}
function forPartner<T extends { metrics?: unknown }>(payload: T, partner: boolean): T {
  if (!partner || !payload.metrics) return payload;
  const m = { ...(payload.metrics as Record<string, unknown>) };
  for (const k of ['newCustomerRevenue', 'returningCustomerRevenue', 'pctNew', 'pctReturning', 'marketplaces', 'humanSessions', 'botSessions']) delete m[k];
  // Daily new-customer counts stay: the CAC-over-time chart (an ads metric) needs them.
  return { ...payload, metrics: m };
}
import { cacheHeaders, settledEnd } from '@/src/lib/cacheHeaders';
import { mtdRange } from '@/src/lib/utils';
import { fetchMetaToday, fetchMetaDaily } from '@/src/lib/metaLive';
import { fetchSnapToday } from '@/src/lib/snapLive';
import { metaAccountNameMatch, hasPlatform, windsorParams, usesDirectData, merBasis, revenueBasis, getClient } from '@/src/lib/client';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const WINDSOR_API_KEY = process.env.WINDSOR_API_KEY;

function buildCurrentParams(tf: Timeframe, todayStr: string, yesterdayStr: string): Record<string, string> {
  if (tf === 'today') return { date_from: todayStr, date_to: todayStr };
  if (tf === 'yesterday') return { date_from: yesterdayStr, date_to: yesterdayStr };
  if (tf === '7d') return { date_from: addDays(todayStr, -7), date_to: todayStr };
  if (tf === '14d') return { date_from: addDays(todayStr, -14), date_to: todayStr };
  if (tf === '30d') return { date_from: addDays(todayStr, -30), date_to: todayStr };
  if (tf === 'mtd') {
    const r = mtdRange(todayStr, yesterdayStr);
    return { date_from: r.from, date_to: r.to };
  }
  if (tf === '3m') return { date_from: addDays(todayStr, -90), date_to: todayStr };
  if (tf === '6m') return { date_from: addDays(todayStr, -180), date_to: todayStr };
  if (tf === 'ytd') {
    const year = todayStr.split('-')[0];
    return { date_from: `${year}-01-01`, date_to: todayStr };
  }
  if (tf === 'last_month') {
    const [y, m] = todayStr.split('-').map(Number);
    return {
      date_from: new Date(y, m - 2, 1).toLocaleDateString('en-CA'),
      date_to: new Date(y, m - 1, 0).toLocaleDateString('en-CA'),
    };
  }
  return { date_from: addDays(todayStr, -30), date_to: todayStr };
}

function buildPriorParams(tf: Timeframe, todayStr: string, yesterdayStr: string): { params: Record<string, string>; label: string } {
  if (tf === 'today') {
    return { params: { date_from: yesterdayStr, date_to: yesterdayStr }, label: yesterdayStr };
  }
  if (tf === 'yesterday') {
    const d = addDays(yesterdayStr, -1);
    return { params: { date_from: d, date_to: d }, label: d };
  }
  if (tf === '7d') {
    const from = addDays(todayStr, -15); const to = addDays(todayStr, -8);
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === '14d') {
    const from = addDays(todayStr, -29); const to = addDays(todayStr, -15);
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === '30d') {
    const from = addDays(todayStr, -61); const to = addDays(todayStr, -31);
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === '3m') {
    const from = addDays(todayStr, -181); const to = addDays(todayStr, -91);
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === '6m') {
    const from = addDays(todayStr, -361); const to = addDays(todayStr, -181);
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === 'ytd') {
    // Same-period-last-year, not the full prior year — YTD through June must
    // compare against last year through the same June date (today inclusive).
    const [y, m, d] = todayStr.split('-');
    const from = `${Number(y) - 1}-01-01`;
    const to = `${Number(y) - 1}-${m}-${m === '02' && d === '29' ? '28' : d}`;
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === 'mtd') {
    // Same days of LAST month (1st through yesterday's day-of-month).
    const r = mtdRange(todayStr, yesterdayStr);
    const [y, m] = r.from.split('-').map(Number);
    const prevFirst = new Date(y, m - 2, 1);
    const prevLast = new Date(y, m - 1, 0); // last day of prev month
    const dayOfMonth = Math.min(Number(r.to.split('-')[2]), prevLast.getDate());
    const from = prevFirst.toLocaleDateString('en-CA');
    const to = new Date(prevFirst.getFullYear(), prevFirst.getMonth(), dayOfMonth).toLocaleDateString('en-CA');
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  if (tf === 'last_month') {
    const [y, m] = todayStr.split('-').map(Number);
    const from = new Date(y, m - 3, 1).toLocaleDateString('en-CA');
    const to = new Date(y, m - 2, 0).toLocaleDateString('en-CA');
    return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
  }
  const from = addDays(todayStr, -60); const to = addDays(todayStr, -31);
  return { params: { date_from: from, date_to: to }, label: `${from} – ${to}` };
}

interface WindsorRow {
  date?: string;
  source?: string;
  spend?: number | string;
  revenue?: number | string;
  conversion_value?: number | string;
  impressions?: number | string;
  clicks?: number | string;
  conversions?: number | string;
  order_count?: number | string;
  order_current_total_price?: number | string;
  order_subtotal_price?: number | string;
  order_total_price?: number | string;
  order_gross_sales?: number | string;
  order_net_sales?: number | string;
  [key: string]: string | number | boolean | undefined;
}

interface AggregatedMetrics {
  /** Gross sales − discounts, before returns (falls back to Shopify total sales). */
  totalRevenue: number;
  /** Shopify's total sales (after returns, incl. tax and shipping). */
  totalSales?: number;
  grossLessDiscounts?: number;
  netSales?: number;
  /** The sales figure MER was actually divided from (see merBasis). */
  merNetSales?: number;
  merBasis?: 'net' | 'gross_less_discounts';
  returnFees?: number;
  totalOrders: number;
  totalAdSpend: number;
  aov: number;
  mer: number;
  returns: number;
  metaSpend: number;
  googleSpend: number;
  tiktokSpend: number;
  snapchatSpend: number;
  pinterestSpend?: number;
  metaRevenue: number;
  googleRevenue: number;
  tiktokRevenue: number;
  snapchatRevenue: number;
  pinterestRevenue?: number;
  adCreditApplied?: number;
  netAdSpend?: number;
  newCustomers: number;
  returningCustomers: number;
  newCustomerRevenue: number;
  returningCustomerRevenue: number;
  pctNew: number;
  pctReturning: number;
}

interface DayBucket {
  date: string;
  shopifyRevenue: number;
  shopifyNetSales: number;
  /** MER numerator for the day: net sales, or gross − discounts when the profile says so. */
  shopifyMerSales: number;
  /** Gross sales − discounts (before returns): the dashboard's revenue. */
  shopifyGld: number;
  metaRevenue: number;
  googleRevenue: number;
  tiktokRevenue: number;
  snapchatRevenue: number;
  pinterestRevenue: number;
  orders: number;
  adSpend: number;
  metaSpend: number;
  googleSpend: number;
  tiktokSpend: number;
  snapchatSpend: number;
  pinterestSpend: number;
  newCustomers: number;
  returningCustomers: number;
}

function emptyBucket(date: string): DayBucket {
  return { date, shopifyRevenue: 0, shopifyNetSales: 0, shopifyMerSales: 0, shopifyGld: 0, metaRevenue: 0, googleRevenue: 0, tiktokRevenue: 0, snapchatRevenue: 0, pinterestRevenue: 0, orders: 0, adSpend: 0, metaSpend: 0, googleSpend: 0, tiktokSpend: 0, snapchatSpend: 0, pinterestSpend: 0, newCustomers: 0, returningCustomers: 0 };
}

function aggregateRows(rows: WindsorRow[]) {
  const byDate: Record<string, DayBucket> = {};
  const seenOrderIds = new Set<string>();

  for (const row of rows) {
    const date = String(row.date || '').split('T')[0];
    if (!date) continue;
    if (!byDate[date]) byDate[date] = emptyBucket(date);

    const spend = Number(row.spend || 0);
    const src = String(row.source || '').toLowerCase();
    const isShopify = src.includes('shopify');

    if (isShopify) {
      // Deduplicate by order_id — Windsor re-syncs intraday and can return the
      // same order multiple times, inflating both revenue and order count.
      const orderId = String((row as Record<string, unknown>).order_id || '');
      if (orderId) {
        if (seenOrderIds.has(orderId)) continue;
        seenOrderIds.add(orderId);
      }
      const revRaw = Number(row.order_total_price || row.order_current_total_price || row.order_subtotal_price || row.order_gross_sales || row.order_net_sales || row.revenue || 0);
      // Net sales (post-discount/returns, pre-tax/shipping) for true MER;
      // subtotal is the closest proxy when Windsor omits net_sales.
      // Verified against Shopify's own report (2026-09-21, 62 orders):
      // net_sales matched Shopify within ~1% while total_price came in
      // ~15% LOW — so net is the trustworthy field. Total is floored at
      // net (total can never be below net) instead of capping net at the
      // unreliable total.
      const netRaw = Number(row.order_net_sales || row.order_subtotal_price || 0) || revRaw;
      const rev = Math.max(revRaw, netRaw);
      byDate[date].shopifyRevenue += rev;
      byDate[date].shopifyNetSales += netRaw;
      // Gross − discounts (before returns) is the order's subtotal_price.
      const subtotal = Number(row.order_subtotal_price || 0);
      byDate[date].shopifyMerSales += merBasis() === 'gross_less_discounts' ? (subtotal || netRaw) : netRaw;
      byDate[date].shopifyGld += subtotal || netRaw;
      byDate[date].orders += Math.round(Number(row.order_count || 0));
    } else {
      if (src.includes('facebook') || src.includes('meta')) {
        // Only include this client's ad account — other accounts in the same
        // Windsor workspace would otherwise inflate today's Meta spend.
        const accountName = String((row as Record<string, unknown>).account_name || '').toLowerCase();
        const wantAccount = metaAccountNameMatch();
        if (wantAccount && accountName && !accountName.includes(wantAccount)) continue;
        const roasArr = Array.isArray((row as Record<string, unknown>).purchase_roas)
          ? (row as Record<string, unknown>).purchase_roas as Array<{ value?: string }>
          : null;
        const roasVal = roasArr ? Number(roasArr[0]?.value || 0) : 0;
        byDate[date].metaRevenue += roasVal > 0 ? roasVal * spend : 0;
        byDate[date].metaSpend += spend;
        byDate[date].adSpend += spend;
      } else if (src.includes('google')) {
        byDate[date].googleRevenue += Number(row.conversion_value || row.revenue || 0);
        byDate[date].googleSpend += spend;
        byDate[date].adSpend += spend;
      } else if (src.includes('tiktok')) {
        const tiktokRev = Number(
          (row as Record<string, unknown>).total_complete_payment_rate ||
          (row as Record<string, unknown>).complete_payment_value ||
          (row as Record<string, unknown>).onsite_total_purchase_value ||
          row.conversion_value || row.revenue || 0
        );
        byDate[date].tiktokRevenue += tiktokRev;
        byDate[date].tiktokSpend += spend;
        byDate[date].adSpend += spend;
      } else if (src.includes('snapchat')) {
        byDate[date].snapchatRevenue += Number((row as Record<string, unknown>).conversion_purchases_value || 0);
        byDate[date].snapchatSpend += spend;
        byDate[date].adSpend += spend;
      } else if (src.includes('pinterest')) {
        const pr = row as Record<string, unknown>;
        byDate[date].pinterestRevenue += Number(pr.total_checkout_value || pr.total_conversions_value || row.conversion_value || row.revenue || 0);
        byDate[date].pinterestSpend += spend;
        byDate[date].adSpend += spend;
      }
    }
  }

  const dailyData = Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date));
  const shopifyRevenueTotal = dailyData.reduce((s, d) => s + d.shopifyRevenue, 0);
  const hasShopifyRevenue = shopifyRevenueTotal > 0;

  // Total revenue is Shopify-only — no fallback to ad attribution.
  // Per-platform attributed revenue is reported separately for the platform table.
  // Revenue = gross sales − discounts, before returns (per Angie, Nov 2026);
  // Shopify's total sales stays alongside as totalSales.
  const gldTotal = dailyData.reduce((s, d) => s + d.shopifyGld, 0);
  const totalRevenue = gldTotal || shopifyRevenueTotal;

  const totalAdSpend    = dailyData.reduce((s, d) => s + d.adSpend, 0);
  const totalOrders     = Math.round(dailyData.reduce((s, d) => s + d.orders, 0));
  const totalMetaSpend  = dailyData.reduce((s, d) => s + d.metaSpend, 0);
  const totalGoogleSpend = dailyData.reduce((s, d) => s + d.googleSpend, 0);
  const totalTikTokSpend = dailyData.reduce((s, d) => s + d.tiktokSpend, 0);
  const totalMetaRevenue = dailyData.reduce((s, d) => s + d.metaRevenue, 0);
  const totalGoogleRevenue = dailyData.reduce((s, d) => s + d.googleRevenue, 0);
  const totalTikTokRevenue = dailyData.reduce((s, d) => s + d.tiktokRevenue, 0);
  const totalSnapSpend  = dailyData.reduce((s, d) => s + d.snapchatSpend, 0);
  const totalSnapRevenue = dailyData.reduce((s, d) => s + d.snapchatRevenue, 0);
  const totalPinterestSpend = dailyData.reduce((s, d) => s + d.pinterestSpend, 0);
  const totalPinterestRevenue = dailyData.reduce((s, d) => s + d.pinterestRevenue, 0);
  const totalNewCust    = dailyData.reduce((s, d) => s + d.newCustomers, 0);
  const totalRetCust    = dailyData.reduce((s, d) => s + d.returningCustomers, 0);

  const totalNetSales = dailyData.reduce((s, d) => s + d.shopifyNetSales, 0) || totalRevenue;
  const totalMerSales = dailyData.reduce((s, d) => s + d.shopifyMerSales, 0) || totalNetSales;
  const metrics: AggregatedMetrics = {
    totalRevenue: Math.round(totalRevenue),
    totalSales: Math.round(shopifyRevenueTotal),
    grossLessDiscounts: Math.round(gldTotal),
    netSales: Math.round(totalNetSales),
    merNetSales: Math.round(totalMerSales),
    merBasis: merBasis(),
    totalOrders,
    totalAdSpend: Math.round(totalAdSpend),
    aov: totalOrders > 0 ? Math.round((totalRevenue / totalOrders) * 100) / 100 : 0,
    // True MER: net sales over ad spend.
    mer: totalAdSpend > 0 ? Math.round((totalMerSales / totalAdSpend) * 100) / 100 : 0,
    returns: 0,
    metaSpend: Math.round(totalMetaSpend),
    googleSpend: Math.round(totalGoogleSpend),
    tiktokSpend: Math.round(totalTikTokSpend),
    metaRevenue: Math.round(totalMetaRevenue),
    googleRevenue: Math.round(totalGoogleRevenue),
    tiktokRevenue: Math.round(totalTikTokRevenue),
    snapchatSpend: Math.round(totalSnapSpend),
    snapchatRevenue: Math.round(totalSnapRevenue),
    pinterestSpend: Math.round(totalPinterestSpend),
    pinterestRevenue: Math.round(totalPinterestRevenue),
    newCustomers: totalNewCust,
    returningCustomers: totalRetCust,
    newCustomerRevenue: 0,
    returningCustomerRevenue: 0,
    pctNew: totalOrders > 0 ? Math.round((totalNewCust / totalOrders) * 1000) / 10 : 0,
    pctReturning: totalOrders > 0 ? Math.round((totalRetCust / totalOrders) * 1000) / 10 : 0,
  };

  const gldBasis = merBasis() === 'gross_less_discounts';
  const revenueData = dailyData.map(d => ({
    date: d.date,
    revenue: Math.round(d.shopifyGld || d.shopifyRevenue),
    totalSales: Math.round(d.shopifyRevenue),
    // Per-day sales on each basis so the trend chart's MER line can follow
    // the headline MER (BigQuery rows carry the same two fields).
    netSales: Math.round(d.shopifyNetSales),
    ...(gldBasis ? { grossLessDiscounts: Math.round(d.shopifyMerSales) } : {}),
    orders: Math.round(d.orders),
    adSpend: Math.round(d.adSpend),
  }));

  return { metrics, revenueData, revenueSource: hasShopifyRevenue ? 'shopify' : 'none' };
}

// Ad platform fields
const META_FIELDS = ['date', 'source', 'account_name', 'spend', 'impressions', 'clicks', 'ctr', 'purchase_roas', 'conversions'].join(',');
const GOOGLE_FIELDS = ['date', 'source', 'spend', 'impressions', 'clicks', 'conversions', 'conversion_value'].join(',');
// google_ads rejects whole requests over one unrecognized field (HTTP 400) —
// this already zeroed Google spend twice. Degraded retry: spend without
// revenue beats no Google data at all.
const GOOGLE_FIELDS_MIN = ['date', 'source', 'spend', 'impressions', 'clicks'].join(',');
const fetchGoogleRows = (params: Record<string, string>) =>
  fetchFromWindsor('google_ads', GOOGLE_FIELDS, params)
    .then(r => (r.error ? fetchFromWindsor('google_ads', GOOGLE_FIELDS_MIN, params) : r))
    .catch(() => fetchFromWindsor('google_ads', GOOGLE_FIELDS_MIN, params));
// Shopify fields via Windsor /all endpoint — order-level fields only.
// Do not mix with Customer-endpoint fields (e.g. customer_is_returning) —
// per Windsor support, mixing reports in one query nulls out order fields.
// order_id is included so aggregateRows can deduplicate — Windsor re-syncs
// intraday and may return the same order more than once.
const SHOPIFY_FIELDS = ['date', 'source', 'order_id', 'order_count', 'order_current_total_price', 'order_subtotal_price', 'order_total_price', 'order_gross_sales', 'order_net_sales'].join(',');

const TIKTOK_FIELDS = ['date', 'source', 'spend', 'clicks', 'impressions', 'complete_payment', 'total_complete_payment_rate'].join(',');
const SNAP_FIELDS = ['date', 'source', 'spend', 'clicks', 'impressions', 'conversion_purchases', 'conversion_purchases_value'].join(',');
const TIKTOK_FIELDS_LEGACY = ['date', 'source', 'spend', 'clicks', 'impressions', 'complete_payment', 'complete_payment_value'].join(',');
// Pinterest revenue/conversion column names vary by Windsor connector version —
// try the checkout pair first, then the generic conversions pair, then spend only.
const PINTEREST_FIELD_SETS = [
  ['date', 'source', 'spend', 'clicks', 'impressions', 'total_checkout', 'total_checkout_value'],
  ['date', 'source', 'spend', 'clicks', 'impressions', 'total_conversions', 'total_conversions_value'],
  ['date', 'source', 'spend', 'clicks', 'impressions'],
].map(f => f.join(','));

// Separate queries per Windsor support: orders (with customer id) and the
// Customers report (customer_is_returning) must not share a query — they are
// joined here on order_customer_id = customer_id.
const SHOPIFY_ORDER_CUSTOMER_FIELDS = ['date', 'source', 'order_id', 'order_customer_id'].join(',');
const SHOPIFY_CUSTOMER_FIELDS = ['source', 'customer_id', 'customer_is_returning'].join(',');

interface CustomerSplit {
  byDate: Record<string, { newCustomers: number; returningCustomers: number }>;
}

async function fetchCustomerSplit(params: Record<string, string>): Promise<CustomerSplit> {
  const empty: CustomerSplit = { byDate: {} };
  try {
    const [orders, customers] = await Promise.all([
      fetchFromWindsor('all', SHOPIFY_ORDER_CUSTOMER_FIELDS, params),
      fetchFromWindsor('all', SHOPIFY_CUSTOMER_FIELDS, params),
    ]);

    const isReturningById: Record<string, boolean> = {};
    for (const row of customers.rows) {
      if (!String(row.source || '').toLowerCase().includes('shopify')) continue;
      const id = String((row as Record<string, unknown>).customer_id || '');
      if (!id) continue;
      const v = (row as Record<string, unknown>).customer_is_returning;
      isReturningById[id] = v === true || v === 'true' || v === 1 || v === '1';
    }

    const byDate: CustomerSplit['byDate'] = {};
    const seenOrders = new Set<string>();
    for (const row of orders.rows) {
      if (!String(row.source || '').toLowerCase().includes('shopify')) continue;
      const date = String(row.date || '').split('T')[0];
      const custId = String((row as Record<string, unknown>).order_customer_id || '');
      const orderId = String((row as Record<string, unknown>).order_id || '');
      if (!date || !custId) continue;
      if (orderId && seenOrders.has(orderId)) continue;
      if (orderId) seenOrders.add(orderId);
      if (!byDate[date]) byDate[date] = { newCustomers: 0, returningCustomers: 0 };
      if (isReturningById[custId]) byDate[date].returningCustomers += 1;
      else byDate[date].newCustomers += 1;
    }
    return { byDate };
  } catch {
    return empty;
  }
}

async function fetchFromWindsor(endpoint: string, fields: string, params: Record<string, string>): Promise<{ rows: WindsorRow[]; error?: string; rowCount: number }> {
  // Every call is scoped to this client's account in the shared Windsor
  // workspace ('all' is only ever used for Shopify here). A source the client
  // hasn't connected returns nothing instead of another client's rows.
  const scoped = windsorParams(endpoint, params);
  if (!scoped) return { rows: [], rowCount: 0 };
  try {
    const qs = new URLSearchParams({ api_key: WINDSOR_API_KEY!, fields, _renderer: 'json', ...scoped });
    const url = `https://connectors.windsor.ai/${endpoint}?${qs}`;
    const res = await fetch(url, { cache: 'no-store' });
    // Windsor's blended /all endpoint rejects a store filter for Shopify
    // accounts added via "manual setup" (HTTP 400). Retry on the dedicated
    // /shopify endpoint with the same scoped params — never unscoped.
    if (res.status === 400 && endpoint === 'all') return fetchFromWindsor('shopify', fields, params);
    if (!res.ok) return { rows: [], error: `http_${res.status} from ${endpoint}`, rowCount: 0 };
    const json = await res.json();
    if (json.error) return { rows: [], error: json.error, rowCount: 0 };
    const data = (json.data || []) as WindsorRow[];
    return { rows: data, rowCount: data.length };
  } catch (e) {
    return { rows: [], error: String(e), rowCount: 0 };
  }
}

// First Windsor API error seen by the latest fetchAllRows call — surfaced to
// the UI so an invalid/rotated API key shows as a banner instead of silent zeros.
let lastWindsorError: string | null = null;

async function fetchAllRows(params: Record<string, string>): Promise<WindsorRow[]> {
  const empty = { rows: [] as WindsorRow[], rowCount: 0 };
  // Try tiktok_ads endpoint first, then tiktok, then legacy revenue field
  const tiktokResult = hasPlatform('tiktok')
    ? await fetchFromWindsor('tiktok_ads', TIKTOK_FIELDS, params)
        .then(r => r.rowCount > 0 ? r : fetchFromWindsor('tiktok', TIKTOK_FIELDS, params))
        .then(r => r.rowCount > 0 ? r : fetchFromWindsor('tiktok_ads', TIKTOK_FIELDS_LEGACY, params))
        .then(r => r.rowCount > 0 ? r : fetchFromWindsor('tiktok', TIKTOK_FIELDS_LEGACY, params))
        .catch(() => empty)
    : empty;

  const [meta, google, shopify, snap, pinterest] = await Promise.all([
    fetchFromWindsor('facebook', META_FIELDS, params),
    fetchGoogleRows(params),
    // Windsor /all filtered to shopify source — /shopify endpoint returns null order fields
    fetchFromWindsor('all', SHOPIFY_FIELDS, params),
    hasPlatform('snapchat') ? fetchFromWindsor('snapchat', SNAP_FIELDS, params).catch(() => empty) : Promise.resolve(empty),
    hasPlatform('pinterest')
      ? fetchFromWindsor('pinterest', PINTEREST_FIELD_SETS[0], params)
          .then(r => r.rowCount > 0 ? r : fetchFromWindsor('pinterest', PINTEREST_FIELD_SETS[1], params))
          .then(r => r.rowCount > 0 ? r : fetchFromWindsor('pinterest', PINTEREST_FIELD_SETS[2], params))
          .catch(() => empty)
      : Promise.resolve(empty),
  ]);

  const shopifyRows = shopify.rows.filter(r =>
    String(r.source || '').toLowerCase().includes('shopify')
  );

  lastWindsorError = shopify.error || meta.error || google.error || null;

  return [
    ...meta.rows.map(r => ({ ...r, source: 'facebook' })),
    ...google.rows.map(r => ({ ...r, source: 'google' })),
    ...tiktokResult.rows.map(r => ({ ...r, source: 'tiktok' })),
    ...snap.rows.map(r => ({ ...r, source: 'snapchat' })),
    ...pinterest.rows.map(r => ({ ...r, source: 'pinterest' })),
    ...shopifyRows,
  ];
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}


// ── Direct mode: clients with no Windsor key (Skimpies) ─────────────────────
// Sales come straight from Shopify (ShopifyQL, per day) and Meta spend straight
// from the Graph API, so the Overview works without any Windsor connection.
// Platforms with no direct connection yet simply contribute no spend.
interface DirectPeriod {
  metrics: Record<string, number>;
  revenueData: Array<{ date: string; revenue: number; orders: number; adSpend: number }>;
  shopifyError: string | null;
}

async function directPeriod(from: string, to: string, lite = false): Promise<DirectPeriod> {
  const [shopify, meta, split, ordersCheck] = await Promise.all([
    fetchShopifyDaily(from, to)
      .then(rows => ({ rows, err: null as string | null }))
      .catch((e: unknown) => ({ rows: [] as Awaited<ReturnType<typeof fetchShopifyDaily>>, err: e instanceof Error ? e.message : String(e) })),
    hasPlatform('meta') ? fetchMetaDaily(from, to).catch(() => null) : Promise.resolve(null),
    lite ? Promise.resolve(null) : fetchShopifyCustomerSplit(from, to).catch(() => null),
    rangeEndsRecent(from, to) ? fetchOrdersApiDay(to).catch(() => null) : Promise.resolve(null),
  ]);

  const byDate = new Map<string, { date: string; revenue: number; orders: number; adSpend: number }>();
  const day = (date: string) => {
    if (!byDate.has(date)) byDate.set(date, { date, revenue: 0, orders: 0, adSpend: 0 });
    return byDate.get(date)!;
  };
  let totalSales = 0, netSales = 0, returnFees = 0, aovBasis = 0, orders = 0, grossLessDiscounts = 0;
  for (const d of shopify.rows) {
    totalSales += d.totalSales; netSales += d.netSales; returnFees += d.returnFees; aovBasis += d.aovBasis; orders += d.orders; grossLessDiscounts += d.grossLessDiscounts || 0;
    const r = day(d.date); r.revenue += (revenueBasis() === 'net' ? d.netSales : d.grossLessDiscounts || 0) || d.totalSales; r.orders += d.orders;
  }
  // The analytics feed trails the admin under load, and only the range's
  // FINAL day is in doubt (earlier days settled long ago). When the Orders
  // API shows more orders for that day (today: any more; yesterday: 15%+
  // more), swap just that day's numbers for the real ones — a month view
  // opened the morning after keeps its other 29 days untouched.
  const laNow = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  if (ordersCheck && ordersCheck.orders > 0) {
    const lastRow = shopify.rows.find(d => d.date === to);
    const reported = lastRow?.orders ?? 0;
    const short = to === laNow ? ordersCheck.orders > reported : reported < ordersCheck.orders * 0.85;
    if (short) {
      if (lastRow) {
        totalSales -= lastRow.totalSales; netSales -= lastRow.netSales; returnFees -= lastRow.returnFees;
        aovBasis -= lastRow.aovBasis; orders -= lastRow.orders; grossLessDiscounts -= lastRow.grossLessDiscounts || 0;
        const r0 = day(to); r0.revenue -= lastRow.grossLessDiscounts || lastRow.totalSales; r0.orders -= lastRow.orders;
      }
      totalSales += ordersCheck.totalSales; netSales += ordersCheck.netPlaced;
      grossLessDiscounts += ordersCheck.netPlaced; aovBasis += ordersCheck.netPlaced; orders += ordersCheck.orders;
      const r = day(to); r.revenue += ordersCheck.netPlaced; r.orders += ordersCheck.orders;
    }
  }
  let metaSpend = 0, metaRevenue = 0;
  for (const d of meta ?? []) {
    metaSpend += d.spend; metaRevenue += d.revenue;
    day(d.date).adSpend += d.spend;
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const net = netSales || totalSales;
  // Marketplace channels flagged countInSales are already in the sales above;
  // those flagged only countInMer add their net sales to MER's numerator.
  const mk = lite ? [] : await fetchMarketplaceTotals(from, to).catch(() => []);
  const merBase = merBasis() === 'gross_less_discounts' ? (grossLessDiscounts || net) : net;
  const merNet = merBase + mk.filter(m => m.inMer && !m.inSales).reduce((s, m) => s + m.netSales, 0);
  const metrics: Record<string, number> = {
    // Revenue basis is per client: Rocknot net sales, others gross − discounts.
    totalRevenue: Math.round((revenueBasis() === 'net' ? netSales : grossLessDiscounts) || totalSales),
    totalSales: Math.round(totalSales),
    grossLessDiscounts: Math.round(grossLessDiscounts),
    netSales: Math.round(net),
    returnFees: Math.round(returnFees),
    totalOrders: orders,
    totalAdSpend: round2(metaSpend),
    aov: orders > 0 ? round2((aovBasis > 0 ? aovBasis : net - returnFees) / orders) : 0,
    mer: metaSpend > 0 ? round2(merNet / metaSpend) : 0,
    merNetSales: Math.round(merNet),
    returns: 0,
    metaSpend: round2(metaSpend), metaRevenue: Math.round(metaRevenue),
    googleSpend: 0, googleRevenue: 0, tiktokSpend: 0, tiktokRevenue: 0,
    snapchatSpend: 0, snapchatRevenue: 0, pinterestSpend: 0, pinterestRevenue: 0,
  };
  if (split) {
    const customers = split.newCustomers + split.returningCustomers;
    Object.assign(metrics, {
      newCustomers: split.newCustomers, returningCustomers: split.returningCustomers,
      newCustomerRevenue: Math.round(split.newRevenue), returningCustomerRevenue: Math.round(split.returningRevenue),
      pctNew: customers > 0 ? Math.round((split.newCustomers / customers) * 1000) / 10 : 0,
      pctReturning: customers > 0 ? Math.round((split.returningCustomers / customers) * 1000) / 10 : 0,
    });
  }
  if (mk.length) (metrics as unknown as Record<string, unknown>).marketplaces = mk;
  (metrics as unknown as Record<string, unknown>).merBasis = merBasis();
  return {
    metrics,
    revenueData: Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date)).map(r => ({ ...r, revenue: Math.round(r.revenue), adSpend: Math.round(r.adSpend) })),
    shopifyError: shopify.err,
  };
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const tfRaw = searchParams.get('tf') || '30d';
  const tf = (tfRaw === 'custom' ? '30d' : tfRaw) as Timeframe;
  const isCustom = tfRaw === 'custom';
  const dateFrom = searchParams.get('date_from') || '';
  const dateTo = searchParams.get('date_to') || '';
  const withCompare = searchParams.get('compare') === 'true';
  const compareMode = parseCompareMode(searchParams.get('compare_to'));
  const debug = searchParams.get('debug') === 'true';

  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const yesterdayStr = addDays(todayStr, -1);

  // The comparison period runs concurrently with the current one and gets
  // whatever time is left of the function's budget: a year-to-date request
  // with "vs last year" is two full-year reads, and run one after the other
  // they overran Vercel's 60 s limit and took the whole Overview down. If
  // the prior period is not back in time it is dropped, never the page.
  const started = Date.now();
  const PRIOR_BUDGET_MS = 45_000;
  const priorWithinBudget = <T,>(p: Promise<T>): Promise<T | null> => {
    const left = PRIOR_BUDGET_MS - (Date.now() - started);
    if (left <= 0) return Promise.resolve(null);
    return Promise.race([p, new Promise<null>(resolve => setTimeout(() => resolve(null), left))]);
  };

  if (usesDirectData()) {
    // No Windsor for this client's sales/ads: build the Overview from Shopify + Meta directly.
    try {
      const cur = isCustom && dateFrom && dateTo ? { date_from: dateFrom, date_to: dateTo } : buildCurrentParams(tf, todayStr, yesterdayStr);
      // lite=1: totals only (the Overview's forecast) — skips the customer split.
      const lite = searchParams.get('lite') === '1';
      let pr: { from: string; to: string; label: string } | null = null;
      if (withCompare) {
        if (compareMode !== 'prior') {
          const r = priorRangeFor(compareMode, isCustom ? 'custom' : tf, cur.date_from, cur.date_to);
          pr = { from: r.from, to: r.to, label: r.label };
        } else if (isCustom && dateFrom && dateTo) {
          const days = Math.round((new Date(dateTo).getTime() - new Date(dateFrom).getTime()) / 86400000) + 1;
          pr = { from: addDays(dateFrom, -days), to: addDays(dateFrom, -1), label: '' };
          pr.label = `${pr.from} – ${pr.to}`;
        } else {
          const p = buildPriorParams(tf, todayStr, yesterdayStr);
          pr = { from: p.params.date_from, to: p.params.date_to, label: p.label };
        }
      }
      // Prior period in flight alongside the current one (see priorWithinBudget).
      const priorPromise = pr ? directPeriod(pr.from, pr.to).catch(() => null) : Promise.resolve(null);
      const current = await directPeriod(cur.date_from, cur.date_to, lite);
      let priorPeriod = null, priorLabel = '', priorError: string | null = null;
      if (pr) {
        const prior = await priorWithinBudget(priorPromise);
        if (prior) {
          const m = prior.metrics;
          priorPeriod = { totalRevenue: m.totalRevenue, totalAdSpend: m.totalAdSpend, totalOrders: m.totalOrders, aov: m.aov, mer: m.mer, metaSpend: m.metaSpend, googleSpend: m.googleSpend, newCustomers: m.newCustomers, returningCustomers: m.returningCustomers };
          priorLabel = pr.label;
        } else {
          priorError = 'Comparison period did not finish in time';
        }
      }
      const hasSales = current.metrics.totalRevenue > 0 || current.metrics.totalOrders > 0;
      return NextResponse.json(forPartner({
        source: 'direct_live',
        timeframe: tf,
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        revenueSource: hasSales ? 'shopify' : 'none',
        shopifySource: 'shopifyql',
        ...(current.shopifyError && !hasSales ? { shopifyLiveError: current.shopifyError } : {}),
        metrics: current.metrics,
        revenueData: current.revenueData,
        ...(priorPeriod ? { priorPeriod, priorLabel, compareMode } : {}),
        ...(priorError ? { priorError } : {}),
      }, await partnerSession()), { headers: !hasSales || priorError ? cacheHeaders(true) : cacheHeaders(cur.date_to >= todayStr, settledEnd(cur.date_to)) });
    } catch (err) {
      return NextResponse.json({ source: 'error', error: err instanceof Error ? err.message : 'Unknown error', timeframe: tf, metrics: null, revenueData: [] });
    }
  }

  try {
    let currentParams: Record<string, string>;
    if (isCustom && dateFrom && dateTo) {
      currentParams = { date_from: dateFrom, date_to: dateTo };
    } else {
      currentParams = buildCurrentParams(tf, todayStr, yesterdayStr);
    }

    // BigQuery path: Windsor syncs data into per-client BigQuery tables and
    // the dashboard queries those — no Windsor REST quirks (row limits,
    // report-mixing restrictions, preset mismatches).
    // "Today" is the exception: BigQuery only updates when Windsor's scheduled
    // sync runs, so the live view goes straight to the Windsor API instead.
    // A long custom range that runs up to today (a "From" months back with
    // "To" left at today) would otherwise go to the Windsor REST path for the
    // whole span and time out. Serve it from BigQuery through yesterday
    // instead; the one missing day is flagged below like any other lag.
    // Kailee P only (per Angie, Nov 7 2026): other clients keep the original path.
    let trimmedToYesterday = false;
    if (getClient().id === 'kaileep' && isCustom && dateTo >= todayStr && dateFrom && dateFrom < addDays(todayStr, -31)) {
      currentParams = { date_from: dateFrom, date_to: yesterdayStr };
      trimmedToYesterday = true;
    }
    const includesToday = tfRaw === 'today' || (isCustom && dateTo >= todayStr && !trimmedToYesterday);
    if (isBigQueryConfigured() && !debug && !includesToday) {
      // The comparison must never take the current period down with it: a
      // prior range before the BigQuery history starts (last November's
      // year-over-year is November 2024) returns the current numbers alone,
      // and so does one that is not back within the time budget.
      let priorRange: { from: string; to: string; label: string } | null = null;
      if (withCompare) {
        if (compareMode !== 'prior') {
          // Same dates one month / one year earlier.
          priorRange = priorRangeFor(compareMode, isCustom ? 'custom' : tf, currentParams.date_from, currentParams.date_to);
        } else if (isCustom && dateFrom && dateTo) {
          const days = Math.round((new Date(dateTo).getTime() - new Date(dateFrom).getTime()) / 86400000) + 1;
          const priorTo = addDays(dateFrom, -1);
          const priorFrom = addDays(dateFrom, -days);
          priorRange = { from: priorFrom, to: priorTo, label: `${priorFrom} – ${priorTo}` };
        } else {
          const prior = buildPriorParams(tf, todayStr, yesterdayStr);
          priorRange = { from: prior.params.date_from, to: prior.params.date_to, label: prior.label };
        }
      }
      const priorPromise = priorRange
        ? getOverview(priorRange.from, priorRange.to).then(p => ({ metrics: p.metrics, error: null as string | null })).catch((e: unknown) => ({ metrics: null, error: e instanceof Error ? e.message : String(e) }))
        : Promise.resolve(null);
      const overview = await getOverview(currentParams.date_from, currentParams.date_to);

      let bqPrior = null;
      let bqPriorLabel = '';
      let priorError: string | null = null;
      if (priorRange) {
        const prior = await priorWithinBudget(priorPromise);
        if (prior?.metrics) {
          bqPrior = prior.metrics;
          bqPriorLabel = priorRange.label;
        } else {
          priorError = prior?.error ?? 'Comparison period did not finish in time';
        }
      }

      // A short range ending yesterday whose Shopify numbers came from a
      // fallback (or came back empty) is a degraded answer that will heal on
      // its own as ShopifyQL recovers or Windsor syncs — never CDN-cache it,
      // or the broken view outlives the outage (the recurring "yesterday
      // revenue is missing" bug).
      const shortRecent = currentParams.date_to >= yesterdayStr &&
        (Date.parse(currentParams.date_to) - Date.parse(currentParams.date_from)) <= 2 * 86400000;
      const suspect = shortRecent && (overview.revenueSource === 'none' || overview.shopifySource !== 'shopifyql' || overview.metrics.totalOrders === 0);
      return NextResponse.json(forPartner({
        source: 'bigquery_live',
        timeframe: tf,
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        revenueSource: overview.revenueSource,
        shopifySource: overview.shopifySource,
        ...(overview.shopifyLiveError ? { shopifyLiveError: overview.shopifyLiveError } : {}),
        metrics: overview.metrics,
        revenueData: overview.revenueData,
        ...(overview.adsError ? { adsError: overview.adsError } : {}),
        ...(trimmedToYesterday ? { dataLag: true, latestAvailableDate: yesterdayStr } : {}),
        ...(bqPrior ? { priorPeriod: bqPrior, priorLabel: bqPriorLabel, compareMode } : {}),
        ...(priorError ? { priorError } : {}),
      }, await partnerSession()), { headers: suspect || priorError ? cacheHeaders(true) : cacheHeaders(false, settledEnd(currentParams.date_to)) });
    }

    if (debug) {
      // Try a wide variety of potential revenue/price field names to find which ones Windsor populates
      const DISCOVERY_FIELDS = [
        'date', 'source',
        'order_count', 'order_current_total_price', 'order_subtotal_price',
        'order_total_price', 'order_gross_sales', 'order_net_sales',
        'order_customer_id', 'order_id',
      ].join(',');

      const [meta, google, shopifyAll] = await Promise.all([
        fetchFromWindsor('facebook', META_FIELDS, currentParams),
        fetchGoogleRows(currentParams),
        fetchFromWindsor('all', DISCOVERY_FIELDS, currentParams),
      ]);
      const shopifyRows = shopifyAll.rows.filter(r => String(r.source || '').toLowerCase().includes('shopify'));

      // Find which fields have non-null values in the Shopify rows
      const nonNullFields: Record<string, number> = {};
      for (const row of shopifyRows.slice(0, 100)) {
        for (const [k, v] of Object.entries(row)) {
          if (v !== null && v !== undefined && v !== '' && v !== false && k !== 'source' && k !== 'date') {
            nonNullFields[k] = (nonNullFields[k] || 0) + 1;
          }
        }
      }

      return NextResponse.json({
        debug: true,
        params: currentParams,
        meta: { rowCount: meta.rowCount, error: meta.error, sample: meta.rows.slice(0, 2) },
        google: { rowCount: google.rowCount, error: google.error, sample: google.rows.slice(0, 2) },
        shopify: {
          allRowCount: shopifyAll.rowCount,
          shopifySourceRows: shopifyRows.length,
          error: shopifyAll.error,
          nonNullFields,
          sample: shopifyRows.slice(0, 3),
        },
      });
    }

    const isShortTf = tf === 'today' || tf === 'yesterday';
    // Cleo (and deep links) ask for today as a CUSTOM range (today->today);
    // the live spend overlays must fire there too, or those callers get
    // fresh revenue over stale spend and an inflated MER.
    const isTodayRange = tf === 'today' || (currentParams.date_from === todayStr && currentParams.date_to === todayStr);

    // ── Kick every independent upstream call off NOW, in parallel.
    // These used to run sequentially after the Windsor aggregate, stacking
    // 20-40s of wall time onto the live view; they only get AWAITED at the
    // point their result is applied.
    const shopifyLivePromise = fetchShopifyDaily(currentParams.date_from, currentParams.date_to)
      .then(rows => ({ rows, err: null as string | null }))
      .catch((e: unknown) => ({ rows: [] as Awaited<ReturnType<typeof fetchShopifyDaily>>, err: String(e instanceof Error ? e.message : e) }));
    const ordersCheckPromise = oneDayRecent(currentParams.date_from, currentParams.date_to)
      ? fetchOrdersApiDay(currentParams.date_to).catch(() => null) : Promise.resolve(null);
    const metaLivePromise = isTodayRange ? fetchMetaToday().catch(() => null) : Promise.resolve(null);
    // Snap: direct Marketing API when SNAP_* creds are set; otherwise
    // Windsor's per-platform live endpoint (fresher than the general feed).
    const snapLivePromise = isTodayRange && hasPlatform('snapchat')
      ? fetchSnapToday()
          .then(async r => {
            if (r) return r;
            const { fetchSnapDailyFromWindsor } = await import('@/src/lib/tiktokLive');
            const days = await fetchSnapDailyFromWindsor(currentParams.date_from, currentParams.date_to);
            const d = days?.find(x => x.date === currentParams.date_from) ?? days?.[days.length - 1];
            return d ? { spend: d.spend, revenue: d.revenue } : null;
          })
          .catch(() => null)
      : Promise.resolve(null);
    // TikTok has no direct-API hookup — Windsor's per-platform endpoint is
    // the freshest available source for today.
    const tiktokLivePromise = isTodayRange && hasPlatform('tiktok')
      ? (async () => {
          const { fetchTiktokDaily } = await import('@/src/lib/tiktokLive');
          const days = await fetchTiktokDaily(currentParams.date_from, currentParams.date_to);
          const d = days?.find(x => x.date === currentParams.date_from) ?? days?.[days.length - 1];
          return d ? { spend: d.spend, revenue: d.revenue } : null;
        })().catch(() => null)
      : Promise.resolve(null);
    // Pinterest: the Pinterest Ads API when connected (Ads Manager's own
    // numbers), else Windsor's per-platform endpoint, same treatment as TikTok.
    const pinterestLivePromise = isTodayRange && hasPlatform('pinterest')
      ? (async () => {
          const { fetchPinterestDailyLive } = await import('@/src/lib/tiktokLive');
          const live = await fetchPinterestDailyLive(currentParams.date_from, currentParams.date_to);
          const days = live?.days;
          const d = days?.find(x => x.date === currentParams.date_from) ?? days?.[days.length - 1];
          return d ? { spend: d.spend, revenue: d.revenue } : null;
        })().catch(() => null)
      : Promise.resolve(null);
    const shopifySplitPromise = fetchShopifyCustomerSplit(currentParams.date_from, currentParams.date_to).catch(() => null);
    const creditSpendBeforePromise = (async () => {
      const { AD_CREDITS } = await import('@/src/lib/adCredits');
      const out: Record<string, number> = {};
      for (const credit of AD_CREDITS) {
        if (credit.platform !== 'snapchat' || currentParams.date_to < credit.from) continue;
        if (currentParams.date_from > credit.from && isBigQueryConfigured()) {
          try {
            const { runQuery, getDataset } = await import('@/src/lib/bigquery');
            const rows = await runQuery<{ spend: number | null }>(
              `SELECT SUM(CAST(spend AS FLOAT64)) AS spend FROM \`${getDataset()}.snapchat_ads\`
               WHERE date >= @cf AND date < @df`,
              { cf: credit.from, df: currentParams.date_from }
            );
            out[credit.from] = Number(rows?.[0]?.spend || 0);
          } catch { /* table missing — assume nothing consumed */ }
        }
      }
      return out;
    })();

    const [initialRows, customerSplit] = await Promise.all([
      fetchAllRows(currentParams),
      fetchCustomerSplit(currentParams),
    ]);
    let currentRows = initialRows;

    // Fallback for today/yesterday with no data: use most recent available
    let latestAvailableDate: string | null = null;
    if (currentRows.filter(r => !String(r.source || '').includes('shopify')).length === 0 && isShortTf) {
      const recentRows = await fetchAllRows({ date_preset: 'last_7dT' });
      if (recentRows.length > 0) {
        const dates = recentRows.map(r => String(r.date || '').split('T')[0]).filter(Boolean).sort();
        latestAvailableDate = dates[dates.length - 1];
        currentRows = recentRows.filter(r => String(r.date || '').split('T')[0] === latestAvailableDate);
      }
    }

    const current = aggregateRows(currentRows);

    // For today/yesterday, override Shopify revenue/orders with a direct
    // ShopifyQL query — Windsor's sync delay means the /all endpoint lags
    // by up to an hour, while Shopify's own API is always live.
    let shopifyLiveError: string | null = null;
    if (!latestAvailableDate) {
      let { rows: shopifyLive, err } = await shopifyLivePromise;
      shopifyLiveError = err;
      if (shopifyLive.length === 0) {
        // Per-day query failed or was empty — one cheap totals call keeps the
        // headline numbers (net sales incl. return fees) Shopify's own.
        try {
          const t = await fetchShopifyTotals(currentParams.date_from, currentParams.date_to);
          if (t && (t.orders > 0 || t.totalSales > 0)) { shopifyLive = [t]; shopifyLiveError = null; }
        } catch (e: unknown) { shopifyLiveError = `${err ? err + ' / ' : ''}${e instanceof Error ? e.message : String(e)}`; }
      }
      if (shopifyLive.length > 0) {
        const liveRevenue = shopifyLive.reduce((s, d) => s + d.totalSales, 0);
        const liveOrders = shopifyLive.reduce((s, d) => s + d.orders, 0);
        const liveNetSales = shopifyLive.reduce((s, d) => s + d.netSales, 0); // incl. return fees when the profile keeps them
        const liveReturnFees = shopifyLive.reduce((s, d) => s + d.returnFees, 0);
        const liveGld = shopifyLive.reduce((s, d) => s + (d.grossLessDiscounts || 0), 0);
        const liveMerSales = merBasis() === 'gross_less_discounts' ? (liveGld || liveNetSales || liveRevenue) : (liveNetSales || liveRevenue);
        const liveAovBasis = shopifyLive.reduce((s, d) => s + d.aovBasis, 0);
        if (liveRevenue > 0 || liveOrders > 0) {
          current.metrics.totalRevenue = Math.round((revenueBasis() === 'net' ? liveNetSales : liveGld) || liveRevenue);
          current.metrics.totalSales = Math.round(liveRevenue);
          current.metrics.grossLessDiscounts = Math.round(liveGld);
          current.metrics.netSales = Math.round(liveNetSales || liveRevenue);
          current.metrics.merNetSales = Math.round(liveMerSales);
          current.metrics.merBasis = merBasis();
          current.metrics.returnFees = Math.round(liveReturnFees);
          current.metrics.totalOrders = liveOrders;
          // Live ShopifyQL revenue IS Shopify revenue — without this the UI kept
          // showing "Shopify hasn't synced" next to real live numbers.
          current.revenueSource = 'shopify';
          // Shopify's AOV basis (net before returns) so it matches Shopify's report.
          current.metrics.aov = liveOrders > 0
            ? Math.round(((liveAovBasis > 0 ? liveAovBasis : liveNetSales - liveReturnFees) / liveOrders) * 100) / 100 : 0;
          current.metrics.mer = current.metrics.totalAdSpend > 0
            ? Math.round((liveMerSales / current.metrics.totalAdSpend) * 100) / 100 : 0;
          if (current.revenueData.length > 0) {
            current.revenueData[0].revenue = Math.round((revenueBasis() === 'net' ? liveNetSales : liveGld) || liveRevenue);
            current.revenueData[0].orders = liveOrders;
          } else {
            current.revenueData = [{ date: currentParams.date_from, revenue: Math.round((revenueBasis() === 'net' ? liveNetSales : liveGld) || liveRevenue), totalSales: Math.round(liveRevenue), netSales: Math.round(liveNetSales || liveRevenue), ...(merBasis() === 'gross_less_discounts' ? { grossLessDiscounts: Math.round(liveMerSales) } : {}), orders: liveOrders, adSpend: current.metrics.totalAdSpend }];
          }
        }
      }

      // Under heavy order volume (Black Friday) the analytics feed trails
      // the admin even when it answers. When the Orders API shows 15%+ more
      // orders for the day, rebuild the headlines from the orders themselves.
      const ordersCheck = await ordersCheckPromise;
      const liveBar = isTodayRange ? 1 : 1.15; // today: the real-time count simply wins
      if (ordersCheck && ordersCheck.orders > current.metrics.totalOrders * liveBar) {
        const merSales = ordersCheck.netPlaced;
        current.metrics.totalRevenue = Math.round(ordersCheck.netPlaced);
        current.metrics.totalSales = Math.round(ordersCheck.totalSales);
        current.metrics.grossLessDiscounts = Math.round(ordersCheck.netPlaced);
        current.metrics.netSales = Math.round(ordersCheck.netPlaced);
        current.metrics.merNetSales = Math.round(merSales);
        current.metrics.merBasis = merBasis();
        current.metrics.returnFees = 0;
        current.metrics.totalOrders = ordersCheck.orders;
        current.revenueSource = 'shopify';
        current.metrics.aov = ordersCheck.orders > 0 ? Math.round((ordersCheck.netPlaced / ordersCheck.orders) * 100) / 100 : 0;
        current.metrics.mer = current.metrics.totalAdSpend > 0 ? Math.round((merSales / current.metrics.totalAdSpend) * 100) / 100 : 0;
        if (current.revenueData.length > 0) {
          current.revenueData[0].revenue = Math.round(ordersCheck.netPlaced);
          current.revenueData[0].orders = ordersCheck.orders;
        } else {
          current.revenueData = [{ date: currentParams.date_from, revenue: Math.round(ordersCheck.netPlaced), totalSales: Math.round(ordersCheck.totalSales), netSales: Math.round(ordersCheck.netPlaced), orders: ordersCheck.orders, adSpend: current.metrics.totalAdSpend }];
        }
      }
    }

    // Marketplace channels (Nordstrom) are excluded from every Shopify query
    // above; fetch their totals so the Overview can say what was left out.
    try {
      const mk = await fetchMarketplaceTotals(currentParams.date_from, currentParams.date_to);
      if (mk.length) (current.metrics as unknown as Record<string, unknown>).marketplaces = mk;
    } catch { /* note simply stays hidden */ }

    // For "today", overlay live Meta spend from the Graph API — Windsor's
    // intraday sync lags by up to an hour, so the Overview otherwise shows a
    // lower Meta number than Ads Manager. (Same overlay Ad Performance uses.)
    if (isTodayRange && !latestAvailableDate) {
      const metaLive = await metaLivePromise;
      if (metaLive && metaLive.spend >= current.metrics.metaSpend) {
        const spendDelta = metaLive.spend - current.metrics.metaSpend;
        current.metrics.metaSpend = Math.round(metaLive.spend * 100) / 100;
        current.metrics.totalAdSpend = Math.round((current.metrics.totalAdSpend + spendDelta) * 100) / 100;
        if (metaLive.revenue > 0) current.metrics.metaRevenue = Math.round(metaLive.revenue);
        current.metrics.mer = current.metrics.totalAdSpend > 0
          ? Math.round(((current.metrics.merNetSales ?? current.metrics.netSales ?? current.metrics.totalRevenue) / current.metrics.totalAdSpend) * 100) / 100 : 0;
        if (current.revenueData.length > 0) {
          current.revenueData[0].adSpend = Math.round(current.metrics.totalAdSpend);
        }
      }
    }

    // Same live overlay for Snapchat — Windsor's snapchat connector lags
    // intraday by hours, which materially understates today's spend/MER.
    if (isTodayRange && !latestAvailableDate) {
      const snapLive = await snapLivePromise;
      if (snapLive && snapLive.spend >= current.metrics.snapchatSpend) {
        const spendDelta = snapLive.spend - current.metrics.snapchatSpend;
        current.metrics.snapchatSpend = Math.round(snapLive.spend * 100) / 100;
        current.metrics.totalAdSpend = Math.round((current.metrics.totalAdSpend + spendDelta) * 100) / 100;
        if (snapLive.revenue > 0) current.metrics.snapchatRevenue = Math.round(snapLive.revenue);
        current.metrics.mer = current.metrics.totalAdSpend > 0
          ? Math.round(((current.metrics.merNetSales ?? current.metrics.netSales ?? current.metrics.totalRevenue) / current.metrics.totalAdSpend) * 100) / 100 : 0;
        if (current.revenueData.length > 0) {
          current.revenueData[0].adSpend = Math.round(current.metrics.totalAdSpend);
        }
      }
    }

    // Same live overlay for TikTok — Windsor's per-platform endpoint is
    // fresher than the general intraday feed that otherwise understates
    // today's TikTok spend by hours.
    if (isTodayRange && !latestAvailableDate) {
      const ttLive = await tiktokLivePromise;
      if (ttLive && ttLive.spend >= (current.metrics.tiktokSpend ?? 0)) {
        const spendDelta = ttLive.spend - (current.metrics.tiktokSpend ?? 0);
        current.metrics.tiktokSpend = Math.round(ttLive.spend * 100) / 100;
        current.metrics.totalAdSpend = Math.round((current.metrics.totalAdSpend + spendDelta) * 100) / 100;
        if (ttLive.revenue > 0) current.metrics.tiktokRevenue = Math.round(ttLive.revenue);
        current.metrics.mer = current.metrics.totalAdSpend > 0
          ? Math.round(((current.metrics.merNetSales ?? current.metrics.netSales ?? current.metrics.totalRevenue) / current.metrics.totalAdSpend) * 100) / 100 : 0;
        if (current.revenueData.length > 0) {
          current.revenueData[0].adSpend = Math.round(current.metrics.totalAdSpend);
        }
      }
    }

    // Same live overlay for Pinterest.
    if (isTodayRange && !latestAvailableDate) {
      const pinLive = await pinterestLivePromise;
      if (pinLive && pinLive.spend >= (current.metrics.pinterestSpend ?? 0)) {
        const spendDelta = pinLive.spend - (current.metrics.pinterestSpend ?? 0);
        current.metrics.pinterestSpend = Math.round(pinLive.spend * 100) / 100;
        current.metrics.totalAdSpend = Math.round((current.metrics.totalAdSpend + spendDelta) * 100) / 100;
        if (pinLive.revenue > 0) current.metrics.pinterestRevenue = Math.round(pinLive.revenue);
        current.metrics.mer = current.metrics.totalAdSpend > 0
          ? Math.round(((current.metrics.merNetSales ?? current.metrics.netSales ?? current.metrics.totalRevenue) / current.metrics.totalAdSpend) * 100) / 100 : 0;
        if (current.revenueData.length > 0) {
          current.revenueData[0].adSpend = Math.round(current.metrics.totalAdSpend);
        }
      }
    }

    // Platform ad credits (Snap's $7.5K): promo spend isn't real cash out, so
    // MER divides by NET spend. Prior consumption since the credit start is
    // summed from BigQuery when available; otherwise assumed zero (fresh credit).
    {
      const { AD_CREDITS, creditAppliedInRange } = await import('@/src/lib/adCredits');
      const spendBeforeMap = await creditSpendBeforePromise;
      let applied = 0;
      for (const credit of AD_CREDITS) {
        if (credit.platform !== 'snapchat' || currentParams.date_to < credit.from) continue;
        const spendBefore = spendBeforeMap[credit.from] ?? 0;
        applied += creditAppliedInRange(credit, spendBefore, current.metrics.snapchatSpend ?? 0, currentParams.date_to);
      }
      if (applied > 0) {
        current.metrics.adCreditApplied = Math.round(applied * 100) / 100;
        current.metrics.netAdSpend = Math.max(0, Math.round((current.metrics.totalAdSpend - applied) * 100) / 100);
        current.metrics.mer = current.metrics.netAdSpend > 0
          ? Math.round(((current.metrics.merNetSales ?? current.metrics.netSales ?? current.metrics.totalRevenue) / current.metrics.netAdSpend) * 100) / 100 : 0;
      }
    }

    // Overlay new vs returning customer counts from the joined
    // Orders + Customers queries
    const splitDays = Object.values(customerSplit.byDate);
    if (splitDays.length > 0) {
      const newCust = splitDays.reduce((s, d) => s + d.newCustomers, 0);
      const retCust = splitDays.reduce((s, d) => s + d.returningCustomers, 0);
      const splitTotal = newCust + retCust;
      current.metrics.newCustomers = newCust;
      current.metrics.returningCustomers = retCust;
      current.metrics.pctNew = splitTotal > 0 ? Math.round((newCust / splitTotal) * 1000) / 10 : 0;
      current.metrics.pctReturning = splitTotal > 0 ? Math.round((retCust / splitTotal) * 1000) / 10 : 0;
    }

    // Override with live Shopify customer split — must run AFTER the Windsor
    // splitDays overlay above, otherwise Windsor's stale data overwrites it.
    if (!latestAvailableDate) {
      const shopifySplit = await shopifySplitPromise;
      if (shopifySplit) {
        const splitTotal = shopifySplit.newCustomers + shopifySplit.returningCustomers;
        current.metrics.newCustomers = shopifySplit.newCustomers;
        current.metrics.returningCustomers = shopifySplit.returningCustomers;
        current.metrics.newCustomerRevenue = Math.round(shopifySplit.newRevenue);
        current.metrics.returningCustomerRevenue = Math.round(shopifySplit.returningRevenue);
        current.metrics.pctNew = splitTotal > 0 ? Math.round((shopifySplit.newCustomers / splitTotal) * 1000) / 10 : 0;
        current.metrics.pctReturning = splitTotal > 0 ? Math.round((shopifySplit.returningCustomers / splitTotal) * 1000) / 10 : 0;
      }
    }

    let priorPeriod = null;
    let priorLabel = '';

    if (withCompare) {
      let priorParams: Record<string, string>;
      if (compareMode !== 'prior') {
        const pr = priorRangeFor(compareMode, isCustom ? 'custom' : tf, currentParams.date_from, currentParams.date_to);
        priorParams = { date_from: pr.from, date_to: pr.to };
        priorLabel = pr.label;
      } else if (isCustom && dateFrom && dateTo) {
        const days = Math.round((new Date(dateTo).getTime() - new Date(dateFrom).getTime()) / 86400000) + 1;
        const priorTo = addDays(dateFrom, -1);
        const priorFrom = addDays(dateFrom, -days);
        priorParams = { date_from: priorFrom, date_to: priorTo };
        priorLabel = `${priorFrom} – ${priorTo}`;
      } else {
        const prior = buildPriorParams(tf, todayStr, yesterdayStr);
        priorParams = prior.params;
        priorLabel = prior.label;
      }

      const priorRows = await fetchAllRows(priorParams);
      const priorAgg = aggregateRows(priorRows);

      // The prior window is a fully separate date range (buildPriorParams /
      // the custom-range math above) — use its aggregate as-is. The old
      // "priorAgg minus current" subtraction here dated from when prior
      // presets overlapped the current period and badly inflated deltas
      // (e.g. Today vs yesterday-minus-today).
      priorPeriod = {
        totalRevenue: priorAgg.metrics.totalRevenue,
        totalAdSpend: priorAgg.metrics.totalAdSpend,
        totalOrders: priorAgg.metrics.totalOrders,
        aov: priorAgg.metrics.aov,
        mer: priorAgg.metrics.mer,
        metaSpend: priorAgg.metrics.metaSpend,
        googleSpend: priorAgg.metrics.googleSpend,
        newCustomers: priorAgg.metrics.newCustomers,
        returningCustomers: priorAgg.metrics.returningCustomers,
      };
    }

    return NextResponse.json(forPartner({
      source: 'windsor_live',
      timeframe: tf,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      revenueSource: current.revenueSource,
      metrics: current.metrics,
      revenueData: current.revenueData,
      ...(latestAvailableDate ? { dataLag: true, latestAvailableDate } : {}),
      ...(shopifyLiveError && current.metrics.totalRevenue === 0 ? { shopifyLiveError } : {}),
      ...(priorPeriod ? { priorPeriod, priorLabel, compareMode } : {}),
      ...(lastWindsorError ? { adsError: `Windsor API error: ${lastWindsorError} — if the API key was rotated, update WINDSOR_API_KEY in Vercel and redeploy.` } : {}),
    }, await partnerSession()), { headers: (current.metrics.totalOrders === 0 || current.revenueSource !== 'shopify' || latestAvailableDate) ? cacheHeaders(true) : cacheHeaders(includesToday) });

  } catch (err) {
    return NextResponse.json({
      source: 'error',
      error: err instanceof Error ? err.message : 'Unknown error',
      timeframe: tf,
      metrics: null,
      revenueData: [],
    });
  }
}
