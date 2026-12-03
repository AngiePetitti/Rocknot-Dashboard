'use client';

import { cachedJson } from '@/src/lib/clientCache';
import { useEffect, useMemo, useState } from 'react';
import Header from '@/src/components/Header';
import { useClient } from '@/src/components/ClientProvider';
import { RunStages, Photo, Lightbox, toRuns, clean, todayPst, plusDays, shortDate, Line, RunPatch } from '@/src/components/production/RunCards';

// ── Production Board ─────────────────────────────────────────────────────
// The reorder workflow the team used to run from a Google Sheet, in four steps:
//   1. Needs ordering — every product that needs a production run, one card
//      per product (photo, our name, the factory's name) with ALL its lengths
//      together. The urgent length is first; lengths running low are ticked
//      too, because once material is ordered they are made in the same run.
//      "Send for approval" turns the ticked lines into a request.
//   2. To approve — the owner adjusts quantities and approves (or declines).
//   3. Factory queue — approved orders waiting for the factory to start.
//   4. In production & shipping — estimated completion, then shipping details
//      and arrival, then Received.
// The factory updates steps 3–4 itself from a private link (/factory/<token>).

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

type Reorder = Line;

type Level = 'soldout' | 'critical' | 'low' | 'watch' | 'ok' | 'idle';
const LEVEL: Record<Level, { label: string; bg: string; text: string; rank: number }> = {
  soldout:  { label: 'Sold out', bg: '#fee2e2', text: '#b91c1c', rank: 0 },
  critical: { label: 'Critical', bg: '#ffedd5', text: '#c2410c', rank: 1 },
  low:      { label: 'Low',      bg: '#fef9c3', text: '#a16207', rank: 2 },
  watch:    { label: 'Watch',    bg: '#e0f2fe', text: '#0369a1', rank: 3 },
  ok:       { label: 'Healthy',  bg: '#dcfce7', text: '#15803d', rank: 4 },
  idle:     { label: 'No sales', bg: '#f3f4f6', text: '#6b7280', rank: 5 },
};

// Hand-typed PO names never byte-match Shopify's strings (curly quotes,
// hyphens, "Default Title") — compare on letters and digits only. Same rule
// as the Inventory tab, so orders logged there line up here.
const normKey = (product: string, variant: string) => `${clean(product)}|${clean(variant)}`;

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
  daysLeft: number; // days of stock on the length closest to running out (0 = sold out; Infinity = nothing selling)
}

