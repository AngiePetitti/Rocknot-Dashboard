// Marketplace channel tab (e.g. Nordstrom dropship): everything Shopify's
// sales report knows about ONE sales_channel, next to the online store for
// context. All figures are Shopify Analytics' own, filtered by channel.
import { getClient, marketplaceByKey, marketplaces, MarketplaceChannel } from '@/src/lib/client';
import { shopifyql, trafficConfigured, Row } from '@/src/lib/traffic';
import { addDays, todayPst } from '@/src/lib/timeframes';

const num = (v: string | undefined) => { const n = parseFloat(v || '0'); return Number.isFinite(n) ? n : 0; };
const lit = (s: string) => `'${s.replace(/'/g, "\\'")}'`;

export interface ChannelTotals {
  orders: number; gross: number; discounts: number; returns: number; net: number; totalSales: number;
  aov: number; customers: number; returningCustomers: number;
}
export interface ChannelDay { date: string; orders: number; gross: number; returns: number; net: number }
export interface ChannelBreakdownRow { label: string; orders: number; gross: number; returns: number; net: number }
export interface ChannelData {
  channel: MarketplaceChannel;
  range: { from: string; to: string };
  totals: ChannelTotals;
  store: ChannelTotals;
  allNet: number;
  /** Gross sold inside the return window (sales that can still come back). */
  openWindow: { from: string; gross: number; orders: number } | null;
  daily: ChannelDay[];
  byLine: ChannelBreakdownRow[];
  byProduct: ChannelBreakdownRow[];
  bySize: ChannelBreakdownRow[];
  byRegion: ChannelBreakdownRow[];
  economics: {
    commissionPct: number | null; commission: number | null;
    /** Partner's per-return charge and the returns it was applied to. */
    returnFee: number | null; returnCount: number | null; returnCharges: number | null;
    /** 'items' = Shopify's returned item quantity; 'estimated' = return dollars ÷ average gross per order. */
    returnCountBasis: 'items' | 'estimated' | null;
    cogsPct: number | null; cogs: number | null;
    contribution: number | null; contributionPct: number | null;
  };
  prior?: { range: { from: string; to: string }; totals: ChannelTotals; store: ChannelTotals } | null;
  /** In-range repeat buying within the channel, from the Orders API; null when the range is too large to scan. */
  repeat?: { buyers: number; repeatBuyers: number } | null;
  /** New vs returning buyers per calendar month (last 6 months, regardless of the selected range). */
  monthly?: ChannelMonth[] | null;
  errors: string[];
}

// Buyers who ordered 2+ times from THIS channel inside the range, counted
// straight from the Orders API (ShopifyQL cannot group by customer). Bails to
// null past ~5,000 total store orders rather than report from a partial scan.
async function fetchChannelRepeat(sourceMatch: string, from: string, to: string): Promise<{ buyers: number; repeatBuyers: number } | null> {
  try {
    const { adminGraphql } = await import('@/src/lib/shopifyAdmin');
    const match = new RegExp(sourceMatch, 'i');
    const counts = new Map<string, number>();
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      const r: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ sourceName: string | null; test: boolean; cancelledAt: string | null; customer: { id: string } | null }> } } = await adminGraphql(
        `query($q: String!, $after: String) { orders(first: 250, after: $after, query: $q) {
           pageInfo { hasNextPage endCursor }
           nodes { sourceName test cancelledAt customer { id } } } }`,
        { q: `created_at:>=${from} created_at:<=${to}`, after }, 20000);
      for (const o of r.orders.nodes) {
        if (o.test || o.cancelledAt || !match.test(o.sourceName || '')) continue;
        const cid = o.customer?.id;
        if (cid) counts.set(cid, (counts.get(cid) || 0) + 1);
      }
      if (!r.orders.pageInfo.hasNextPage) break;
      if (page === 19) return null; // range too big for an honest count
      after = r.orders.pageInfo.endCursor;
    }
    let repeatBuyers = 0;
    counts.forEach(c => { if (c >= 2) repeatBuyers += 1; });
    return { buyers: counts.size, repeatBuyers };
  } catch { return null; }
}

export interface ChannelMonth { month: string; customers: number; newCustomers: number; returningCustomers: number; orders: number; net: number }

