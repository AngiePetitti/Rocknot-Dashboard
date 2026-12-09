// Shopify's own "sales attributed to marketing" split: ONE channel per order
// (last click on the order), so the rows are mutually exclusive and add up
// to store revenue. Unlike the ad platforms' self-reported numbers, nothing
// here overlaps, Direct is a real bucket (untagged / typed-in orders), and
// paid channels are separated from organic (google_ads vs google, meta_ads
// vs facebook / instagram, pinterest_ads vs pinterest).
import { shopifyql, shopifyConfigured } from '@/src/lib/shopifyql';
import { storeOnlyWhere, revenueBasis, type PlatformKey } from '@/src/lib/client';

export type ChannelGroup =
  | 'direct' | 'paid_search' | 'paid_social' | 'organic_search' | 'organic_social'
  | 'email_sms' | 'ai_search' | 'shop' | 'affiliate' | 'other' | 'unknown';

export interface ChannelRow {
  /** Shopify's raw channel value (e.g. google_ads, klaviyo, direct). */
  key: string;
  label: string;
  group: ChannelGroup;
  /** Ad platform this paid channel belongs to, so spend can be matched to it. */
  platform?: PlatformKey;
  orders: number;
  /** Revenue on the client's basis (gross less discounts, or net). */
  revenue: number;
  netSales: number;
  totalSales: number;
  /** Share of store revenue, 0–100. */
  percentage: number;
}

export const CHANNEL_GROUP_LABELS: Record<ChannelGroup, string> = {
  direct: 'Direct',
  paid_search: 'Paid search',
  paid_social: 'Paid social',
  organic_search: 'Organic search',
  organic_social: 'Organic social',
  email_sms: 'Email & SMS',
  ai_search: 'AI search',
  shop: 'Shop app',
  affiliate: 'Affiliates & coupons',
  other: 'Other referrers',
  unknown: 'Unknown',
};

export const CHANNEL_GROUP_COLORS: Record<ChannelGroup, string> = {
  direct: '#96BF48',
  paid_search: '#34d399',
  paid_social: '#818cf8',
  organic_search: '#0ea5e9',
  organic_social: '#f472b6',
  email_sms: '#f59e0b',
  ai_search: '#14b8a6',
  shop: '#64748b',
  affiliate: '#a78bfa',
  other: '#94a3b8',
  unknown: '#cbd5e1',
};

const PAID: Record<string, { label: string; group: ChannelGroup; platform?: PlatformKey }> = {
  bing_ads: { label: 'Microsoft Ads', group: 'paid_search' },
  microsoft_ads: { label: 'Microsoft Ads', group: 'paid_search' },
  google_ads: { label: 'Google Ads', group: 'paid_search', platform: 'google' },
  meta_ads: { label: 'Meta Ads', group: 'paid_social', platform: 'meta' },
  facebook_ads: { label: 'Meta Ads', group: 'paid_social', platform: 'meta' },
  instagram_ads: { label: 'Meta Ads', group: 'paid_social', platform: 'meta' },
  pinterest_ads: { label: 'Pinterest Ads', group: 'paid_social', platform: 'pinterest' },
  tiktok_ads: { label: 'TikTok Ads', group: 'paid_social', platform: 'tiktok' },
  snapchat_ads: { label: 'Snapchat Ads', group: 'paid_social', platform: 'snapchat' },
};

