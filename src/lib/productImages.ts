import { shopifyDomain } from '@/src/lib/client';
import { shopifyToken } from '@/src/lib/shopifyAuth';

// Product photos from the Shopify catalog, for the Production Board and the
// factory's page — so nobody has to match a factory's name for a product to
// ours. Keyed by lower-cased, whitespace-collapsed product title.
const titleNorm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

// Kept separate from the variant price/stock query on purpose: adding media
// to that one would push it past Shopify's single-query cost limit and take
// prices and live stock down with it. Non-fatal: no photos = placeholders.
export async function fetchProductImages(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    let cursor: string | null = null;
    for (let page = 0; page < 30; page++) { // safety cap (~3000 products)
      const query = `query($cursor: String) {
        products(first: 100, after: $cursor) {
          nodes { title featuredMedia { preview { image { url } } } }
          pageInfo { hasNextPage endCursor }
        }
      }`;
      const res: Response = await fetch(`https://${shopifyDomain()}/admin/api/2026-04/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await shopifyToken() },
        body: JSON.stringify({ query, variables: { cursor } }),
        cache: 'no-store',
      });
      const json = await res.json();
      const conn = json?.data?.products;
      if (!conn) break;
      for (const n of conn.nodes || []) {
        const url = n.featuredMedia?.preview?.image?.url;
        if (url && n.title) out.set(titleNorm(n.title), url);
      }
      if (!conn.pageInfo?.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
    }
  } catch {
    // Non-fatal.
  }
  return out;
}

// A photo for a name that is not an exact listing title (a curated bag row
// like "Galaxy Bag - Jet", or an order typed by hand): the listing sharing
// the most words with it, provided it shares at least two (the product line
// and, usually, the colour).
export function bestImageFor(label: string, images: Map<string, string>): string {
  const words = new Set(label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length > 2 && w !== 'the' && w !== 'bag'));
  let best = '';
  let bestScore = 1;
  images.forEach((url, title) => {
    if (/bag\s*only|sample|final\s*sale/i.test(title)) return;
    const tw = title.replace(/[^a-z0-9]+/g, ' ').split(' ');
    const score = tw.filter(w => words.has(w)).length - tw.length * 0.01; // prefer the shorter title on a tie
    if (score > bestScore) { bestScore = score; best = url; }
  });
  return best;
}

/** Exact title first, then the closest listing by shared words. */
export function imageForName(name: string, images: Map<string, string>): string {
  return images.get(titleNorm(name)) || bestImageFor(name, images);
}
