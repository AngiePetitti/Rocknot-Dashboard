'use client';

import { cachedJson } from '@/src/lib/clientCache';
import { useSearchParams } from 'next/navigation';
import React, { useEffect, useState } from 'react';
import { formatCurrency, formatPercent, TIMEFRAME_LABELS } from '@/src/lib/utils';
import Header from '@/src/components/Header';
import Card from '@/src/components/ui/Card';
import MetricCard from '@/src/components/ui/MetricCard';
import TimeframeSelector from '@/src/components/ui/TimeframeSelector';
import { getClientId } from '@/src/lib/client';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from 'recharts';

const PRODUCT_COLORS = ['#c4b5fd', '#f9a8d4', '#fde68a', '#86efac', '#93c5fd', '#fdba74', '#ddd6fe', '#fce7f3', '#fef9c3', '#dcfce7'];

// Y-axis tick that wraps the full product name across up to 3 lines instead
// of clipping it ("Gali Chain Top - Cha…").
function WrappedNameTick(props: { x?: number; y?: number; payload?: { value?: string } }) {
  const { x = 0, y = 0, payload } = props;
  const words = String(payload?.value ?? '').split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 18 && cur) { lines.push(cur); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  const shown = lines.slice(0, 3);
  return (
    <text x={x} y={y} textAnchor="end" fill="#374151" fontSize={10} fontWeight={500}>
      {shown.map((l, i) => (
        <tspan key={i} x={x} dy={i === 0 ? 4 - (shown.length - 1) * 5.5 : 11}>{l}</tspan>
      ))}
    </text>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Core products: the styles that sold EVERY month across the last 2 years
// (Dec 2024 – Nov 2026, ShopifyQL month-by-month analysis), not just at launch.
// "months" = months with meaningful sales out of 24. Static — refreshed when
// the analysis is re-run.
// ─────────────────────────────────────────────────────────────────────────────
interface CoreItem {
  name: string;
  colors: string;     // the colors that actually carry the style
  lengths?: string;   // best-selling lengths / sizes, best first
  months: number;     // months active out of 24
  net2y: number;      // 2-year net sales ($)
  note?: string;
}
const CORE_GROUPS: { group: string; accent: string; items: CoreItem[] }[] = [
  {
    group: 'Straps',
    accent: '#c4b5fd',
    items: [
      { name: 'PETITE CROWN', colors: 'Crystal · Champagne Bubbles · Gunmetal · Jet Black', lengths: '46" crossbody → 30" shoulder → 50"', months: 23, net2y: 229000, note: 'Crystal alone sold 23 of 24 months — the single most consistent product in the store.' },
      { name: 'TRANSFORMER', colors: 'Crystal · Champagne Bubbles', lengths: 'Adjustable (one size)', months: 13, net2y: 161500 },
      { name: 'SWING', colors: 'Champagne Bubbles · Crystal · Confetti', lengths: 'One size', months: 20, net2y: 94000 },
      { name: 'CHAIN', colors: 'Champagne Bubbles · Crystal · Chocolate · Confetti', lengths: '46" crossbody → 30" shoulder → 50"', months: 14, net2y: 82000 },
      { name: 'SPIRAL (phone/purse)', colors: 'Champagne Bubbles · Crystal · Confetti · Jet', lengths: '46" crossbody → 50"', months: 14, net2y: 68500 },
      { name: 'LINK (strap/necklace)', colors: 'Petite Gold · Magnum Gold', lengths: '3-pack → 16" → 20"', months: 13, net2y: 68700 },
      { name: 'ETERNITY', colors: 'Confetti · Chocolate · Crystal · Midnight', lengths: 'One size', months: 14, net2y: 99600 },
      { name: 'TWIN', colors: 'Crystal · Champagne Bubbles · Gunmetal', lengths: '46" crossbody → 30" shoulder', months: 16, net2y: 45500 },
      { name: 'LACE', colors: 'Chocolate · Crystal · Amber · Jet', lengths: '30" shoulder → 20" → 46"', months: 12, net2y: 80000 },
      { name: 'MAGNUM CROWN', colors: 'Crystal · Champagne Bubbles', lengths: '46" crossbody → 30" shoulder', months: 12, net2y: 36300 },
      { name: 'EDGE', colors: 'Gunmetal/Camo', lengths: '36" shoulder', months: 9, net2y: 31300, note: 'Newer style — consistent every month since launch.' },
    ],
  },
  {
    group: 'Jewelry',
    accent: '#f9a8d4',
    items: [
      { name: 'CRYSTAL KNOT Necklace', colors: 'Crystal · Champagne Bubbles · Gunmetal', lengths: '13" (+5" extender) → 16"', months: 16, net2y: 118300, note: '1,450+ orders on Crystal alone — the #1 jewelry piece.' },
      { name: 'Multi Strand Necklace', colors: 'Crystal · Champagne Bubbles · Gunmetal', lengths: '15.5" → 20"', months: 20, net2y: 153700 },
      { name: 'Celestial Trio Necklace Set', colors: 'Crystal', lengths: '14"/20"/26" → 17"/23"/29"', months: 13, net2y: 52700 },
      { name: 'Knot Bracelet Set', colors: 'Crystal', lengths: '6"/6.5" → 7"', months: 14, net2y: 34300 },
      { name: 'Multi Strand Cuff', colors: 'Champagne Bubbles · Crystal', lengths: '7" → 6.5" → 7.5"', months: 10, net2y: 46600 },
      { name: 'Petite & Magnum Hoops', colors: 'Crystal/Silver · Champagne Bubbles', months: 10, net2y: 37600 },
    ],
  },
  {
    group: 'Handbags',
    accent: '#fde68a',
    items: [
      { name: 'ORI Hobo', colors: 'Black · Tan · Off White', months: 17, net2y: 145700, note: 'Black is the steadiest; all 3 colors sell year-round.' },
      { name: 'Hezi', colors: 'Black · Metallic Silver', months: 17, net2y: 100700 },
      { name: 'Eden Clutch', colors: 'Crystal · Champagne Bubbles', months: 11, net2y: 69200 },
      { name: 'MAYA', colors: 'Crystal', months: 10, net2y: 41000 },
    ],
  },
  {
    group: 'Accessories',
    accent: '#86efac',
    items: [
      { name: 'PHONEPACK Set', colors: 'Multi', months: 12, net2y: 43600 },
    ],
  },
  {
    group: 'Apparel',
    accent: '#93c5fd',
    items: [
      { name: 'Gali Chain Top', colors: 'Champagne Bubbles · Crystal', months: 7, net2y: 268000, note: 'Huge launch ($268K in 7 months) but launch-driven, not a steady monthly seller. Apparel overall is the smallest category (~$108K/2yr excluding Gali).' },
    ],
  },
];

function CoreProductsSection() {
  const [open, setOpen] = useState(false);
  return (
    <Card accentColor="#fdba74" className="mt-6">
      <button onClick={() => setOpen(o => !o)} className="w-full flex items-center justify-between text-left">
        <div>
          <h2 className="text-sm font-bold text-gray-700">⭐ Core Products — 2-Year Consistent Sellers</h2>
          <p className="text-xs text-gray-400 mt-0.5">The styles that sell every month (Dec 2024 – Nov 2026), not just at launch — with their winning colors &amp; lengths</p>
        </div>
        <span className="text-violet-500 text-lg font-bold ml-3">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="mt-4 space-y-5">
          <p className="text-[11px] text-gray-500 bg-orange-50 border border-orange-100 rounded-lg px-3 py-2">
            Core colors across the whole line: <b>Crystal</b>, <b>Champagne Bubbles</b>, <b>Gunmetal</b>, <b>Jet Black</b> (bags: <b>Black</b>, <b>Tan</b>, <b>Metallic Silver</b>). &ldquo;Months&rdquo; = months with meaningful sales out of the last 24.
          </p>
          {CORE_GROUPS.map(g => (
            <div key={g.group}>
              <div className="flex items-center gap-2 mb-2">
                <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: g.accent }} />
                <h3 className="text-xs font-bold text-gray-600 uppercase tracking-wide">{g.group}</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[10px] text-gray-400 uppercase">
                      <th className="text-left font-semibold pb-1 pr-3">Style</th>
                      <th className="text-left font-semibold pb-1 pr-3">Core colors</th>
                      <th className="text-left font-semibold pb-1 pr-3">Best lengths / sizes</th>
                      <th className="text-right font-semibold pb-1 pr-3">Months</th>
                      <th className="text-right font-semibold pb-1">2-yr net</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.items.map(it => (
                      <React.Fragment key={it.name}>
                        <tr className="border-t border-gray-50">
                          <td className="py-1.5 pr-3 font-semibold text-gray-800 whitespace-nowrap">{it.name}</td>
                          <td className="py-1.5 pr-3 text-gray-600">{it.colors}</td>
                          <td className="py-1.5 pr-3 text-gray-600">{it.lengths || '—'}</td>
                          <td className="py-1.5 pr-3 text-right">
                            <span className={`font-bold ${it.months >= 16 ? 'text-green-600' : it.months >= 12 ? 'text-gray-700' : 'text-amber-600'}`}>{it.months}</span>
                            <span className="text-gray-400">/24</span>
                          </td>
                          <td className="py-1.5 text-right font-semibold text-gray-800 whitespace-nowrap">{formatCurrency(it.net2y, true)}</td>
                        </tr>
                        {it.note && (
                          <tr>
                            <td colSpan={5} className="pb-1.5 text-[10px] text-violet-500 italic">↳ {it.note}</td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

interface ProductSales {
  id: string;
  name: string;
  category: string;
  unitsSold: number;
  revenue: number;
  cogs: number;
  grossProfit: number;
  grossMargin: number;
  percentOfTotal: number;
}

export default function ProductsContent() {
  const searchParams = useSearchParams();
  const tfRaw = searchParams.get('tf') || '30d';
  const dateFrom = searchParams.get('date_from') || '';
  const dateTo = searchParams.get('date_to') || '';

  const [products, setProducts] = useState<ProductSales[]>([]);
  const [totalRevenue, setTotalRevenue] = useState<number>(0);
  const [totalUnits, setTotalUnits] = useState<number>(0);
  const [totalGrossProfit, setTotalGrossProfit] = useState<number>(0);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [variants, setVariants] = useState<{ product: string; variant: string; revenue: number; unitsSold: number }[]>([]);
  const [expandedProduct, setExpandedProduct] = useState<string | null>(null);

  useEffect(() => {
    setStatus('loading');
    const params = new URLSearchParams({ tf: tfRaw });
    if (dateFrom) params.set('date_from', dateFrom);
    if (dateTo) params.set('date_to', dateTo);

    cachedJson<Record<string, unknown> & { source?: string }>(
      `/api/windsor/products?${params}`,
      (data: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
        if (data.source === 'shopify_live') {
          setProducts(data.products || []);
          setVariants(data.variants || []);
          setTotalRevenue(data.totalRevenue ?? 0);
          setTotalUnits(data.totalUnits ?? 0);
          setTotalGrossProfit(data.totalGrossProfit ?? 0);
          setStatus('ok');
        } else {
          setProducts([]);
          setTotalRevenue(0);
          setTotalUnits(0);
          setTotalGrossProfit(0);
          setStatus('error');
        }
      },
      () => {
        setProducts([]);
        setTotalRevenue(0);
        setTotalUnits(0);
        setStatus('error');
      }
    );
  }, [tfRaw, dateFrom, dateTo]);

  const topProduct = products[0];

  // The chart always shows the top revenue products in API (revenue-desc) order.
  const barData = products.slice(0, 8).map((p, i) => ({
    name: p.name,
    revenue: p.revenue,
    color: PRODUCT_COLORS[i],
  }));

  // Sortable table. Defaults to revenue high→low (the API order). Clicking a
  // numeric column sorts high→low; clicking again toggles low→high.
  type SortKey = 'unitsSold' | 'revenue' | 'grossProfit' | 'grossMargin' | 'percentOfTotal';
  const [sortKey, setSortKey] = useState<SortKey>('revenue');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const sortedProducts = [...products].sort((a, b) =>
    sortDir === 'desc' ? b[sortKey] - a[sortKey] : a[sortKey] - b[sortKey]
  );

  const sortArrow = (key: SortKey) => (sortKey === key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '');

  return (
    <div>
      <Header title="Top Products" subtitle={`Sales performance · ${TIMEFRAME_LABELS[tfRaw] || tfRaw}`}>
        <TimeframeSelector />
      </Header>

      {status === 'error' && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 mb-4 text-xs text-red-700">
          <span>⚠️</span>
          <span>Product sales data is unavailable — Shopify query failed or hasn&apos;t synced yet.</span>
        </div>
      )}
      {status === 'ok' && products.length === 0 && (
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2.5 mb-4 text-xs text-amber-700">
          <span>⚠️</span>
          <span>No product sales for this period.</span>
        </div>
      )}

      {/* Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <MetricCard
          title="Total Revenue"
          value={formatCurrency(totalRevenue)}
          subtitle="Net sales · all products"
          accentColor="#fde68a"
        />
        <MetricCard
          title="Units Sold"
          value={totalUnits.toLocaleString()}
          subtitle="Across all products"
          accentColor="#86efac"
        />
        <MetricCard
          title="Gross Profit"
          value={totalGrossProfit > 0 ? formatCurrency(totalGrossProfit) : '—'}
          subtitle={
            totalGrossProfit > 0 && totalRevenue > 0
              ? `${formatPercent(Math.round((totalGrossProfit / totalRevenue) * 1000) / 10)} blended margin`
              : 'After product cost (COGS)'
          }
          accentColor="#c4b5fd"
        />
        <MetricCard
          title="Top Product"
          value={topProduct ? topProduct.name.split(' ').slice(0, 2).join(' ') : '—'}
          subtitle={topProduct ? `${formatCurrency(topProduct.revenue)} · ${formatPercent(topProduct.percentOfTotal)}` : '—'}
          accentColor="#f9a8d4"
        />
      </div>

      {/* Bar Chart */}
      <Card accentColor="#fde68a" className="mb-6">
        <h2 className="text-sm font-bold text-gray-700 mb-1">Revenue by Product</h2>
        <p className="text-xs text-gray-400 mb-4">Top 8 products</p>
        <ResponsiveContainer width="100%" height={320}>
          <BarChart data={barData} layout="vertical" margin={{ top: 0, right: 20, left: 10, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" horizontal={false} />
            <XAxis
              type="number"
              tick={{ fontSize: 10, fill: '#94a3b8' }}
              axisLine={false}
              tickLine={false}
              tickFormatter={(v) => '$' + (v / 1000).toFixed(0) + 'k'}
            />
            <YAxis
              type="category"
              dataKey="name"
              tick={<WrappedNameTick />}
              axisLine={false}
              tickLine={false}
              width={150}
            />
            <Tooltip
              formatter={(v: unknown) => [formatCurrency(Number(v)), 'Revenue']}
              contentStyle={{ borderRadius: 12, border: '1px solid #f1f5f9', fontSize: 12 }}
              cursor={{ fill: '#f8fafc' }}
            />
            <Bar dataKey="revenue" radius={[0, 6, 6, 0]} barSize={22}>
              {barData.map((entry, i) => (
                <Cell key={i} fill={entry.color} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Card>

      {/* Products Table */}
      <Card accentColor="#86efac">
        <h2 className="text-sm font-bold text-gray-700 mb-4">Top Sellers Table</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100">
                <th className="text-left text-xs font-semibold text-gray-400 uppercase pb-2 pr-4">Rank</th>
                <th className="text-left text-xs font-semibold text-gray-400 uppercase pb-2 pr-4">Product</th>
                <th className="text-left text-xs font-semibold text-gray-400 uppercase pb-2 pr-4">Category</th>
                <th onClick={() => handleSort('unitsSold')} className="text-right text-xs font-semibold text-gray-400 uppercase pb-2 px-4 cursor-pointer select-none hover:text-gray-600">Units Sold{sortArrow('unitsSold')}</th>
                <th onClick={() => handleSort('revenue')} className="text-right text-xs font-semibold text-gray-400 uppercase pb-2 px-4 cursor-pointer select-none hover:text-gray-600">Revenue{sortArrow('revenue')}</th>
                <th onClick={() => handleSort('grossProfit')} className="text-right text-xs font-semibold text-gray-400 uppercase pb-2 px-4 cursor-pointer select-none hover:text-gray-600">Gross Profit{sortArrow('grossProfit')}</th>
                <th onClick={() => handleSort('grossMargin')} className="text-right text-xs font-semibold text-gray-400 uppercase pb-2 px-4 cursor-pointer select-none hover:text-gray-600">Gross Margin{sortArrow('grossMargin')}</th>
                <th onClick={() => handleSort('percentOfTotal')} className="text-right text-xs font-semibold text-gray-400 uppercase pb-2 pl-4 cursor-pointer select-none hover:text-gray-600">% of Total{sortArrow('percentOfTotal')}</th>
              </tr>
            </thead>
            <tbody>
              {sortedProducts.map((product, i) => {
                const prodVariants = variants
                  .filter(v => v.product === product.name && v.variant)
                  .sort((a, b) => b.revenue - a.revenue);
                const isOpen = expandedProduct === product.name;
                return (
                <React.Fragment key={product.id}>
                <tr
                  onClick={() => prodVariants.length > 0 && setExpandedProduct(isOpen ? null : product.name)}
                  className={`border-b border-gray-50 hover:bg-gray-50 transition-colors ${prodVariants.length > 0 ? 'cursor-pointer' : ''}`}
                >
                  <td className="py-1 pr-4">
                    <span
                      className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold text-white"
                      style={{ backgroundColor: PRODUCT_COLORS[i] || '#e2e8f0', color: '#374151' }}
                    >
                      {i + 1}
                    </span>
                  </td>
                  <td className="py-1 pr-4 font-medium text-gray-800">
                    {product.name}
                    {prodVariants.length > 0 && (
                      <span className="ml-1.5 text-[10px] text-violet-500 font-semibold">{isOpen ? '▾' : '▸'} {prodVariants.length} variant{prodVariants.length > 1 ? 's' : ''}</span>
                    )}
                  </td>
                  <td className="py-1 pr-4">
                    <span className="text-xs font-medium px-2 py-0.5 bg-gray-100 text-gray-500 rounded-full">
                      {product.category}
                    </span>
                  </td>
                  <td className="py-1 px-4 text-right text-gray-600">{product.unitsSold.toLocaleString()}</td>
                  <td className="py-1 px-4 text-right font-semibold text-gray-800">{formatCurrency(product.revenue)}</td>
                  <td className="py-1 px-4 text-right font-semibold text-gray-800">
                    {product.grossProfit > 0 ? formatCurrency(product.grossProfit) : '—'}
                  </td>
                  <td className="py-1 px-4 text-right">
                    {product.grossProfit > 0 ? (
                      <span
                        className="font-semibold"
                        style={{ color: product.grossMargin >= 50 ? '#22c55e' : product.grossMargin >= 30 ? '#374151' : '#ef4444' }}
                      >
                        {formatPercent(product.grossMargin)}
                      </span>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className="py-1 pl-4 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <div className="w-16 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${product.percentOfTotal}%`, backgroundColor: PRODUCT_COLORS[i] || '#e2e8f0' }}
                        />
                      </div>
                      <span className="text-gray-600 w-12 text-right">{formatPercent(product.percentOfTotal)}</span>
                    </div>
                  </td>
                </tr>
                {isOpen && prodVariants.map(v => (
                  <tr key={`${product.id}-${v.variant}`} className="border-b border-gray-50 bg-violet-50/30">
                    <td className="py-1 pr-4" />
                    <td className="py-1 pr-4 pl-6 text-xs text-gray-600" colSpan={2}>↳ {v.variant}</td>
                    <td className="py-1 px-4 text-right text-xs text-gray-600">{v.unitsSold.toLocaleString()}</td>
                    <td className="py-1 px-4 text-right text-xs font-semibold text-gray-700">{formatCurrency(v.revenue)}</td>
                    <td className="py-1 px-4" colSpan={2} />
                    <td className="py-1 pl-4 text-right text-xs text-gray-500">
                      {product.revenue > 0 ? `${((v.revenue / product.revenue) * 100).toFixed(0)}% of product` : ''}
                    </td>
                  </tr>
                ))}
                </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="text-[11px] text-gray-400 mt-3">Tap a product to break it down by variant (size / color).</p>
      </Card>

      {/* ── Top variants store-wide ── */}
      {variants.filter(v => v.variant).length > 0 && (
        <Card accentColor="#c4b5fd" className="mt-6">
          <h2 className="text-sm font-bold text-gray-700 mb-1">🏆 Top Variants</h2>
          <p className="text-xs text-gray-400 mb-3">The exact sizes &amp; colors winning across the whole store — {TIMEFRAME_LABELS[tfRaw] || tfRaw}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">
            {variants.filter(v => v.variant).slice(0, 14).map((v, i) => (
              <div key={`${v.product}-${v.variant}`} className="flex items-center gap-2 text-xs">
                <span className="w-5 text-right font-bold text-gray-400">{i + 1}.</span>
                <span className="flex-1 min-w-0 text-gray-700 break-words">
                  <span className="font-medium">{v.product}</span>
                  <span className="text-violet-600 font-semibold"> · {v.variant}</span>
                </span>
                <span className="text-gray-400 whitespace-nowrap">{v.unitsSold.toLocaleString()}u</span>
                <span className="font-semibold text-gray-800 whitespace-nowrap w-16 text-right">{formatCurrency(v.revenue, true)}</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* ── Core products (Rocknot only) ── */}
      {getClientId() === 'rocknot' && <CoreProductsSection />}
    </div>
  );
}