function Picker<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-gray-500">
      {label}
      <select value={value} onChange={e => onChange(e.target.value as T)}
        className="text-xs font-semibold text-gray-800 bg-gray-50 border border-gray-200 rounded-md pl-2 pr-6 py-1 focus:outline-none focus:border-gray-400">
        {options.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
      </select>
    </label>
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
  // Products saved for a later season, by product key: hidden from the reorder
  // lists until the date, then brought back with a reminder.
  const [seasonal, setSeasonal] = useState<Record<string, { until: string; note: string }>>({});
  const [seasonForm, setSeasonForm] = useState<string | null>(null);
  const [seasonDate, setSeasonDate] = useState('');
  const [seasonNote, setSeasonNote] = useState('');
  const [error, setError] = useState('');

  const [paceMode, setPaceMode] = useState<'30' | '90'>('30');
  const [target, setTarget] = useState<'60' | '90'>('60');
  const [view, setView] = useState<'now' | 'next' | 'all' | 'later'>('now');
  const [sort, setSort] = useState<'most' | 'least' | 'name'>('most');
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
  const [tab, setTab] = useState<'need' | 'approve' | 'factory' | 'making'>('need');
  const [factoryPath, setFactoryPath] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  // Quantities the approver changed on a request, by line id.
  const [approveQty, setApproveQty] = useState<Record<string, number>>({});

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
      .then(d => { if (d?.factoryNames) setFactoryNames(d.factoryNames); if (Array.isArray(d?.pinned)) setPinned(new Set(d.pinned)); if (d?.seasonal && typeof d.seasonal === 'object') setSeasonal(d.seasonal); if (d?.factoryPath) setFactoryPath(d.factoryPath); })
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
      if (!g) { g = { key: gk, product: i.product, category: i.category || 'Other', imageUrl: '', rows: [], hasPriority: false, hasAddOn: false, urgency: 0, daysLeft: Infinity }; byProduct.set(gk, g); }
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
      // How close the product is to running out: its worst length that sells.
      // A length already covered by an order counts as its real days of stock,
      // so the order of the list does not jump around as requests are sent.
      g.daysLeft = g.rows.filter(r => r.pace >= 0.15 || r.pinned).reduce((m, r) => Math.min(m, r.pinned ? -1 : r.cover ?? Infinity), Infinity);
      g.urgency = g.rows.filter(r => r.priority).reduce((s, r) => s + (r.pinned ? 1000 : 0) + r.pace, 0);
    }
    return out.sort((a, b) => b.urgency - a.urgency || a.product.localeCompare(b.product));
  }, [inv, skipped, paceMode, target, incomingByKey, pinned]);

  const categories = useMemo(() => Array.from(new Set(groups.map(g => g.category))).sort(), [groups]);
  const today = todayPst();
  // Saved for later = has a date still ahead. Due = the date has arrived.
  const isParked = (g: Group) => !!seasonal[g.key] && seasonal[g.key].until > today;
  const isDue = (g: Group) => !!seasonal[g.key] && seasonal[g.key].until <= today;
  const nowCount = groups.filter(g => !isParked(g) && (g.hasPriority || isDue(g))).length;
  const nextCount = groups.filter(g => !isParked(g) && !isDue(g) && !g.hasPriority && g.hasAddOn).length;
  const laterCount = groups.filter(isParked).length;
  const dueCount = groups.filter(isDue).length;
  const shown = useMemo(() => {
    const q = clean(search);
    return groups.filter(g => {
      if (category !== 'all' && g.category !== category) return false;
      if (q) return clean(g.product).includes(q) || clean(factoryNames[g.key] || '').includes(q);
      if (view === 'later') return isParked(g);
      if (isParked(g)) return false;
      if (view === 'now') return g.hasPriority || isDue(g);
      if (view === 'next') return !isDue(g) && !g.hasPriority && g.hasAddOn;
      return true;
    }).sort((a, b) =>
      // Saved for later: soonest season first. Elsewhere, products whose season has arrived lead.
      view === 'later' && !q ? seasonal[a.key].until.localeCompare(seasonal[b.key].until) || a.product.localeCompare(b.product)
        : Number(isDue(b)) - Number(isDue(a)) || (sort === 'name' ? a.product.localeCompare(b.product)
        // Most critical = fewest days of stock left; ties go to the faster seller.
        : ((a.daysLeft - b.daysLeft) || 0) * (sort === 'least' ? -1 : 1) || b.urgency - a.urgency || a.product.localeCompare(b.product))
    ).slice(0, search || view !== 'all' ? 400 : 150);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, view, category, search, factoryNames, sort, seasonal, today]);
  // With "All types" chosen the cards are listed under their product type.
  const sections = useMemo(() => {
    if (category !== 'all') return [{ title: '', list: shown }];
    const m = new Map<string, Group[]>();
    for (const g of shown) { const l = m.get(g.category); if (l) l.push(g); else m.set(g.category, [g]); }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([title, list]) => ({ title, list }));
  }, [shown, category]);

  // Healthy lengths nobody ticked fold away so a card is only as tall as the
  // lengths that need a decision. A card with nothing else shows everything.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const needsLook = (r: VariantRow) => r.priority || r.addOn || r.pinned || r.incoming > 0 || (r.level !== 'ok' && r.level !== 'idle') || picks[r.key]?.on === true;
  const visibleRows = (g: Group) => expanded.has(g.key) || !g.rows.some(needsLook) ? g.rows : g.rows.filter(needsLook);
  // Two columns on wide screens, each card going to the shorter column, so a
  // tall card never leaves a hole beside it and the most critical stay on top.
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1280px)');
    const on = () => setWide(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const splitColumns = (list: Group[]): Group[][] => {
    if (!wide) return [list];
    const cols: Group[][] = [[], []];
    const h = [0, 0];
    for (const g of list) {
      const c = h[1] < h[0] ? 1 : 0;
      cols[c].push(g);
      h[c] += 230 + visibleRows(g).length * 90 + (visibleRows(g).length < g.rows.length ? 36 : 0);
    }
    return cols;
  };

  // "When does this arrive, and will stock last until then?" for a line on an
  // open order: sales pace now vs stock on hand vs the order's arrival date.
  const lineNote = (l: Line): string => {
    const item = inv.find(i => normKey(i.product, i.variant) === normKey(l.product, l.variant));
    if (!item) return '';
    const pace = paceMode === '30' && typeof item.unitsSold30d === 'number' ? item.unitsSold30d / 30 : item.unitsSold90d / 90;
    if (pace <= 0) return '';
    // Shipped: the arrival date. In production: a week after it is finished.
    // Not started: the date it was asked for.
    const arrival = l.stage === 'shipped' ? l.eta : l.stage === 'production' && l.estCompletion
      ? new Date(Date.parse(l.estCompletion + 'T12:00:00') + 7 * 86400000).toLocaleDateString('en-CA') : l.eta;
    if (!arrival) return '';
    const daysToArrival = Math.round((Date.parse(arrival) - Date.parse(todayPst())) / 86400000);
    const daysOfStock = Math.max(0, item.currentStock) / pace;
    if (daysOfStock >= daysToArrival) return '';
    const name = l.variant || 'This';
    return item.currentStock <= 0
      ? `${name}: sold out now, about ${Math.max(0, daysToArrival)} days until this arrives`
      : `${name}: ${item.currentStock} left, sells out in about ${Math.round(daysOfStock)} days, ${Math.round(daysToArrival - daysOfStock)} days before this arrives`;
  };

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

  async function updateRun(ids: string[], patch: RunPatch & { qtys?: Record<string, number> }) {
    const today = todayPst();
    const before = reorders;
    const { stage, qtys, shipQtys, ...fields } = patch;
    // A part shipment splits lines on the server, so the list is reloaded instead of guessed.
    if (!shipQtys) setReorders(prev => prev.map(r => {
      if (!ids.includes(r.id)) return r;
      const next = { ...r, ...fields, ...(qtys?.[r.id] ? { qty: qtys[r.id] } : {}) };
      if (stage === 'received') return { ...next, status: 'received' as const, receivedDate: today };
      if (stage) return { ...next, status: 'open' as const, receivedDate: undefined, stage, stageDate: today, ...(stage === 'ordered' && r.stage === 'pending' ? { approvedBy: 'you' } : {}) };
      return next;
    }));
    setError('');
    try {
      const res = await fetch('/api/reorders', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stage', ids, ...patch }),
      });
      if (!res.ok) throw new Error();
      if (shipQtys) loadReorders();
    } catch { setReorders(before); setError('That change did not save. Try again.'); }
  }

  async function removeRun(ids: string[], name: string) {
    if (!window.confirm(`Remove the order for ${name}?`)) return;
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

  // until = a date saves the product for that season; '' brings it back.
  async function saveSeason(productKey: string, until: string, note: string) {
    setSeasonForm(null);
    const before = seasonal;
    setSeasonal(prev => { const n = { ...prev }; if (until) n[productKey] = { until, note: note.trim() }; else delete n[productKey]; return n; });
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seasonKey: productKey, until, note }) });
      if (!res.ok) throw new Error();
    } catch { setSeasonal(before); setError('That did not save. Try again.'); }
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
  const runs = useMemo(() => toRuns(openReorders), [openReorders]);
  const pendingRuns = useMemo(() => runs.filter(r => r.stage === 'pending').sort((a, b) => a.orderedDate.localeCompare(b.orderedDate)), [runs]);
  const queueCount = runs.filter(r => r.stage === 'ordered').length;
  const makingCount = runs.filter(r => r.stage === 'production' || r.stage === 'shipped').length;
  const receivedRuns = useMemo(
    () => toRuns(reorders.filter(r => r.status === 'received')).sort((a, b) => (b.lines[0].receivedDate || '').localeCompare(a.lines[0].receivedDate || '')).slice(0, 12),
    [reorders]
  );

  const factoryUrl = factoryPath && typeof window !== 'undefined' ? `${window.location.origin}${factoryPath}` : '';
  function copyFactoryLink() {
    try { navigator.clipboard.writeText(factoryUrl); setLinkCopied(true); setTimeout(() => setLinkCopied(false), 2000); } catch { /* clipboard blocked */ }
  }
  async function resetFactoryLink() {
    if (!window.confirm('Make a new factory link? The old link stops working straight away.')) return;
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resetFactoryLink: true }) });
      const d = await res.json();
      if (!res.ok || !d?.factoryPath) throw new Error();
      setFactoryPath(d.factoryPath);
    } catch { setError('The factory link could not be reset. Try again.'); }
  }

  const TABS = [
    { key: 'need' as const,    step: 1, label: 'Needs ordering',           count: nowCount },
    { key: 'approve' as const, step: 2, label: 'To approve',               count: pendingRuns.length },
    { key: 'factory' as const, step: 3, label: 'Factory queue',            count: queueCount },
    { key: 'making' as const,  step: 4, label: 'In production & shipping', count: makingCount },
  ];

  return (
    <div>
      <Header
        title="Production Board"
        subtitle="What needs ordering from selling pace, what is waiting for approval, and where each order is at the factory."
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

      {/* ── The four steps ── */}
      <div role="tablist" aria-label="Production steps" className="grid grid-cols-2 lg:grid-cols-4 gap-2 mb-5">
        {TABS.map(t => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
            className={`text-left rounded-xl border px-3 py-2.5 ${tab === t.key ? 'bg-violet-600 border-violet-600 text-white' : 'bg-white border-gray-200 text-gray-700 hover:border-gray-400'}`}>
            <span className={`block text-xs ${tab === t.key ? 'text-violet-200' : 'text-gray-400'}`}>Step {t.step}</span>
            <span className="flex items-center gap-2">
              <span className="text-sm font-bold leading-tight">{t.label}</span>
              <span className={`ml-auto text-xs font-bold rounded-full px-2 py-0.5 ${tab === t.key ? 'bg-white text-violet-700' : t.count > 0 && t.key === 'approve' ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-700'}`}>{t.count}</span>
            </span>
          </button>
        ))}
      </div>

      {/* ── Step 2: requests waiting for approval ── */}
      {tab === 'approve' && (
        <section aria-label="Orders to approve">
          <p className="text-sm text-gray-600 mb-3">Requests from the Needs ordering list. Change any quantity, then approve. Approved orders go to the factory queue.</p>
          {pendingRuns.length === 0 && (
            <p className="text-sm text-gray-500 py-10 text-center bg-white border border-gray-100 rounded-2xl">Nothing waiting for approval.</p>
          )}
          {/* Newspaper-style columns: each card sits right under the one above, whatever their heights. */}
          <div className="columns-1 xl:columns-2 gap-4">
            {pendingRuns.map(run => {
              const ids = run.lines.map(l => l.id);
              const fname = factoryNames[clean(run.product)];
              const img = imageFor(run.product);
              const qtyFor = (l: Line) => approveQty[l.id] ?? l.qty;
              const total = run.lines.reduce((s2, l) => s2 + qtyFor(l), 0);
              const changed: Record<string, number> = {};
              for (const l of run.lines) if (qtyFor(l) !== l.qty && qtyFor(l) > 0) changed[l.id] = qtyFor(l);
              return (
                <article key={run.id} className="bg-white rounded-2xl border border-orange-200 shadow-sm p-4 mb-4 break-inside-avoid">
                  <div className="flex gap-3.5">
                    <Photo url={img} name={run.product} size={88} onOpen={() => setZoom({ url: img, name: run.product })} />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-base font-bold text-gray-900 leading-snug break-words">{run.product}</h3>
                      {fname && <p className="text-xs text-amber-800 mt-0.5">Factory name: <b>{fname}</b></p>}
                      <p className="text-xs text-gray-500 mt-1">
                        Requested {shortDate(run.orderedDate)}{run.orderedBy ? ` by ${run.orderedBy}` : ''}{run.eta ? ` · needed by ${shortDate(run.eta)}` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-col divide-y divide-gray-100 border-t border-gray-100">
                    {run.lines.map(l => {
                      const stock = inv.find(i => normKey(i.product, i.variant) === normKey(l.product, l.variant));
                      return (
                        <div key={l.id} className="py-2.5 flex items-center gap-3">
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-gray-900 break-words">{l.variant || 'One size'}</span>
                            {stock && <span className="block text-xs text-gray-500">{stock.currentStock.toLocaleString()} on hand</span>}
                          </span>
                          <div className="flex items-center rounded-lg border border-gray-300">
                            <button type="button" onClick={() => setApproveQty(p => ({ ...p, [l.id]: Math.max(10, qtyFor(l) - 10) }))} className="w-9 h-9 text-lg text-gray-600 hover:bg-gray-50 rounded-l-lg" aria-label="10 fewer">−</button>
                            <input type="number" min={1} step={10} value={qtyFor(l)} onChange={e => setApproveQty(p => ({ ...p, [l.id]: Math.max(1, Math.round(Number(e.target.value) || 1)) }))}
                              aria-label={`Quantity for ${l.variant || l.product}`}
                              className="w-14 h-9 text-center text-sm font-bold text-gray-900 border-x border-gray-200 focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none" />
                            <button type="button" onClick={() => setApproveQty(p => ({ ...p, [l.id]: qtyFor(l) + 10 }))} className="w-9 h-9 text-lg text-gray-600 hover:bg-gray-50 rounded-r-lg" aria-label="10 more">+</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <p className="text-sm text-gray-700 flex-1 min-w-[120px]"><b>{total.toLocaleString()} units</b></p>
                    <button type="button" onClick={() => removeRun(ids, run.product)}
                      className="text-sm font-semibold px-4 py-2.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">Decline</button>
                    <button type="button" onClick={() => updateRun(ids, { stage: 'ordered', ...(Object.keys(changed).length ? { qtys: changed } : {}) })}
                      className="text-sm font-bold px-5 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">Approve</button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* ── Step 3: approved, waiting for the factory ── */}
      {tab === 'factory' && (
        <section aria-label="Factory queue">
          <div className="bg-white border border-gray-200 rounded-2xl px-4 py-3 mb-4">
            <p className="text-sm font-bold text-gray-900">The factory&apos;s own page</p>
            <p className="text-xs text-gray-600 mt-0.5 mb-2">Send the factory this private link. It needs no login and shows only approved orders, with photos. They tap Start production, set the completion date, and add shipping details there. Anyone with the link can update statuses, so share it only with the factory.</p>
            {factoryUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="flex-1 min-w-[200px] text-xs bg-gray-50 border border-gray-200 rounded-lg px-2.5 py-2 text-gray-700 break-all">{factoryUrl}</code>
                <button type="button" onClick={copyFactoryLink} className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{linkCopied ? 'Copied' : 'Copy link'}</button>
                <a href={factoryUrl} target="_blank" rel="noreferrer" className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-200 text-gray-700">Preview</a>
                <button type="button" onClick={resetFactoryLink} className="text-xs text-gray-400 hover:text-red-600">Reset link</button>
              </div>
            ) : <p className="text-xs text-gray-500">The link is not available yet. Reload the page.</p>}
          </div>
          <RunStages runs={runs} show={['ordered']} mode="team" imageFor={imageFor} factoryNames={factoryNames}
            onUpdate={updateRun} onRemove={removeRun} onZoom={setZoom} brand={client.name} lineNote={lineNote} />
        </section>
      )}

      {/* ── Step 4: being made, then on its way ── */}
      {tab === 'making' && (
        <section aria-label="In production and shipping">
          <RunStages runs={runs} show={['production', 'shipped']} mode="team" imageFor={imageFor} factoryNames={factoryNames}
            onUpdate={updateRun} onRemove={removeRun} onZoom={setZoom} brand={client.name} lineNote={lineNote} />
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
                      <button type="button" onClick={() => updateRun(run.lines.map(l => l.id), { stage: 'shipped' })} className="font-semibold text-gray-500 hover:text-gray-800 underline">Undo</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <p className="text-xs text-gray-400 mt-3">Marking an order Received closes it here. Stock counts still come from Shopify, so receive the shipment there as usual.</p>
        </section>
      )}

      {/* ── Step 1: what the selling pace says to make ── */}
      {tab === 'need' && (
      <section aria-label="Products that need ordering">
        <h2 className="sr-only">Needs ordering</h2>
        {/* One toolbar: which list (the only coloured part), then filters and settings in quiet grey. */}
        <div className="bg-white border border-gray-200 rounded-2xl mb-4">
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 px-2 pt-1 border-b border-gray-100">
            {([['now', 'Make now', nowCount, 'bg-orange-100 text-orange-700'], ['next', 'Running low', nextCount, 'bg-amber-100 text-amber-800'],
              ['all', 'All products', null, ''], ['later', 'Saved for later', laterCount, 'bg-sky-100 text-sky-800']] as const).map(([v, l, n, chip]) => {
              const active = view === v && !search;
              return (
                <button key={v} type="button" onClick={() => { setView(v); setSearch(''); }} aria-pressed={active}
                  className={`flex items-center gap-1.5 text-sm px-3 py-2.5 -mb-px border-b-2 ${active ? 'border-violet-600 text-gray-900 font-bold' : 'border-transparent text-gray-500 font-medium hover:text-gray-800'}`}>
                  {l}
                  {n !== null && <span className={`text-xs font-bold rounded-full px-1.5 py-0.5 ${n > 0 ? chip : 'bg-gray-100 text-gray-400'}`}>{n}</span>}
                </button>
              );
            })}
            <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search product or factory name"
              aria-label="Search product or factory name"
              className="ml-auto flex-1 min-w-[180px] max-w-sm text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 mb-1.5 focus:outline-none focus:border-gray-400 focus:bg-white" />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
            {categories.length > 1 && (
              <div className="flex gap-1 flex-wrap">
                {['all', ...categories].map(c => (
                  <button key={c} type="button" onClick={() => setCategory(c)} aria-pressed={category === c}
                    className={`text-xs px-2.5 py-1 rounded-md ${category === c ? 'bg-gray-800 text-white font-semibold' : 'text-gray-600 hover:bg-gray-100'}`}>
                    {c === 'all' ? 'All types' : c}
                  </button>
                ))}
              </div>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
              <Picker label="Pace" value={has30 ? paceMode : '90'} onChange={setPaceMode}
                options={has30 ? [{ v: '30', l: 'Last 30 days' }, { v: '90', l: 'Last 90 days' }] : [{ v: '90', l: 'Last 90 days' }]} />
              <Picker label="Make enough for" value={target} onChange={setTarget} options={[{ v: '60', l: '60 days' }, { v: '90', l: '90 days' }]} />
              <Picker label="Sort" value={sort} onChange={setSort} options={[{ v: 'most', l: 'Most critical' }, { v: 'least', l: 'Least critical' }, { v: 'name', l: 'A to Z' }]} />
            </div>
          </div>
        </div>

        {status === 'ok' && dueCount > 0 && view !== 'now' && !search && (
          <button type="button" onClick={() => setView('now')}
            className="w-full text-left mb-3 bg-violet-50 border border-violet-200 rounded-xl px-4 py-2.5 text-sm text-violet-900">
            <b>{dueCount} saved {dueCount === 1 ? 'product is' : 'products are'} back in season.</b> See {dueCount === 1 ? 'it' : 'them'} in Make now.
          </button>
        )}
        {status === 'loading' && <p className="text-sm text-gray-400 py-10 text-center">Loading stock from Shopify…</p>}
        {status === 'error' && (
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
            Stock levels could not be loaded from Shopify. Reload the page in a minute. Orders above are still up to date.
          </div>
        )}
        {status === 'ok' && shown.length === 0 && (
          <p className="text-sm text-gray-500 py-10 text-center bg-white border border-gray-100 rounded-2xl">
            {search ? 'No product matches that search.' : view === 'now' ? 'Nothing urgent. Everything selling is covered by stock, a request or an open order.' : view === 'later' ? 'Nothing saved for later. Use “Save for later” on any product card to park it until its season.' : 'Nothing in this list.'}
          </p>
        )}

        {sections.map(sec => (
        <div key={sec.title || 'one'} className="mb-6">
        {sec.title && (
          <h3 className="flex items-center gap-2 text-sm font-bold text-gray-900 uppercase tracking-wide mb-2.5 pb-1.5 border-b border-gray-200">
            {sec.title}
            <span className="text-xs font-semibold normal-case tracking-normal text-gray-500">{sec.list.length} {sec.list.length === 1 ? 'product' : 'products'}</span>
          </h3>
        )}
        <div className="flex gap-4 items-start">
          {splitColumns(sec.list).map((colList, ci) => (
          <div key={ci} className="flex-1 min-w-0 flex flex-col gap-4">
          {colList.map(g => {
            const fname = factoryNames[g.key];
            const selected = g.rows.filter(r => isOn(r) && qtyOf(r) > 0);
            const units = selected.reduce((s, r) => s + qtyOf(r), 0);
            const editing = editFactory === g.key;
            return (
              <article key={g.key} className={`bg-white rounded-2xl border shadow-sm p-4 ${g.hasPriority ? 'border-orange-200' : 'border-gray-100'}`}>
                <div className="flex gap-3.5">
                  <Photo url={g.imageUrl} name={g.product} size={88} onOpen={() => setZoom({ url: g.imageUrl, name: g.product })} />
                  <div className="min-w-0 flex-1">
                    <h4 className="text-base font-bold text-gray-900 leading-snug break-words">{g.product}</h4>
                    <p className="text-xs text-gray-400 mt-0.5">{g.category}</p>
                    {editing ? (
                      <form onSubmit={e => { e.preventDefault(); saveFactoryName(g.key); }} className="flex items-center gap-1.5 mt-1.5">
                        <input autoFocus value={factoryDraft} onChange={e => setFactoryDraft(e.target.value)} onBlur={() => saveFactoryName(g.key)}
                          placeholder="What the factory calls it" aria-label={`Factory name for ${g.product}`}
                          className="flex-1 min-w-0 text-sm border border-amber-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-amber-200" />
                        <button type="submit" className="text-xs font-bold px-2.5 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">Save</button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => { setEditFactory(g.key); setFactoryDraft(fname || ''); }}
                        className={`mt-1.5 text-xs rounded-lg px-2 py-1 text-left ${fname ? 'bg-amber-50 border border-amber-200 text-amber-900' : 'border border-dashed border-gray-300 text-gray-500 hover:border-gray-500'}`}>
                        {fname ? <>Factory name: <b>{fname}</b> <span className="text-amber-600">· edit</span></> : '+ Add the factory’s name for this'}
                      </button>
                    )}
                    {!seasonal[g.key] && seasonForm !== g.key && (
                      <button type="button" onClick={() => { setSeasonForm(g.key); setSeasonDate(plusDays(90)); setSeasonNote(''); }}
                        className="mt-1.5 ml-1.5 text-xs rounded-lg px-2 py-1 border border-dashed border-gray-300 text-gray-500 hover:border-gray-500">
                        Save for later
                      </button>
                    )}
                  </div>
                </div>

                {seasonal[g.key] && seasonForm !== g.key && (
                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-violet-50 border border-violet-200 px-3 py-2 text-sm text-violet-900">
                    <span className="flex-1 min-w-[160px]">
                      <b>{isDue(g) ? 'Back in season' : `Saved until ${shortDate(seasonal[g.key].until)}`}</b>
                      {isDue(g) && ` · reminder set for ${shortDate(seasonal[g.key].until)}`}
                      {seasonal[g.key].note && ` · ${seasonal[g.key].note}`}
                    </span>
                    <button type="button" onClick={() => { setSeasonForm(g.key); setSeasonDate(isDue(g) ? plusDays(90) : seasonal[g.key].until); setSeasonNote(seasonal[g.key].note); }}
                      className="text-xs font-semibold text-violet-700 hover:text-violet-900">{isDue(g) ? 'Save for later again' : 'Change'}</button>
                    <button type="button" onClick={() => saveSeason(g.key, '', '')}
                      className="text-xs font-semibold text-violet-700 hover:text-violet-900">{isDue(g) ? 'Clear reminder' : 'Bring back now'}</button>
                  </div>
                )}
                {seasonForm === g.key && (
                  <form onSubmit={e => { e.preventDefault(); if (seasonDate) saveSeason(g.key, seasonDate, seasonNote); }}
                    className="mt-3 flex flex-wrap items-end gap-2 rounded-lg bg-violet-50 border border-violet-200 px-3 py-2.5">
                    <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                      Remind us to reorder on
                      <input type="date" required min={plusDays(1)} value={seasonDate} onChange={e => setSeasonDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                    </label>
                    <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1 flex-1 min-w-[140px]">
                      Note (optional)
                      <input type="text" value={seasonNote} onChange={e => setSeasonNote(e.target.value)} placeholder="Summer 2027" maxLength={120} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                    </label>
                    <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">Save</button>
                    <button type="button" onClick={() => setSeasonForm(null)} className="text-sm px-2 py-2 text-gray-500">Cancel</button>
                  </form>
                )}

                <div className="mt-3 flex flex-col divide-y divide-gray-100 border-t border-gray-100">
                  {visibleRows(g).map(r => {
                    const lv = LEVEL[r.level];
                    const on = isOn(r);
                    const qty = qtyOf(r);
                    return (
                      <div key={r.key} className={`py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 ${r.priority ? 'bg-orange-50/60 -mx-4 px-4' : ''}`}>
                        <label className="flex items-start gap-2.5 min-w-0 flex-1 basis-[190px] cursor-pointer">
                          <input type="checkbox" checked={on} onChange={e => setPick(r.key, { on: e.target.checked, qty: e.target.checked && qty === 0 ? 10 : qty })}
                            className="w-5 h-5 mt-0.5 shrink-0 accent-violet-600" aria-label={`Include ${r.variant || r.product} in this order`} />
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
                              {r.incoming > 0 && <span className="text-xs font-semibold rounded-full px-2 py-0.5 bg-violet-100 text-violet-700">{r.incoming.toLocaleString()} requested or on order</span>}
                              {r.incoming > 0 && r.suggested > 0 && <span className="text-xs font-semibold rounded-full px-2 py-0.5 border border-orange-300 text-orange-700">Selling faster: {r.suggested.toLocaleString()} more needed</span>}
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

                {visibleRows(g).length < g.rows.length && (
                  <button type="button" onClick={() => setExpanded(prev => new Set(prev).add(g.key))}
                    className="mt-2 text-xs font-semibold text-violet-700 hover:text-violet-900">
                    + Show {g.rows.length - visibleRows(g).length} healthy {g.rows.length - visibleRows(g).length === 1 ? 'option' : 'options'}
                  </button>
                )}
                {expanded.has(g.key) && g.rows.some(needsLook) && g.rows.some(r => !needsLook(r)) && (
                  <button type="button" onClick={() => setExpanded(prev => { const n = new Set(prev); n.delete(g.key); return n; })}
                    className="mt-2 text-xs font-semibold text-violet-700 hover:text-violet-900">
                    Hide healthy options
                  </button>
                )}

                <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="text-sm text-gray-700 flex-1 min-w-[150px]">
                    {selected.length > 0
                      ? <><b>{units.toLocaleString()} units</b> across {selected.length} {selected.length === 1 ? 'line' : 'lines'}</>
                      : <span className="text-gray-400">Tick what to make</span>}
                  </p>
                  <label className="text-xs text-gray-500 flex items-center gap-1.5">
                    Need by
                    <input type="date" value={etaByGroup[g.key] ?? plusDays(30)} onChange={e => setEtaByGroup(prev => ({ ...prev, [g.key]: e.target.value }))}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 text-gray-800" />
                  </label>
                  <button type="button" disabled={selected.length === 0 || savingGroup === g.key || !storeReady} onClick={() => createRun(g)}
                    className="text-sm font-bold px-4 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:bg-gray-200 disabled:text-gray-400">
                    {savingGroup === g.key ? 'Sending…' : 'Send for approval'}
                  </button>
                </div>
              </article>
            );
          })}
          </div>
          ))}
        </div>
        </div>
        ))}
        {status === 'ok' && (
          <p className="text-xs text-gray-400 mt-4">
            Priority = sold out or under 15 days of stock on a length that sells at least 5 a month, or anything starred. Same run = another length of the same product with 45 days or less.
            When a length is already requested or on order, the quantity shown is only the extra needed at today&apos;s pace. Quantities cover the chosen number of days at the chosen pace, less stock on hand and units already requested or on order, rounded up to the next 10.
          </p>
        )}
      </section>
      )}

      <Lightbox zoom={zoom} caption={zoom && factoryNames[clean(zoom.name)] ? `Factory name: ${factoryNames[clean(zoom.name)]}` : undefined} onClose={() => setZoom(null)} />
    </div>
  );
}