// New vs returning buyers per calendar month for the channel, last 6 months.
// Two plain TIMESERIES queries (all buyers, then first-time only) — combining
// GROUP BY customer_type with TIMESERIES is flaky across ShopifyQL versions.
async function fetchChannelMonthly(W: string): Promise<ChannelMonth[] | null> {
  const today = todayPst();
  const start = `${today.slice(0, 7)}-01`;
  const d = new Date(`${start}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 5);
  const from = d.toISOString().slice(0, 10);
  try {
    const [all, firsts] = await Promise.all([
      shopifyql(`FROM sales SHOW orders, net_sales, customers ${W} TIMESERIES month SINCE ${from} UNTIL ${today}`),
      shopifyql(`FROM sales SHOW customers ${W} AND customer_type = 'First-time' TIMESERIES month SINCE ${from} UNTIL ${today}`),
    ]);
    const newBy = new Map<string, number>();
    for (const r of firsts) newBy.set(String(r.month || '').slice(0, 7), Math.round(num(r.customers)));
    const out = all.map(r => {
      const month = String(r.month || '').slice(0, 7);
      const customers = Math.round(num(r.customers));
      const nw = Math.min(customers, newBy.get(month) || 0);
      return { month, customers, newCustomers: nw, returningCustomers: Math.max(0, customers - nw), orders: Math.round(num(r.orders)), net: num(r.net_sales) };
    }).filter(m => m.month);
    return out.some(m => m.customers > 0) ? out : null;
  } catch { return null; }
}

const TOTAL_FIELDS = 'orders, gross_sales, discounts, returns, net_sales, total_sales, average_order_value, customers, returning_customers';
function totalsOf(rows: Row[]): ChannelTotals {
  const r = rows[0] || {};
  return {
    orders: Math.round(num(r.orders)), gross: num(r.gross_sales), discounts: Math.abs(num(r.discounts)), returns: Math.abs(num(r.returns)),
    net: num(r.net_sales), totalSales: num(r.total_sales), aov: num(r.average_order_value),
    customers: Math.round(num(r.customers)), returningCustomers: Math.round(num(r.returning_customers)),
  };
}
const EMPTY: ChannelTotals = { orders: 0, gross: 0, discounts: 0, returns: 0, net: 0, totalSales: 0, aov: 0, customers: 0, returningCustomers: 0 };
const breakdown = (labelKey: string) => (rows: Row[]): ChannelBreakdownRow[] => rows.map(r => ({
  label: r[labelKey] || '(none)', orders: Math.round(num(r.orders)), gross: num(r.gross_sales), returns: Math.abs(num(r.returns)), net: num(r.net_sales),
}));

export function channelConfigured(): boolean { return trafficConfigured(); }

// Returned item count for the channel: Shopify's sales schema names it
// quantity_returned (paired with quantity_ordered); older schema versions used
// returned_item_quantity. Either failing just means the count is estimated.
async function returnedQuantity(where: string, range: string): Promise<number | null> {
  for (const f of ['quantity_returned', 'returned_item_quantity']) {
    try {
      const rows = await shopifyql(`FROM sales SHOW ${f} ${where} ${range}`);
      if (rows.length && rows[0]?.[f] != null) return Math.abs(Math.round(num(rows[0][f])));
    } catch { /* try the next name */ }
  }
  return null;
}

export async function fetchChannel(key: string, from: string, to: string, prior?: { from: string; to: string } | null): Promise<ChannelData | null> {
  const channel = marketplaceByKey(key);
  if (!channel) return null;
  const errors: string[] = [];
  const W = `WHERE sales_channel = ${lit(channel.shopifyChannel)}`;
  const S = `WHERE sales_channel = 'Online Store'`;
  const range = `SINCE ${from} UNTIL ${to}`;
  const q = async <T,>(label: string, ql: string, map: (rows: Row[]) => T, empty: T): Promise<T> => {
    try { return map(await shopifyql(ql)); } catch (e) { errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`); return empty; }
  };
  // Sales still inside the return window: from (today − window) to today,
  // regardless of the selected range — these can still come back.
  const today = todayPst();
  const openFrom = addDays(today, -channel.returnWindowDays);

  const [totals, store, all, open, daily, byLine, byProduct, bySize, byRegion, priorTotals, priorStore, returnedItems, repeat] = await Promise.all([
    q('totals', `FROM sales SHOW ${TOTAL_FIELDS} ${W} ${range}`, totalsOf, EMPTY),
    q('store', `FROM sales SHOW ${TOTAL_FIELDS} ${S} ${range}`, totalsOf, EMPTY),
    q('all', `FROM sales SHOW net_sales ${range}`, rows => num(rows[0]?.net_sales), 0),
    q('open window', `FROM sales SHOW orders, gross_sales ${W} SINCE ${openFrom} UNTIL ${today}`, rows => ({ from: openFrom, gross: num(rows[0]?.gross_sales), orders: Math.round(num(rows[0]?.orders)) }), null as { from: string; gross: number; orders: number } | null),
    q('daily', `FROM sales SHOW orders, gross_sales, returns, net_sales ${W} TIMESERIES day ${range}`, rows => rows.map(r => ({
      date: String(r.day || '').slice(0, 10), orders: Math.round(num(r.orders)), gross: num(r.gross_sales), returns: Math.abs(num(r.returns)), net: num(r.net_sales),
    })), [] as ChannelDay[]),
    q('lines', `FROM sales SHOW orders, gross_sales, returns, net_sales GROUP BY product_type ${W} ${range} ORDER BY gross_sales DESC LIMIT 12`, breakdown('product_type'), [] as ChannelBreakdownRow[]),
    q('products', `FROM sales SHOW orders, gross_sales, returns, net_sales GROUP BY product_title ${W} ${range} ORDER BY gross_sales DESC LIMIT 15`, breakdown('product_title'), [] as ChannelBreakdownRow[]),
    q('sizes', `FROM sales SHOW orders, gross_sales, returns, net_sales GROUP BY product_variant_title ${W} ${range} ORDER BY gross_sales DESC LIMIT 14`, breakdown('product_variant_title'), [] as ChannelBreakdownRow[]),
    q('regions', `FROM sales SHOW orders, gross_sales, returns, net_sales GROUP BY shipping_region ${W} ${range} ORDER BY gross_sales DESC LIMIT 10`, breakdown('shipping_region'), [] as ChannelBreakdownRow[]),
    prior ? q('prior', `FROM sales SHOW ${TOTAL_FIELDS} ${W} SINCE ${prior.from} UNTIL ${prior.to}`, totalsOf, null as ChannelTotals | null) : Promise.resolve(null),
    prior ? q('prior store', `FROM sales SHOW ${TOTAL_FIELDS} ${S} SINCE ${prior.from} UNTIL ${prior.to}`, totalsOf, null as ChannelTotals | null) : Promise.resolve(null),
    // Count of returns for the partner's per-return charge (one pair per order,
    // so returned items ≈ returns). Falls back to an estimate when unavailable.
    channel.returnFee != null ? returnedQuantity(W, range) : Promise.resolve(null),
    fetchChannelRepeat(channel.sourceMatch, from, to),
  ]);
  const monthly = await fetchChannelMonthly(W);

  // Contribution: net after returns − marketplace commission − cost of goods.
  // Commission comes from the profile (null until Kailee confirms the rate).
  // COGS is charged on the units actually CONSUMED (per Angie, Dec 1 2026):
  // gross sales minus the share of returns that come back restockable
  // (returnsRestockablePct, default 85%). A returned pair that goes back on
  // the shelf cost nothing net; a kept or unsellable one did.
  const gm = getClient().finance.grossMarginPct;
  const cogsPct = gm != null ? 100 - gm : null;
  const commission = channel.commissionPct != null ? totals.net * channel.commissionPct / 100 : null;
  // Per-return charge: Shopify's returned item count when it answers, else
  // return dollars ÷ average gross per order (labelled as an estimate).
  const avgGrossPerOrder = totals.orders > 0 ? totals.gross / totals.orders : 0;
  const returnCount = channel.returnFee == null ? null : returnedItems != null ? returnedItems : (avgGrossPerOrder > 0 ? Math.round(totals.returns / avgGrossPerOrder) : 0);
  const returnCountBasis = channel.returnFee == null ? null : returnedItems != null ? 'items' as const : 'estimated' as const;
  const returnCharges = channel.returnFee != null && returnCount != null ? returnCount * channel.returnFee : null;
  const restockPct = getClient().finance.returnsRestockablePct ?? 85;
  const consumed = Math.max(0, totals.gross - totals.returns * restockPct / 100);
  const cogs = cogsPct != null ? consumed * cogsPct / 100 : null;
  const contribution = totals.net - (commission ?? 0) - (returnCharges ?? 0) - (cogs ?? 0);
  const economics = {
    commissionPct: channel.commissionPct, commission,
    returnFee: channel.returnFee, returnCount, returnCharges, returnCountBasis,
    cogsPct, cogs,
    contribution: cogs != null ? contribution : null,
    contributionPct: cogs != null && totals.net > 0 ? Math.round((contribution / totals.net) * 1000) / 10 : null,
  };

  return {
    channel, range: { from, to }, totals, store, allNet: all,
    openWindow: open, daily, byLine, byProduct, bySize, byRegion, economics, repeat, monthly,
    prior: prior && priorTotals && priorStore ? { range: prior, totals: priorTotals, store: priorStore } : null,
    errors,
  };
}

