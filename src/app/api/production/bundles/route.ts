import { NextResponse } from 'next/server';
import { shopifyql, shopifyConfigured } from '@/src/lib/shopifyql';
import { getClient } from '@/src/lib/client';

export const dynamic = 'force-dynamic';

// Statement Strings sets and blank hoodies are also sold inside other
// listings, which use up the same stock but are not counted on the set's or
// the hoodie's own Shopify product page:
//   "<STYLE> Strings Hoodie - <Hoodie colour>"  (Size / String colour) = 1 hoodie + 1 strings set
//   "Bundle Hoodie"                             (Colour / Size)        = 1 hoodie
//   "Bundle String Left" / "Bundle String Right" (Style / Colour)      = half a strings set each
// This returns those extra units per component so the Production Board paces
// on everything that really leaves the shelf.
//   key "set|<style>|<colour>" or "hoodie|<colour>|<size>", all lower case.
type Add = { add90: number; add30: number };

const low = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const hoodieColour = (s: string) => /gr[ae]y/i.test(s) ? 'heather grey' : low(s);

function components(product: string, variant: string): { key: string; units: number }[] {
  const parts = variant.split('/').map(p => p.trim());
  const sh = product.match(/^(\w+) Strings Hoodie - (.+)$/i);
  if (sh && parts.length === 2) return [{ key: `hoodie|${hoodieColour(sh[2])}|${low(parts[0])}`, units: 1 }, { key: `set|${low(sh[1])}|${low(parts[1])}`, units: 1 }];
  if (/^Bundle Hoodie$/i.test(product.trim()) && parts.length === 2) return [{ key: `hoodie|${hoodieColour(parts[0])}|${low(parts[1])}`, units: 1 }];
  if (/^Bundle String (Left|Right)$/i.test(product.trim()) && parts.length === 2) return [{ key: `set|${low(parts[0])}|${low(parts[1])}`, units: 0.5 }];
  return [];
}

export async function GET() {
  if (!getClient().inventory.productionBoard || !shopifyConfigured()) return NextResponse.json({ adds: {} });
  const q = (since: string) => `FROM sales SHOW net_items_sold WHERE product_title CONTAINS 'Strings Hoodie' OR product_title CONTAINS 'Bundle Hoodie' OR product_title CONTAINS 'Bundle String' GROUP BY product_title, product_variant_title SINCE ${since} UNTIL today LIMIT 1000`;
  try {
    const [r90, r30] = await Promise.all([shopifyql(q('-90d')), shopifyql(q('-30d'))]);
    const adds: Record<string, Add> = {};
    const apply = (rows: Record<string, string>[], field: keyof Add) => {
      for (const r of rows) {
        const n = Math.max(0, Math.round(parseFloat(r.net_items_sold || '0')));
        for (const c of components(r.product_title || '', r.product_variant_title || '')) {
          (adds[c.key] ||= { add90: 0, add30: 0 })[field] += n * c.units;
        }
      }
    };
    apply(r90, 'add90'); apply(r30, 'add30');
    for (const a of Object.values(adds)) { a.add90 = Math.round(a.add90); a.add30 = Math.round(a.add30); }
    return NextResponse.json({ adds });
  } catch (err) {
    return NextResponse.json({ adds: {}, error: String(err instanceof Error ? err.message : err) });
  }
}
