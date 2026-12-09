import { NextRequest, NextResponse } from 'next/server';
import { getClient, revenueBasis, shopifyDomain, storeOnlyWhere } from '@/src/lib/client';
import { runShopifyQLRaw, shopifyConfigured } from '@/src/lib/shopifyql';
import { CHANNEL_API_VERSION, CHANNEL_COLUMNS, fetchShopifyChannelsDetailed } from '@/src/lib/shopifyChannels';
import { todayPst } from '@/src/lib/timeframes';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Admin-only: why the Attribution tab's "What Shopify says" section is empty.
// Runs Shopify's channel-split query for each candidate column and reports
// the raw outcome (rows, parse errors, GraphQL errors) plus the classified
// result. /api/debug/shopify-channels?from=2025-12-01&to=2025-12-08
export async function GET(request: NextRequest) {
  const today = todayPst();
  const from = request.nextUrl.searchParams.get('from') || `${today.slice(0, 7)}-01`;
  const to = request.nextUrl.searchParams.get('to') || today;
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(), client: getClient().id, store: shopifyDomain(),
    attributionBasis: getClient().ads.attributionBasis ?? 'platform', revenueBasis: revenueBasis(), range: { from, to },
  };
  if (!shopifyConfigured()) return NextResponse.json({ ...out, error: 'Shopify not configured' });
  const raw: Record<string, unknown> = {};
  for (const column of CHANNEL_COLUMNS) {
    const ql = `FROM sales SHOW orders, gross_sales, discounts, net_sales, total_sales GROUP BY ${column} ${storeOnlyWhere()} SINCE ${from} UNTIL ${to} ORDER BY net_sales DESC LIMIT 100`;
    try {
      const r = await runShopifyQLRaw(ql, { timeoutMs: 20000, ttlSeconds: 1, apiVersion: CHANNEL_API_VERSION[column] });
      raw[column] = { ql, apiVersion: CHANNEL_API_VERSION[column] ?? 'default', rowCount: r.rows.length, columns: r.columns.map(c => c.name), parseErrors: r.parseErrors ?? [], sample: r.rows.slice(0, 25) };
    } catch (e) {
      raw[column] = { ql, apiVersion: CHANNEL_API_VERSION[column] ?? 'default', error: e instanceof Error ? e.message : String(e) };
    }
  }
  const classified = await fetchShopifyChannelsDetailed(from, to);
  return NextResponse.json({ ...out, raw, classified });
}