const ORGANIC_SEARCH = new Set(['google', 'bing', 'yahoo!', 'yahoo', 'duckduckgo', 'ecosia', 'baidu', 'yandex']);
const ORGANIC_SOCIAL = new Set(['instagram', 'facebook', 'pinterest', 'tiktok', 'youtube', 'reddit', 'linkedin', 'threads', 'snapchat', 'x', 'twitter']);
const EMAIL_SMS = new Set(['klaviyo', 'attentive', 'postscript', 'email', 'sms', 'mailchimp', 'omnisend', 'shopify_email']);
const AI_SEARCH = new Set(['chatgpt.com', 'chatgpt', 'perplexity', 'perplexity.ai', 'copilot', 'gemini', 'claude.ai']);
const SHOP = new Set(['shop_app', 'shop', 'shopify']);
const AFFILIATE = new Set(['knoji', 'capitaloneshopping', 'dealspotr', 'worthepenny', 'honey', 'rakuten', 'retailmenot', 'coupons.com', 'slickdeals', 'shopstyle', 'ltk', 'rewardstyle', 'impact', 'shareasale', 'awin', 'cj', 'klarna', 'afterpay', 'affirm']);

function titleCase(s: string): string {
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export function classifyChannel(raw: string): { key: string; label: string; group: ChannelGroup; platform?: PlatformKey } {
  const key = raw.trim().toLowerCase();
  if (!key || key === 'unattributed' || key === 'unknown') return { key: key || 'unknown', label: 'Unknown', group: 'unknown' };
  if (key === 'direct') return { key, label: 'Direct', group: 'direct' };
  const paid = PAID[key];
  if (paid) return { key, ...paid };
  if (ORGANIC_SEARCH.has(key)) return { key, label: `${titleCase(key)} organic`, group: 'organic_search' };
  if (ORGANIC_SOCIAL.has(key)) return { key, label: `${titleCase(key)} organic`, group: 'organic_social' };
  if (EMAIL_SMS.has(key)) return { key, label: titleCase(key), group: 'email_sms' };
  if (AI_SEARCH.has(key)) return { key, label: titleCase(key.replace(/\.(com|ai)$/, '')), group: 'ai_search' };
  if (SHOP.has(key)) return { key, label: key === 'shopify' ? 'Shopify' : 'Shop app', group: 'shop' };
  if (AFFILIATE.has(key)) return { key, label: titleCase(key), group: 'affiliate' };
  if (/_ads$/.test(key)) return { key, label: titleCase(key), group: 'paid_social' };
  return { key, label: titleCase(key), group: 'other' };
}

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/**
 * One row per Shopify channel for the range, revenue on the client's basis,
 * sorted by revenue. Empty when Shopify is not configured or the query fails.
 */
export async function fetchShopifyChannels(from: string, to: string): Promise<ChannelRow[]> {
  if (!shopifyConfigured()) return [];
  try {
    const rows = await shopifyql(
      `FROM sales SHOW orders, gross_sales, discounts, net_sales, total_sales GROUP BY marketing_channel ${storeOnlyWhere()} SINCE ${from} UNTIL ${to} ORDER BY net_sales DESC LIMIT 100`,
      { timeoutMs: 15000 },
    );
    const gld = revenueBasis() === 'gross_less_discounts';
    const byKey = new Map<string, ChannelRow>();
    for (const r of rows) {
      const c = classifyChannel(String(r.marketing_channel ?? ''));
      const orders = num(r.orders);
      const netSales = num(r.net_sales);
      const totalSales = num(r.total_sales);
      const revenue = gld ? num(r.gross_sales) - Math.abs(num(r.discounts)) : netSales;
      if (orders === 0 && netSales === 0) continue;
      const cur = byKey.get(c.label);
      if (cur) { cur.orders += orders; cur.revenue += revenue; cur.netSales += netSales; cur.totalSales += totalSales; }
      else byKey.set(c.label, { key: c.key, label: c.label, group: c.group, platform: c.platform, orders, revenue, netSales, totalSales, percentage: 0 });
    }
    const out = Array.from(byKey.values()).sort((a, b) => b.revenue - a.revenue);
    const total = out.reduce((s, r) => s + r.revenue, 0) || 1;
    for (const r of out) {
      r.revenue = Math.round(r.revenue);
      r.netSales = Math.round(r.netSales);
      r.totalSales = Math.round(r.totalSales);
      r.percentage = Math.round((r.revenue / total) * 1000) / 10;
    }
    return out;
  } catch {
    return [];
  }
}
