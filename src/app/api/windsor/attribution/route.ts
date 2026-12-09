import { NextRequest, NextResponse } from 'next/server';
import { isBigQueryConfigured } from '@/src/lib/bigquery';
import { getOverview } from '@/src/lib/bqOverview';
import { getAdsOverview } from '@/src/lib/bqAds';
import { cacheHeaders } from '@/src/lib/cacheHeaders';
import { mtdRange } from '@/src/lib/utils';
import { shopifyql, shopifyConfigured } from '@/src/lib/shopifyql';
import { storeOnlyWhere, usesDirectData, hasPlatform, getClient, revenueBasis } from '@/src/lib/client';
import { fetchShopifyChannelsDetailed, type ChannelFetch } from '@/src/lib/shopifyChannels';
import { fetchShopifyTotals } from '@/src/lib/bqOverview';
import { fetchMetaInsights } from '@/src/lib/metaLive';

export const dynamic = 'force-dynamic';

export interface AttributionData {
  platform: string;
  revenue: number;
  orders: number;
  spend: number;
  roas: number;
  costPerOrder: number;
  percentage: number;
  color: string;
}

/** Shopify's own order referrer: ONE bucket per order, so these add up to store revenue. */
export interface ReferrerRow {
  label: string;
  source: string;
  name: string;
  orders: number;
  netSales: number;
  percentage: number;
}

// Shopify records a single referrer per order (last touch), so this split
// is mutually exclusive and sums to the store's net sales — unlike the ad
// platforms' self-attribution above, which overlaps. "Direct" here is a real
// bucket (orders with no referrer), not a remainder.
async function fetchShopifyReferrers(from: string, to: string): Promise<ReferrerRow[]> {
  if (!shopifyConfigured()) return [];
  try {
    const rows = await shopifyql(
      `FROM sales SHOW orders, net_sales GROUP BY order_referrer_source, order_referrer_name ${storeOnlyWhere()} SINCE ${from} UNTIL ${to} ORDER BY net_sales DESC LIMIT 60`,
      { timeoutMs: 12000 },
    );
    const out: ReferrerRow[] = rows.map(r => {
      const source = String(r.order_referrer_source || '').trim();
      const name = String(r.order_referrer_name || '').trim();
      const label = source && name ? `${source} · ${name}` : (name || source || 'Direct (no referrer)');
      return { label, source, name, orders: Number(r.orders || 0), netSales: Math.round(Number(r.net_sales || 0)), percentage: 0 };
    }).filter(r => r.orders > 0 || r.netSales !== 0);
    const total = out.reduce((s, r) => s + r.netSales, 0) || 1;
    for (const r of out) r.percentage = Math.round((r.netSales / total) * 1000) / 10;
    return out;
  } catch {
    return [];
  }
}