/** Net / total sales and orders per marketplace channel for the range — what the
 *  store-only MER card subtracts from the all-channel figures. [] when none. */
export interface MarketplaceTotals { key: string; label: string; netSales: number; totalSales: number; orders: number; returnFees: number; /** Counted in MER (profile countInMer or countInSales). */ inMer: boolean; /** Already inside the Overview's sales figures (profile countInSales). */ inSales: boolean }
// Memoized for 10 minutes per range: these side-cards fire one ShopifyQL
// query PER channel on every Overview load and were crowding the main sales
// query out of Shopify's analytics rate limit (the recurring stale-yesterday
// bug on Rocknot, which has two channels).
const mkMemo = new Map<string, { t: number; data: MarketplaceTotals[] }>();
export async function fetchMarketplaceTotals(from: string, to: string): Promise<MarketplaceTotals[]> {
  const list = marketplaces();
  if (!list.length || !trafficConfigured()) return [];
  const memoKey = `${getClient().id}|${from}|${to}`;
  const hit = mkMemo.get(memoKey);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.data;
  const out = await Promise.all(list.map(async m => {
    try {
      const rows = await shopifyql(`FROM sales SHOW orders, net_sales, total_sales, return_fees WHERE sales_channel = ${lit(m.shopifyChannel)} SINCE ${from} UNTIL ${to}`, 12000);
      const r = rows[0] || {};
      return { key: m.key, label: m.label, netSales: num(r.net_sales), totalSales: num(r.total_sales), orders: Math.round(num(r.orders)), returnFees: Math.abs(num(r.return_fees)), inMer: Boolean(m.countInMer || m.countInSales), inSales: Boolean(m.countInSales) };
    } catch {
      return null;
    }
  }));
  const data = out.filter((x): x is MarketplaceTotals => x !== null);
  // Only memoize complete answers: a throttled run should retry next load.
  if (data.length === list.length) mkMemo.set(memoKey, { t: Date.now(), data });
  return data;
}

/**
 * Gross sales − discounts and orders of the marketplace channels kept OUT of
 * store sales (e.g. Kailee P's Nordstrom), so a page can show how its store
 * figure adds up to Shopify's all-channel total. [] when there are none.
 */
export async function fetchExcludedChannelSales(from: string, to: string): Promise<Array<{ key: string; label: string; revenue: number; orders: number }>> {
  const list = marketplaces().filter(m => !m.countInSales);
  if (!list.length || !trafficConfigured()) return [];
  const out = await Promise.all(list.map(async m => {
    try {
      const rows = await shopifyql(`FROM sales SHOW orders, gross_sales, discounts WHERE sales_channel = ${lit(m.shopifyChannel)} SINCE ${from} UNTIL ${to}`, 12000);
      const r = rows[0] || {};
      return { key: m.key, label: m.label, revenue: Math.round(num(r.gross_sales) - Math.abs(num(r.discounts))), orders: Math.round(num(r.orders)) };
    } catch {
      return null;
    }
  }));
  return out.filter((x): x is { key: string; label: string; revenue: number; orders: number } => x !== null);
}
