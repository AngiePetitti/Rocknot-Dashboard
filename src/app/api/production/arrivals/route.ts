import { NextResponse } from 'next/server';
import { boardAccess } from '@/src/lib/boardAccess';
import { shopifyDomain } from '@/src/lib/client';
import { shopifyConfigured, shopifyToken } from '@/src/lib/shopifyAuth';
import { shopifyql } from '@/src/lib/shopifyql';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Stock that was ADDED in Shopify lately, per product option and day: someone
// received a shipment, or typed a higher count. The board uses it to suggest
// which shipped orders have already arrived when there is no packing list.
// Sales, cancellations and reservations are left out; only the reasons a
// person or an app uses to put stock in are counted.
const DAYS = 90;
const REASONS = ['received', 'manual_adjustment', 'correction', 'other', 'restock'];
const REASON_LABEL: Record<string, string> = { received: 'received', manual_adjustment: 'count typed in', correction: 'count corrected', other: 'changed by an app', restock: 'restocked' };

export interface StockIn { product: string; variant: string; day: string; qty: number; reason: string }

export async function GET() {
  if (!(await boardAccess()).canPlan) return NextResponse.json({ error: 'Only the people who plan production can do this' }, { status: 403 });
  if (!shopifyConfigured()) return NextResponse.json({ error: 'Shopify is not connected on this dashboard' }, { status: 503 });
  try {
    const rows = await shopifyql(
      `FROM inventory_adjustment_history SHOW inventory_adjustment_change WHERE inventory_state = 'available' AND inventory_change_reason IN (${REASONS.map(r => `'${r}'`).join(',')}) GROUP BY product_variant_id, day, inventory_change_reason SINCE -${DAYS}d UNTIL today ORDER BY inventory_adjustment_change DESC LIMIT 1000`,
      { ttlSeconds: 120 },
    );
    const ups = rows.map(r => ({ id: String(r.product_variant_id || ''), day: String(r.day || '').slice(0, 10), reason: String(r.inventory_change_reason || ''), qty: Math.round(Number(r.inventory_adjustment_change) || 0) }))
      .filter(r => r.id && r.qty > 0);
    // Names for those options, 250 at a time.
    const ids = Array.from(new Set(ups.map(u => u.id)));
    const names = new Map<string, { product: string; variant: string }>();
    for (let i = 0; i < ids.length; i += 250) {
      const res = await fetch(`https://${shopifyDomain()}/admin/api/2026-04/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await shopifyToken() },
        body: JSON.stringify({ query: 'query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id title product { title } } } }', variables: { ids: ids.slice(i, i + 250).map(id => `gid://shopify/ProductVariant/${id}`) } }),
        cache: 'no-store',
      });
      const json = await res.json();
      for (const n of (json?.data?.nodes || []) as Array<{ id?: string; title?: string; product?: { title?: string } } | null>) {
        if (n?.id && n.product?.title) names.set(n.id.split('/').pop() || '', { product: n.product.title, variant: n.title || '' });
      }
    }
    const stockIn: StockIn[] = ups.filter(u => names.has(u.id)).map(u => ({ ...names.get(u.id)!, day: u.day, qty: u.qty, reason: REASON_LABEL[u.reason] || u.reason }));
    return NextResponse.json({ ok: true, days: DAYS, cut: rows.length >= 1000, stockIn });
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
  }
}
