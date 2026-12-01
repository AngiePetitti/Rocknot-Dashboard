'use client';

import { cachedJson } from '@/src/lib/clientCache';
import { useEffect, useMemo, useState } from 'react';
import Header from '@/src/components/Header';
import { useClient } from '@/src/components/ClientProvider';

// ── Production Board ─────────────────────────────────────────────────────
// The reorder workflow the team used to run from a Google Sheet:
//   1. "To make": every product that needs a production run, one card per
//      product (photo, our name, the factory's name) with ALL its lengths /
//      sizes together. The urgent length is first; lengths that are merely
//      running low are ticked too, because once material is ordered for a
//      run the factory makes those in the same run.
//   2. "In the works": each production run as a card that moves
//      Ordered → In production → Shipped → Received with one tap.

interface InvItem {
  id: string;
  product: string;
  variant: string;
  category: string;
  currentStock: number;
  unitsSold90d: number;
  unitsSold30d?: number | null;
  imageUrl?: string;
}

type Stage = 'ordered' | 'production' | 'shipped';
interface Reorder {
  id: string; product: string; variant: string; qty: number;
  orderedDate: string; orderedBy: string; status: 'open' | 'received';
  receivedDate?: string; eta?: string; stage?: Stage; po?: string; stageDate?: string;
}

type Level = 'soldout' | 'critical' | 'low' | 'watch' | 'ok' | 'idle';
const LEVEL: Record<Level, { label: string; bg: string; text: string; rank: number }> = {
  soldout:  { label: 'Sold out', bg: '#fee2e2', text: '#b91c1c', rank: 0 },
  critical: { label: 'Critical', bg: '#ffedd5', text: '#c2410c', rank: 1 },
  low:      { label: 'Low',      bg: '#fef9c3', text: '#a16207', rank: 2 },
  watch:    { label: 'Watch',    bg: '#e0f2fe', text: '#0369a1', rank: 3 },
  ok:       { label: 'Healthy',  bg: '#dcfce7', text: '#15803d', rank: 4 },
  idle:     { label: 'No sales', bg: '#f3f4f6', text: '#6b7280', rank: 5 },
};

const STAGES: { key: Stage; label: string; icon: string; next: string; tone: string; head: string }[] = [
  { key: 'ordered',    label: 'Ordered',       icon: '📝', next: 'Start production', tone: 'border-amber-200 bg-amber-50',   head: 'text-amber-800' },
  { key: 'production', label: 'In production', icon: '🧵', next: 'Mark shipped',     tone: 'border-violet-200 bg-violet-50', head: 'text-violet-800' },
  { key: 'shipped',    label: 'Shipped',       icon: '🚚', next: 'Received',         tone: 'border-sky-200 bg-sky-50',       head: 'text-sky-800' },
];

// Hand-typed PO names never byte-match Shopify's strings (curly quotes,
// hyphens, "Default Title") — compare on letters and digits only. Same rule
// as the Inventory tab, so orders logged there line up here.
const clean = (s: string) => s.toLowerCase().replace(/default title/g, '').replace(/[^a-z0-9]/g, '');
const normKey = (product: string, variant: string) => `${clean(product)}|${clean(variant)}`;

const todayPst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const plusDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); };
const shortDate = (iso?: string) => iso ? new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
const thumb = (url: string, w: number) => url ? `${url}${url.includes('?') ? '&' : '?'}width=${w}` : '';
const ceil10 = (n: number) => Math.ceil(n / 10) * 10;

interface VariantRow extends InvItem {
  key: string;
  pace: number;          // units per day
  cover: number | null;  // days of stock left (null = not selling)
  level: Level;
  incoming: number;      // units on open production runs
  suggested: number;     // units to make, net of incoming, rounded up to 10
  pinned: boolean;
  priority: boolean;     // urgent: the reason this product needs a run
  addOn: boolean;        // running low: make it in the same run
}
interface Group {
  key: string; product: string; category: string; imageUrl: string;
  rows: VariantRow[]; hasPriority: boolean; hasAddOn: boolean; urgency: number;
}