// Shopify's one-channel-per-order split (paid vs organic, Klaviyo, social,
// a real Direct bucket). Only fetched for clients whose attribution reads
// Shopify's record rather than the platforms' claims.
function wantsShopifyChannels(): boolean {
  return getClient().ads.attributionBasis === 'shopify';
}
async function fetchChannelsIfWanted(from: string, to: string): Promise<ChannelFetch> {
  return wantsShopifyChannels() ? fetchShopifyChannelsDetailed(from, to) : { rows: [], column: null, errors: {} };
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

function rangeForTf(tfRaw: string, dateFrom: string, dateTo: string): { from: string; to: string } {
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const yesterdayStr = addDays(todayStr, -1);

  if (tfRaw === 'custom' && dateFrom && dateTo) return { from: dateFrom, to: dateTo };
  if (tfRaw === 'today') return { from: todayStr, to: todayStr };
  if (tfRaw === 'yesterday') return { from: yesterdayStr, to: yesterdayStr };
  if (tfRaw === '7d') return { from: addDays(todayStr, -7), to: todayStr };
  if (tfRaw === '14d') return { from: addDays(todayStr, -14), to: todayStr };
  if (tfRaw === '30d') return { from: addDays(todayStr, -30), to: todayStr };
  if (tfRaw === '3m') return { from: addDays(todayStr, -90), to: todayStr };
  if (tfRaw === '6m') return { from: addDays(todayStr, -180), to: todayStr };
  if (tfRaw === 'ytd') return { from: `${todayStr.split('-')[0]}-01-01`, to: todayStr };
  if (tfRaw === 'mtd') {
    const r = mtdRange(todayStr, yesterdayStr);
    return { from: r.from, to: r.to };
  }
  if (tfRaw === 'last_month') {
    const [y, m] = todayStr.split('-').map(Number);
    return {
      from: new Date(y, m - 2, 1).toLocaleDateString('en-CA'),
      to: new Date(y, m - 1, 0).toLocaleDateString('en-CA'),
    };
  }
  return { from: addDays(todayStr, -30), to: yesterdayStr };
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const tfRaw = searchParams.get('tf') || '30d';
  const dateFrom = searchParams.get('date_from') || '';
  const dateTo = searchParams.get('date_to') || '';

  // Direct-data clients: store totals from Shopify, platform claims straight
  // from each ad platform's API (Meta today), same response shape.
  if (usesDirectData()) {
    try {
      const range = rangeForTf(tfRaw, dateFrom, dateTo);
      const [totals, meta, referrers, channels] = await Promise.all([
        fetchShopifyTotals(range.from, range.to).catch(() => null),
        hasPlatform('meta') ? fetchMetaInsights(range.from, range.to, { level: 'account' }).catch(() => null) : Promise.resolve(null),
        fetchShopifyReferrers(range.from, range.to),
        fetchChannelsIfWanted(range.from, range.to),
      ]);
      const totalRevenue = Math.round(totals?.totalSales ?? 0);
      const totalOrders = totals?.orders ?? 0;
      const attribution: AttributionData[] = [];
      let attributedRevenue = 0, attributedOrders = 0, totalSpend = 0;
      if (meta?.length) {
        const spend = Math.round(meta.reduce((s, r) => s + r.spend, 0) * 100) / 100;
        const revenue = Math.round(meta.reduce((s, r) => s + r.revenue, 0));
        const orders = Math.round(meta.reduce((s, r) => s + r.purchases, 0));
        if (spend > 0 || revenue > 0) {
          attribution.push({ platform: 'Meta', revenue, orders, spend,
            roas: spend > 0 ? Math.round((revenue / spend) * 100) / 100 : 0,
            costPerOrder: orders > 0 ? Math.round((spend / orders) * 100) / 100 : 0, percentage: 0, color: '#818cf8' });
          attributedRevenue += revenue; attributedOrders += orders; totalSpend += spend;
        }
      }
      attribution.push({ platform: 'Direct / Other', revenue: Math.max(0, totalRevenue - attributedRevenue), orders: Math.max(0, totalOrders - attributedOrders), spend: 0, roas: 0, costPerOrder: 0, percentage: 0, color: '#96BF48' });
      const grandTotal = attribution.reduce((s, a) => s + a.revenue, 0) || 1;
      for (const a of attribution) a.percentage = Math.round((a.revenue / grandTotal) * 1000) / 10;
      const claimedPct = totalRevenue > 0 ? Math.round((attributedRevenue / totalRevenue) * 1000) / 10 : 0;
      return NextResponse.json({ source: 'direct_live', totalRevenue, totalSpend, attribution, claimedPct, referrers, channels: channels.rows, channelColumn: channels.column, channelsError: channels.column ? null : channels.errors, channelBasis: revenueBasis() }, { headers: cacheHeaders(tfRaw === 'today') });
    } catch (err) {
      return NextResponse.json({ source: 'error', error: String(err), attribution: [] });
    }
  }

  if (!isBigQueryConfigured()) {
    return NextResponse.json({ source: 'error', error: 'BigQuery not configured', attribution: [] });
  }

  try {
    const range = rangeForTf(tfRaw, dateFrom, dateTo);
    const [overview, ads, referrers, channels] = await Promise.all([
      getOverview(range.from, range.to),
      getAdsOverview(range.from, range.to).catch(() => ({ platforms: [], dailySpend: [] })),
      fetchShopifyReferrers(range.from, range.to),
      fetchChannelsIfWanted(range.from, range.to),
    ]);

    const totalRevenue = overview.metrics.totalRevenue;
    const totalOrders = overview.metrics.totalOrders;

    const platformConfig: Record<string, { revenue: number; color: string }> = {
      Meta: { revenue: overview.metrics.metaRevenue, color: '#818cf8' },
      Google: { revenue: overview.metrics.googleRevenue, color: '#34d399' },
      TikTok: { revenue: overview.metrics.tiktokRevenue, color: '#f472b6' },
      Snapchat: { revenue: overview.metrics.snapchatRevenue ?? 0, color: '#facc15' },
      Pinterest: { revenue: overview.metrics.pinterestRevenue ?? 0, color: '#fb7185' },
    };

    const spendByPlatform: Record<string, number> = {};
    for (const p of ads.platforms) spendByPlatform[p.platform] = p.spend;

    const attribution: AttributionData[] = [];
    let attributedRevenue = 0;
    let attributedOrders = 0;
    let totalSpend = 0;

    for (const p of ads.platforms) {
      const cfg = platformConfig[p.platform];
      if (!cfg) continue;
      const revenue = Math.round(cfg.revenue);
      const orders = Math.round(p.conversions);
      const spend = Math.round(p.spend * 100) / 100;
      const roas = spend > 0 ? Math.round((revenue / spend) * 100) / 100 : 0;
      const costPerOrder = orders > 0 ? Math.round((spend / orders) * 100) / 100 : 0;
      attributedRevenue += revenue;
      attributedOrders += orders;
      totalSpend += spend;
      attribution.push({ platform: p.platform, revenue, orders, spend, roas, costPerOrder, percentage: 0, color: cfg.color });
    }

    // Remainder after the platforms' own claims. Platforms overlap (each
    // counts the same order), so this can collapse to 0 even when Shopify
    // shows plenty of direct orders — see `referrers` for the real split.
    const directRevenue = Math.max(0, totalRevenue - attributedRevenue);
    const directOrders = Math.max(0, totalOrders - attributedOrders);
    attribution.push({ platform: 'Direct / Other', revenue: directRevenue, orders: directOrders, spend: 0, roas: 0, costPerOrder: 0, percentage: 0, color: '#96BF48' });

    const grandTotal = attribution.reduce((s, a) => s + a.revenue, 0) || 1;
    for (const a of attribution) {
      a.percentage = Math.round((a.revenue / grandTotal) * 1000) / 10;
    }
    const claimedPct = totalRevenue > 0 ? Math.round((attributedRevenue / totalRevenue) * 1000) / 10 : 0;

    return NextResponse.json({
      source: 'bigquery_live', totalRevenue, totalSpend, attribution,
      /** Combined platform-claimed revenue as % of store revenue (>100 = overlap). */
      claimedPct,
      referrers,
      /** Shopify's own one-channel-per-order split (clients on the Shopify attribution basis). */
      channels: channels.rows,
      channelColumn: channels.column,
      channelsError: channels.column ? null : channels.errors,
      channelBasis: revenueBasis(),
    }, { headers: cacheHeaders(tfRaw === 'today') });
  } catch (err) {
    return NextResponse.json({ source: 'error', error: String(err), attribution: [] });
  }
}