function Photo({ url, name, size, onOpen }: { url: string; name: string; size: number; onOpen?: () => void }) {
  const [broken, setBroken] = useState(false);
  const box = { width: size, height: size };
  if (!url || broken) {
    return (
      <div style={box} className="shrink-0 rounded-xl bg-gray-100 border border-gray-200 flex items-center justify-center text-gray-400 font-bold" aria-hidden>
        <span style={{ fontSize: size * 0.32 }}>{(name.trim()[0] || '?').toUpperCase()}</span>
      </div>
    );
  }
  return (
    <button type="button" onClick={onOpen} style={box} className="shrink-0 rounded-xl overflow-hidden border border-gray-200 bg-white cursor-zoom-in" aria-label={`Enlarge photo of ${name}`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={thumb(url, size * 3)} alt={name} loading="lazy" onError={() => setBroken(true)} className="w-full h-full object-cover" />
    </button>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-gray-500">{label}</span>
      <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5">
        {options.map(o => (
          <button key={o.v} type="button" onClick={() => onChange(o.v)}
            className={`text-xs font-semibold px-2.5 py-1 rounded-md ${value === o.v ? 'bg-gray-800 text-white' : 'text-gray-500 hover:text-gray-800'}`}>
            {o.l}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function ProductionContent() {
  const client = useClient();
  const [inv, setInv] = useState<InvItem[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reorders, setReorders] = useState<Reorder[]>([]);
  const [storeReady, setStoreReady] = useState(true);
  const [factoryNames, setFactoryNames] = useState<Record<string, string>>({});
  const [pinned, setPinned] = useState<Set<string>>(new Set());
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');

  const [paceMode, setPaceMode] = useState<'30' | '90'>('30');
  const [target, setTarget] = useState<'60' | '90'>('60');
  const [view, setView] = useState<'now' | 'next' | 'all'>('now');
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [zoom, setZoom] = useState<{ url: string; name: string } | null>(null);

  // Per-variant overrides of the suggested selection (tick + quantity).
  const [picks, setPicks] = useState<Record<string, { on?: boolean; qty?: number }>>({});
  const [etaByGroup, setEtaByGroup] = useState<Record<string, string>>({});
  const [savingGroup, setSavingGroup] = useState<string | null>(null);
  const [editFactory, setEditFactory] = useState<string | null>(null);
  const [factoryDraft, setFactoryDraft] = useState('');
  const [showReceived, setShowReceived] = useState(false);
  const [copiedRun, setCopiedRun] = useState<string | null>(null);

  // ── Loading ──
  useEffect(() => {
    cachedJson<{ source?: string; items?: InvItem[]; bags?: InvItem[] }>(
      '/api/windsor/inventory',
      data => {
        if (data.source === 'shopify_live') { setInv([...(data.bags || []), ...(data.items || [])]); setStatus('ok'); }
        else setStatus('error');
      },
      () => setStatus('error')
    );
  }, []);
  function loadReorders() {
    fetch('/api/reorders', { cache: 'no-store' }).then(r => r.json())
      .then(d => { if (Array.isArray(d?.reorders)) setReorders(d.reorders); if (d?.configured === false) setStoreReady(false); })
      .catch(() => {});
  }
  useEffect(() => {
    loadReorders();
    fetch('/api/production', { cache: 'no-store' }).then(r => r.json())
      .then(d => { if (d?.factoryNames) setFactoryNames(d.factoryNames); if (Array.isArray(d?.pinned)) setPinned(new Set(d.pinned)); })
      .catch(() => {});
    fetch('/api/discontinued', { cache: 'no-store' }).then(r => r.json())
      .then(d => { if (Array.isArray(d?.discontinued)) setSkipped(new Set(d.discontinued.map((x: { product: string; variant: string }) => normKey(x.product, x.variant)))); })
      .catch(() => {});
  }, []);

  const has30 = useMemo(() => inv.some(i => typeof i.unitsSold30d === 'number'), [inv]);
  const openReorders = useMemo(() => reorders.filter(r => r.status === 'open'), [reorders]);
  const incomingByKey = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of openReorders) { const k = normKey(r.product, r.variant); m.set(k, (m.get(k) || 0) + r.qty); }
    return m;
  }, [openReorders]);

  // ── Group every product with all of its lengths / sizes ──
  const groups = useMemo<Group[]>(() => {
    const days = Number(target);
    const byProduct = new Map<string, Group>();
    for (const i of inv) {
      const key = normKey(i.product, i.variant);
      if (skipped.has(key)) continue;
      const use30 = paceMode === '30' && typeof i.unitsSold30d === 'number';
      const pace = use30 ? (i.unitsSold30d as number) / 30 : i.unitsSold90d / 90;
      const stock = Math.max(0, i.currentStock);
      const cover = pace > 0 ? stock / pace : null;
      const level: Level = pace <= 0 ? (stock > 0 ? 'idle' : 'idle')
        : stock <= 0 ? 'soldout' : cover! < 15 ? 'critical' : cover! <= 30 ? 'low' : cover! <= 45 ? 'watch' : 'ok';
      const incoming = incomingByKey.get(key) || 0;
      const suggested = pace > 0 ? Math.max(0, ceil10(pace * days - stock - incoming)) : 0;
      const isPinned = pinned.has(key);
      const mover = pace >= 0.15; // about 5 a month — below that, a sold-out length is not urgent on its own
      const priority = isPinned || (mover && (level === 'soldout' || level === 'critical') && suggested > 0);
      const addOn = !priority && suggested > 0 && level !== 'ok' && level !== 'idle';
      const row: VariantRow = { ...i, key, pace, cover, level, incoming, suggested, pinned: isPinned, priority, addOn };
      const gk = clean(i.product);
      let g = byProduct.get(gk);
      if (!g) { g = { key: gk, product: i.product, category: i.category || 'Other', imageUrl: '', rows: [], hasPriority: false, hasAddOn: false, urgency: 0 }; byProduct.set(gk, g); }
      g.rows.push(row);
      if (!g.imageUrl && i.imageUrl) g.imageUrl = i.imageUrl;
    }
    const out = Array.from(byProduct.values());
    for (const g of out) {
      // Urgent lengths first, then the ones running low, then the rest.
      g.rows.sort((a, b) =>
        Number(b.pinned) - Number(a.pinned) || Number(b.priority) - Number(a.priority) || Number(b.addOn) - Number(a.addOn)
        || LEVEL[a.level].rank - LEVEL[b.level].rank || b.pace - a.pace);
      g.hasPriority = g.rows.some(r => r.priority);
      g.hasAddOn = g.rows.some(r => r.addOn && r.pace >= 0.15);
      g.urgency = g.rows.filter(r => r.priority).reduce((s, r) => s + (r.pinned ? 1000 : 0) + r.pace, 0);
    }
    return out.sort((a, b) => b.urgency - a.urgency || a.product.localeCompare(b.product));
  }, [inv, skipped, paceMode, target, incomingByKey, pinned]);

  const categories = useMemo(() => Array.from(new Set(groups.map(g => g.category))).sort(), [groups]);
  const nowCount = groups.filter(g => g.hasPriority).length;
  const nextCount = groups.filter(g => !g.hasPriority && g.hasAddOn).length;
  const shown = useMemo(() => {
    const q = clean(search);
    return groups.filter(g => {
      if (category !== 'all' && g.category !== category) return false;
      if (q) return clean(g.product).includes(q) || clean(factoryNames[g.key] || '').includes(q);
      if (view === 'now') return g.hasPriority;
      if (view === 'next') return !g.hasPriority && g.hasAddOn;
      return true;
    }).slice(0, search || view !== 'all' ? 400 : 150);
  }, [groups, view, category, search, factoryNames]);

  const isOn = (r: VariantRow) => picks[r.key]?.on ?? ((r.priority || r.addOn) && r.suggested > 0);
  const qtyOf = (r: VariantRow) => picks[r.key]?.qty ?? r.suggested;
  const setPick = (key: string, p: { on?: boolean; qty?: number }) => setPicks(prev => ({ ...prev, [key]: { ...prev[key], ...p } }));

  // ── Actions ──
  async function createRun(g: Group) {
    const lines = g.rows.filter(r => isOn(r) && qtyOf(r) > 0).map(r => ({ product: r.product, variant: r.variant, qty: qtyOf(r) }));
    if (lines.length === 0) return;
    setSavingGroup(g.key); setError('');
    try {
      const res = await fetch('/api/reorders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines, orderedDate: todayPst(), eta: etaByGroup[g.key] ?? plusDays(30) }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d?.error || 'Could not save the order. Try again.'); return; }
      if (Array.isArray(d?.reorders)) setReorders(prev => [...prev, ...d.reorders]);
      setPicks(prev => { const next = { ...prev }; for (const r of g.rows) delete next[r.key]; return next; });
      loadReorders();
    } catch { setError('Could not save the order. Check your connection and try again.'); }
    finally { setSavingGroup(null); }
  }

  async function moveRun(ids: string[], stage: Stage | 'received') {
    const today = todayPst();
    const before = reorders;
    setReorders(prev => prev.map(r => !ids.includes(r.id) ? r
      : stage === 'received' ? { ...r, status: 'received' as const, receivedDate: today }
      : { ...r, status: 'open' as const, receivedDate: undefined, stage, stageDate: today }));
    setError('');
    try {
      const res = await fetch('/api/reorders', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stage', ids, stage }),
      });
      if (!res.ok) throw new Error();
    } catch { setReorders(before); setError('That change did not save. Try again.'); }
  }

  async function removeRun(ids: string[], name: string) {
    if (!window.confirm(`Remove the order for ${name}? Use this only if it was logged by mistake.`)) return;
    const before = reorders;
    setReorders(prev => prev.filter(r => !ids.includes(r.id)));
    try {
      for (const id of ids) {
        const res = await fetch('/api/reorders', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, action: 'delete' }) });
        if (!res.ok) throw new Error();
      }
    } catch { setReorders(before); setError('That order could not be removed. Try again.'); loadReorders(); }
  }

  async function saveFactoryName(productKey: string) {
    const name = factoryDraft.trim();
    setEditFactory(null);
    if ((factoryNames[productKey] || '') === name) return;
    setFactoryNames(prev => { const n = { ...prev }; if (name) n[productKey] = name; else delete n[productKey]; return n; });
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productKey, factoryName: name }) });
      if (!res.ok) throw new Error();
    } catch { setError('The factory name did not save. Try again.'); }
  }

  async function togglePin(key: string) {
    const on = !pinned.has(key);
    setPinned(prev => { const n = new Set(prev); if (on) n.add(key); else n.delete(key); return n; });
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinKey: key, pinned: on }) });
      if (!res.ok) throw new Error();
    } catch { setError('The priority flag did not save. Try again.'); }
  }

  async function skipVariant(r: VariantRow) {
    if (!window.confirm(`Stop suggesting ${r.product}${r.variant ? ` · ${r.variant}` : ''}? It can be brought back from the Inventory tab.`)) return;
    setSkipped(prev => new Set(prev).add(r.key));
    try { await fetch('/api/discontinued', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product: r.product, variant: r.variant }) }); } catch { /* next load reconciles */ }
  }

  // ── Production runs: open PO lines grouped by run ──
  const imageByProduct = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of groups) if (g.imageUrl) m.set(g.key, g.imageUrl);
    return m;
  }, [groups]);
  // Orders typed by hand ("EDGE STRAP" for "EDGE Strap - Crystal") still get
  // a photo: exact product first, then the closest name containing it.
  const imageFor = (product: string) => {
    const k = clean(product);
    const exact = imageByProduct.get(k);
    if (exact) return exact;
    let best = '';
    imageByProduct.forEach((url, key) => { if (!best && k.length >= 6 && (key.startsWith(k) || k.startsWith(key))) best = url; });
    return best;
  };
  interface Run { id: string; product: string; lines: Reorder[]; stage: Stage; eta?: string; orderedDate: string; orderedBy: string; units: number }
  const toRuns = (list: Reorder[]): Run[] => {
    const m = new Map<string, Run>();
    for (const r of list) {
      // Lines ordered together share a PO id; older lines are grouped by
      // product + order date, which is how they were placed.
      const id = `${r.po || r.orderedDate}|${clean(r.product)}|${r.stage || 'ordered'}`;
      let run = m.get(id);
      if (!run) { run = { id, product: r.product, lines: [], stage: r.stage || 'ordered', eta: r.eta, orderedDate: r.orderedDate, orderedBy: r.orderedBy, units: 0 }; m.set(id, run); }
      run.lines.push(r); run.units += r.qty;
      if (r.eta && (!run.eta || r.eta < run.eta)) run.eta = r.eta;
    }
    return Array.from(m.values()).sort((a, b) => (a.eta || '9999').localeCompare(b.eta || '9999'));
  };
  const runs = useMemo(() => toRuns(openReorders), [openReorders]); // eslint-disable-line react-hooks/exhaustive-deps
  const receivedRuns = useMemo(
    () => toRuns(reorders.filter(r => r.status === 'received')).sort((a, b) => (b.lines[0].receivedDate || '').localeCompare(a.lines[0].receivedDate || '')).slice(0, 12),
    [reorders] // eslint-disable-line react-hooks/exhaustive-deps
  );

  function etaBadge(eta?: string): { label: string; cls: string } {
    if (!eta) return { label: 'No arrival date', cls: 'bg-gray-100 text-gray-500' };
    const d = Math.round((Date.parse(eta) - Date.parse(todayPst())) / 86400000);
    if (d < 0) return { label: `Overdue ${-d}d`, cls: 'bg-red-100 text-red-700' };
    if (d === 0) return { label: 'Due today', cls: 'bg-green-100 text-green-700' };
    if (d <= 7) return { label: `Due in ${d}d`, cls: 'bg-green-100 text-green-700' };
    return { label: `Due ${shortDate(eta)}`, cls: 'bg-white text-gray-600 border border-gray-200' };
  }

  function copyRun(run: Run) {
    const fname = factoryNames[clean(run.product)];
    const text = [
      `${client.name} order — ${shortDate(run.orderedDate)}`,
      fname ? `${fname} (${run.product})` : run.product,
      ...run.lines.map(l => `  ${l.variant || 'One size'}: ${l.qty}`),
      `Total: ${run.units} units`,
    ].join('\n');
    try { navigator.clipboard.writeText(text); setCopiedRun(run.id); setTimeout(() => setCopiedRun(null), 2000); } catch { /* clipboard blocked */ }
  }

  const stageIdx = (s: Stage) => STAGES.findIndex(x => x.key === s);

  return (
    <div>
      <Header
        title="Production Board"
        subtitle="What to make next, grouped by product with every length together, and where each order is at the factory."
      />

      {error && (
        <div role="alert" className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 mb-4 text-sm text-red-700">
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError('')} className="font-bold px-1" aria-label="Dismiss">✕</button>
        </div>
      )}
      {!storeReady && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-2.5 mb-4 text-sm text-amber-800">
          Order storage is not connected on this deployment, so orders cannot be saved yet.
        </div>
      )}

      {/* ── In the works: one column per stage, one tap to move a run on ── */}
      <section className="mb-8" aria-label="Orders in the works">
        <div className="flex items-baseline gap-2 mb-3">
          <h2 className="text-base font-bold text-gray-900">In the works</h2>
          <span className="text-xs text-gray-500">{runs.length ? `${runs.length} order${runs.length === 1 ? '' : 's'} · ${runs.reduce((s, r) => s + r.units, 0).toLocaleString()} units` : 'Nothing on order'}</span>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {STAGES.map((st, si) => {
            const col = runs.filter(r => r.stage === st.key);
            return (
              <div key={st.key} className={`rounded-2xl border ${st.tone} p-3`}>
                <p className={`text-sm font-bold ${st.head} mb-2.5 flex items-center gap-1.5`}>
                  <span aria-hidden>{st.icon}</span>{st.label}
                  <span className="ml-auto text-xs font-semibold bg-white/80 rounded-full px-2 py-0.5">{col.length}</span>
                </p>
                {col.length === 0 && <p className="text-xs text-gray-500 py-3 text-center">Nothing here</p>}
                <div className="flex flex-col gap-2.5">
                  {col.map(run => {
                    const badge = etaBadge(run.eta);
                    const ids = run.lines.map(l => l.id);
                    const fname = factoryNames[clean(run.product)];
                    const img = imageFor(run.product);
                    return (
                      <div key={run.id} className="bg-white rounded-xl border border-gray-200 p-3 shadow-sm">
                        <div className="flex gap-3">
                          <Photo url={img} name={run.product} size={56} onOpen={() => setZoom({ url: img, name: run.product })} />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold text-gray-900 leading-snug break-words">{run.product}</p>
                            {fname && <p className="text-xs text-amber-800 mt-0.5">Factory name: <b>{fname}</b></p>}
                            <div className="flex flex-wrap gap-1 mt-1.5">
                              {run.lines.map(l => (
                                <span key={l.id} className="text-xs bg-gray-100 text-gray-700 rounded-md px-1.5 py-0.5">
                                  {l.variant ? `${l.variant} ` : ''}<b>×{l.qty.toLocaleString()}</b>
                                </span>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2.5 text-xs text-gray-500">
                          <span className={`font-semibold rounded-full px-2 py-0.5 ${badge.cls}`}>{badge.label}</span>
                          <span>Ordered {shortDate(run.orderedDate)}{run.orderedBy ? ` by ${run.orderedBy}` : ''}</span>
                        </div>
                        <div className="flex items-center gap-2 mt-2.5">
                          <button type="button"
                            onClick={() => moveRun(ids, si === STAGES.length - 1 ? 'received' : STAGES[si + 1].key)}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-gray-900 text-white hover:bg-gray-700 active:bg-black">
                            {st.next} →
                          </button>
                          {si > 0 && (
                            <button type="button" onClick={() => moveRun(ids, STAGES[si - 1].key)} title={`Move back to ${STAGES[si - 1].label}`}
                              className="text-sm font-semibold px-3 py-2.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50" aria-label={`Move back to ${STAGES[si - 1].label}`}>
                              ←
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-3 mt-2 text-xs">
                          <button type="button" onClick={() => copyRun(run)} className="font-semibold text-gray-500 hover:text-gray-800">
                            {copiedRun === run.id ? 'Copied' : 'Copy for factory'}
                          </button>
                          <button type="button" onClick={() => removeRun(ids, run.product)} className="ml-auto text-gray-400 hover:text-red-600">Remove</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        {receivedRuns.length > 0 && (
          <div className="mt-3">
            <button type="button" onClick={() => setShowReceived(v => !v)} className="text-xs font-semibold text-gray-500 hover:text-gray-800">
              {showReceived ? 'Hide recently received' : `Recently received (${receivedRuns.length})`}
            </button>
            {showReceived && (
              <div className="mt-2 flex flex-col gap-1.5">
                {receivedRuns.map(run => (
                  <div key={run.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-white border border-gray-100 rounded-lg px-3 py-2 text-xs text-gray-600">
                    <span className="font-semibold text-gray-800 flex-1 min-w-0 break-words">{run.product}</span>
                    <span>{run.lines.map(l => `${l.variant ? l.variant + ' ' : ''}×${l.qty}`).join(' · ')}</span>
                    <span>Received {shortDate(run.lines[0].receivedDate)}</span>
                    <button type="button" onClick={() => moveRun(run.lines.map(l => l.id), 'shipped')} className="font-semibold text-gray-500 hover:text-gray-800 underline">Undo</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <p className="text-xs text-gray-400 mt-2">Marking an order Received closes it here. Stock counts still come from Shopify, so receive the shipment there as usual.</p>
      </section>

      {/* ── To make ── */}
      <section aria-label="Products to make">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-3">
          <h2 className="text-base font-bold text-gray-900">To make</h2>
          <Segmented label="Sales pace" value={has30 ? paceMode : '90'} onChange={setPaceMode}
            options={has30 ? [{ v: '30', l: 'Last 30 days' }, { v: '90', l: 'Last 90 days' }] : [{ v: '90', l: 'Last 90 days' }]} />
          <Segmented label="Make enough for" value={target} onChange={setTarget} options={[{ v: '60', l: '60 days' }, { v: '90', l: '90 days' }]} />
        </div>

        <div className="flex flex-wrap items-center gap-2 mb-3">
          {([['now', `Make now (${nowCount})`], ['next', `Running low (${nextCount})`], ['all', 'All products']] as const).map(([v, l]) => (
            <button key={v} type="button" onClick={() => { setView(v); setSearch(''); }}
              className={`text-sm font-semibold px-3.5 py-2 rounded-full border ${view === v && !search ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-400'}`}>
              {l}
            </button>
          ))}
          <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search product or factory name"
            aria-label="Search product or factory name"
            className="flex-1 min-w-[180px] text-sm border border-gray-200 rounded-full px-4 py-2 focus:outline-none focus:border-gray-500" />
        </div>
        {categories.length > 1 && (
          <div className="flex gap-1.5 flex-wrap mb-4">
            {['all', ...categories].map(c => (
              <button key={c} type="button" onClick={() => setCategory(c)}
                className={`text-xs px-2.5 py-1 rounded-full border ${category === c ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400'}`}>
                {c === 'all' ? 'All types' : c}
              </button>
            ))}
          </div>
        )}

        {status === 'loading' && <p className="text-sm text-gray-400 py-10 text-center">Loading stock from Shopify…</p>}
        {status === 'error' && (
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
            Stock levels could not be loaded from Shopify. Reload the page in a minute. Orders above are still up to date.
          </div>
        )}
        {status === 'ok' && shown.length === 0 && (
          <p className="text-sm text-gray-500 py-10 text-center bg-white border border-gray-100 rounded-2xl">
            {search ? 'No product matches that search.' : view === 'now' ? 'Nothing urgent. Everything selling is covered by stock or an open order.' : 'Nothing in this list.'}
          </p>
        )}

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
          {shown.map(g => {
            const fname = factoryNames[g.key];
            const selected = g.rows.filter(r => isOn(r) && qtyOf(r) > 0);
            const units = selected.reduce((s, r) => s + qtyOf(r), 0);
            const editing = editFactory === g.key;
            return (
              <article key={g.key} className={`bg-white rounded-2xl border shadow-sm p-4 ${g.hasPriority ? 'border-orange-200' : 'border-gray-100'}`}>
                <div className="flex gap-3.5">
                  <Photo url={g.imageUrl} name={g.product} size={88} onOpen={() => setZoom({ url: g.imageUrl, name: g.product })} />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-base font-bold text-gray-900 leading-snug break-words">{g.product}</h3>
                    <p className="text-xs text-gray-400 mt-0.5">{g.category}</p>
                    {editing ? (
                      <form onSubmit={e => { e.preventDefault(); saveFactoryName(g.key); }} className="flex items-center gap-1.5 mt-1.5">
                        <input autoFocus value={factoryDraft} onChange={e => setFactoryDraft(e.target.value)} onBlur={() => saveFactoryName(g.key)}
                          placeholder="What the factory calls it" aria-label={`Factory name for ${g.product}`}
                          className="flex-1 min-w-0 text-sm border border-amber-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-amber-200" />
                        <button type="submit" className="text-xs font-bold px-2.5 py-2 rounded-lg bg-amber-500 text-white">Save</button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => { setEditFactory(g.key); setFactoryDraft(fname || ''); }}
                        className={`mt-1.5 text-xs rounded-lg px-2 py-1 text-left ${fname ? 'bg-amber-50 border border-amber-200 text-amber-900' : 'border border-dashed border-gray-300 text-gray-500 hover:border-gray-500'}`}>
                        {fname ? <>Factory name: <b>{fname}</b> <span className="text-amber-600">· edit</span></> : '+ Add the factory’s name for this'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="mt-3 flex flex-col divide-y divide-gray-100 border-t border-gray-100">
                  {g.rows.map(r => {
                    const lv = LEVEL[r.level];
                    const on = isOn(r);
                    const qty = qtyOf(r);
                    return (
                      <div key={r.key} className={`py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 ${r.priority ? 'bg-orange-50/60 -mx-4 px-4' : ''}`}>
                        <label className="flex items-start gap-2.5 min-w-0 flex-1 basis-[190px] cursor-pointer">
                          <input type="checkbox" checked={on} onChange={e => setPick(r.key, { on: e.target.checked, qty: e.target.checked && qty === 0 ? 10 : qty })}
                            className="w-5 h-5 mt-0.5 shrink-0 accent-gray-900" aria-label={`Include ${r.variant || r.product} in this order`} />
                          <span className="min-w-0">
                            <span className="block text-sm font-semibold text-gray-900 break-words">{r.variant || 'One size'}</span>
                            <span className="block text-xs text-gray-500">
                              {r.currentStock.toLocaleString()} on hand
                              {r.pace > 0 ? ` · sells ${Math.max(1, Math.round(r.pace * 30))}/mo` : ''}
                              {r.cover !== null && r.currentStock > 0 ? ` · ${Math.round(r.cover)} days left` : ''}
                            </span>
                            <span className="flex items-center gap-1.5 flex-wrap mt-1">
                              {r.priority && <span className="text-xs font-bold rounded-full px-2 py-0.5 bg-orange-500 text-white">Priority</span>}
                              {r.addOn && <span className="text-xs font-semibold rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">Same run</span>}
                              <span className="text-xs font-semibold rounded-full px-2 py-0.5" style={{ background: lv.bg, color: lv.text }}>{lv.label}</span>
                              {r.incoming > 0 && <span className="text-xs font-semibold rounded-full px-2 py-0.5 bg-violet-100 text-violet-700">{r.incoming.toLocaleString()} on order</span>}
                            </span>
                          </span>
                        </label>
                        <div className="flex items-center gap-1 ml-auto">
                          <button type="button" onClick={() => togglePin(r.key)} title={r.pinned ? 'Remove priority flag' : 'Flag as a priority request'}
                            aria-pressed={r.pinned} aria-label={r.pinned ? 'Remove priority flag' : 'Flag as a priority request'}
                            className={`w-9 h-9 rounded-lg text-base ${r.pinned ? 'bg-orange-100 text-orange-600' : 'text-gray-300 hover:text-orange-500 hover:bg-gray-50'}`}>
                            {r.pinned ? '★' : '☆'}
                          </button>
                          <div className={`flex items-center rounded-lg border ${on ? 'border-gray-300' : 'border-gray-100 opacity-50'}`}>
                            <button type="button" onClick={() => setPick(r.key, { on: true, qty: Math.max(0, qty - 10) })} className="w-9 h-9 text-lg text-gray-600 hover:bg-gray-50 rounded-l-lg" aria-label="10 fewer">−</button>
                            <input type="number" min={0} step={10} value={qty} onChange={e => setPick(r.key, { on: true, qty: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
                              aria-label={`Quantity for ${r.variant || r.product}`}
                              className="w-14 h-9 text-center text-sm font-bold text-gray-900 border-x border-gray-200 focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
                            <button type="button" onClick={() => setPick(r.key, { on: true, qty: qty + 10 })} className="w-9 h-9 text-lg text-gray-600 hover:bg-gray-50 rounded-r-lg" aria-label="10 more">+</button>
                          </div>
                          <button type="button" onClick={() => skipVariant(r)} title="Not reordering this one" aria-label={`Stop suggesting ${r.variant || r.product}`}
                            className="w-8 h-9 text-gray-300 hover:text-red-500">✕</button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="text-sm text-gray-700 flex-1 min-w-[150px]">
                    {selected.length > 0
                      ? <><b>{units.toLocaleString()} units</b> across {selected.length} {selected.length === 1 ? 'line' : 'lines'}</>
                      : <span className="text-gray-400">Tick what to make</span>}
                  </p>
                  <label className="text-xs text-gray-500 flex items-center gap-1.5">
                    Arrives by
                    <input type="date" value={etaByGroup[g.key] ?? plusDays(30)} onChange={e => setEtaByGroup(prev => ({ ...prev, [g.key]: e.target.value }))}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 text-gray-800" />
                  </label>
                  <button type="button" disabled={selected.length === 0 || savingGroup === g.key || !storeReady} onClick={() => createRun(g)}
                    className="text-sm font-bold px-4 py-2.5 rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:bg-gray-200 disabled:text-gray-400">
                    {savingGroup === g.key ? 'Saving…' : 'Order placed'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        {status === 'ok' && (
          <p className="text-xs text-gray-400 mt-4">
            Priority = sold out or under 15 days of stock on a length that sells at least 5 a month, or anything starred. Same run = another length of the same product with 45 days or less.
            Quantities cover the chosen number of days at the chosen pace, less stock on hand and units already on order, rounded up to the next 10.
          </p>
        )}
      </section>

      {zoom && zoom.url && (
        <div role="dialog" aria-modal="true" aria-label={zoom.name} onClick={() => setZoom(null)}
          className="fixed inset-0 z-50 bg-black/70 flex flex-col items-center justify-center p-4 cursor-zoom-out">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={thumb(zoom.url, 1200)} alt={zoom.name} className="max-w-full max-h-[80vh] rounded-2xl bg-white" />
          <p className="text-white font-bold mt-3 text-center">{zoom.name}{factoryNames[clean(zoom.name)] ? ` · Factory name: ${factoryNames[clean(zoom.name)]}` : ''}</p>
        </div>
      )}
    </div>
  );
}
