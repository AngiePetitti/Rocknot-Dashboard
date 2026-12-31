'use client';

import { cachedJson } from '@/src/lib/clientCache';
import { useEffect, useMemo, useRef, useState } from 'react';
import Header from '@/src/components/Header';
import { useClient } from '@/src/components/ClientProvider';
import LegacyImport from './LegacyImport';
import PackingImport from './PackingImport';
import ArrivalCheck from './ArrivalCheck';
import ListCheck from './ListCheck';
import { LEGACY_ORDERS, matchLegacy } from '@/src/lib/legacyOrders';
import { RunStages, Photo, Lightbox, toRuns, clean, splitNote, wordMatch, todayPst, plusDays, shortDate, zhDate, Line, RunPatch, RefFile, RefFiles, SHIP_METHODS } from '@/src/components/production/RunCards';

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
  /** Of those, units sold inside Strings Hoodies and bundles (added by the board). */
  bundle90?: number;
  bundle30?: number;
  imageUrl?: string;
  /** Days since the product went on sale; missing = unknown. */
  daysLive?: number;
  /** A listing the regular lists leave out; found by search only. */
  extra?: boolean;
}
// A product on sale for less than the window has all its sales packed into
// fewer days, so the pace divides by the days it has really been selling
// (never fewer than 14, so a launch week does not set the pace on its own).
const ENOUGH = 'Ordered enough for now';
const paceDays = (i: { daysLive?: number }, window: number) =>
  typeof i.daysLive === 'number' && i.daysLive < window ? Math.max(14, i.daysLive) : window;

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
const LEVEL_ZH: Record<Level, string> = { soldout: '售罄', critical: '紧急', low: '库存低', watch: '需关注', ok: '充足', idle: '无销量' };
const TYPE_ZH: Record<string, string> = { accessories: '配饰', apparel: '服装', handbags: '手袋', bags: '包', jewelry: '首饰', other: '其他', straps: '肩带', hats: '帽子', shoes: '鞋', belts: '腰带' };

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
  rows: VariantRow[]; extraOnly?: boolean; hasPriority: boolean; hasAddOn: boolean; urgency: number;
  daysLeft: number; // days of stock on the length closest to running out (0 = sold out; Infinity = nothing selling)
}

interface CustomItem { id: string; kind: 'new' | 'sample'; name: string; note: string; lines: { option: string; qty: number }[]; files?: RefFile[]; addedBy: string; addedAt: string; group?: string; summer?: string }
interface CustomDraft { files: RefFile[]; id?: string; kind: 'new' | 'sample'; name: string; note: string; lines: { option: string; qty: string }[]; group?: string }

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

export default function ProductionContent({ factory = false }: { factory?: boolean }) {
  const client = useClient();
  const [rawInv, setInv] = useState<InvItem[]>([]);
  // Strings sets and blank hoodies also sell inside Strings Hoodies and bundles;
  // those units are added to the set / hoodie so the pace is the real one.
  const [bundleAdds, setBundleAdds] = useState<Record<string, { add90: number; add30: number }>>({});
  useEffect(() => { fetch('/api/production/bundles').then(r => r.json()).then(d => { if (d?.adds && typeof d.adds === 'object') setBundleAdds(d.adds); }).catch(() => {}); }, []);
  const inv = useMemo<InvItem[]>(() => {
    const low = (x: string) => x.toLowerCase().replace(/\s+/g, ' ').trim();
    return rawInv
      // The listings that only repackage a set or a hoodie are not things to order.
      .filter(i => !/Strings Hoodie -|^Bundle Hoodie$|^Bundle String (Left|Right)$/i.test(i.product.trim()))
      // Shopify files hoodies and tops under Accessories; the board gives clothing its own type.
      .map(i => /\bhoodie\b|\bchain top\b|\bt-?shirt\b|\bsweatshirt\b/i.test(i.product) ? { ...i, category: 'Apparel' } : i)
      .map(i => {
        const set = i.product.match(/^(\w+) Statement Strings/i);
        const hood = i.product.match(/Ready Hoodie - (.+)$/i);
        const key = set && !/hoodie/i.test(i.product) ? `set|${low(set[1])}|${low(i.variant)}` : hood ? `hoodie|${low(hood[1])}|${low(i.variant)}` : '';
        const a = key ? bundleAdds[key] : undefined;
        if (!a || (!a.add90 && !a.add30)) return i;
        return { ...i, unitsSold90d: i.unitsSold90d + a.add90, unitsSold30d: typeof i.unitsSold30d === 'number' ? i.unitsSold30d + a.add30 : i.unitsSold30d, bundle90: a.add90, bundle30: a.add30 };
      });
  }, [rawInv, bundleAdds]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reorders, setReorders] = useState<Reorder[]>([]);
  const [storeReady, setStoreReady] = useState(true);
  const [factoryNames, setFactoryNames] = useState<Record<string, string>>({});
  const [pinned, setPinned] = useState<Set<string>>(new Set());
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  // Products saved for a later season, by product key: hidden from the reorder
  // lists until the date, then brought back with a reminder.
  const [seasonalRaw, setSeasonal] = useState<Record<string, { until: string; note: string }>>({});
  const [seasonForm, setSeasonForm] = useState<string | null>(null);
  const [seasonDate, setSeasonDate] = useState('');
  const [seasonNote, setSeasonNote] = useState('');
  const [error, setError] = useState('');
  // New arrivals and samples: not in Shopify yet, so they are added by hand.
  const [custom, setCustom] = useState<CustomItem[]>([]);
  const [customForm, setCustomForm] = useState<CustomDraft | null>(null);
  // The form lives at the top of the section; opening it from a card far
  // down the page must bring it on screen or Edit looks like it does nothing.
  const customFormOpen = !!customForm;
  useEffect(() => {
    if (customFormOpen) setTimeout(() => document.querySelector('[data-custom-form]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  }, [customFormOpen]);
  const [customBusy, setCustomBusy] = useState('');
  const [showNew, setShowNew] = useState(false);
  // Says where an order went after it is placed, with a button to go there.
  const [placed, setPlaced] = useState<{ name: string; tab: 'factory' | 'making' } | null>(null);
  // '' = the old sheets' orders have not been brought in yet (owner-only banner).
  const [legacyImported, setLegacyImported] = useState<string | null>(null);
  const [legacyHidden, setLegacyHidden] = useState<string | null>(null);
  const [legacyDone, setLegacyDone] = useState<number[]>([]);
  // The old sheets' in-production orders are moved into In production on their
  // own, once, the first time the owner opens the board (no review needed).
  const [legacyParts, setLegacyParts] = useState<{ production: boolean; prepared: boolean } | null>(null);
  const [legacyProdNote, setLegacyProdNote] = useState('');
  const legacyProdSent = useRef(false);
  // Reference photos / videos: per placed order (by product key), and whether file storage is switched on.
  const [attachments, setAttachments] = useState<Record<string, RefFile[]>>({});
  const [uploadsOn, setUploadsOn] = useState(false);
  const [queueOrder, setQueueOrder] = useState<string[]>([]);
  const [uploading, setUploading] = useState('');
  const [linkDraft, setLinkDraft] = useState('');
  useEffect(() => { fetch('/api/production/upload').then(r => r.json()).then(d => setUploadsOn(Boolean(d?.enabled))).catch(() => {}); }, []);
  // Takes a plain array: the picker's own list is emptied as soon as the input is reset.
  async function addFiles(list: File[]) {
    if (!list.length || !customForm) return;
    setError('');
    const { upload } = await import('@vercel/blob/client');
    for (const file of list) {
      const type = file.type.startsWith('video/') ? 'video' as const : file.type.startsWith('image/') ? 'image' as const : null;
      if (!type) { setError(`${file.name} is not a photo or video.`); continue; }
      if (file.size > 300 * 1024 * 1024) { setError(`${file.name} is larger than 300 MB.`); continue; }
      setUploading(file.name);
      try {
        const blob = await upload(`production/${file.name}`, file, { access: 'public', handleUploadUrl: '/api/production/upload', onUploadProgress: e => setUploading(`${file.name} ${Math.round(e.percentage)}%`) });
        setCustomForm(prev => prev ? { ...prev, files: [...prev.files, { url: blob.url, name: file.name, type }].slice(0, 12) } : prev);
      } catch (err) { setError(`${file.name} did not upload${err instanceof Error && err.message ? `: ${err.message}` : ''}. Try again.`); }
    }
    setUploading('');
  }
  // Photos and videos added straight onto an order card (e.g. a new arrival that has no Shopify photo yet).
  async function addRunFiles(product: string, list: File[], progress: (note: string) => void): Promise<string> {
    if (!uploadsOn) return 'File upload is not switched on yet.';
    const key = clean(product);
    const added: RefFile[] = [];
    let problem = '';
    const { upload } = await import('@vercel/blob/client');
    for (const file of list) {
      const type = file.type.startsWith('video/') ? 'video' as const : file.type.startsWith('image/') ? 'image' as const : null;
      if (!type) { problem = `${file.name} is not a photo or video.`; continue; }
      if (file.size > 300 * 1024 * 1024) { problem = `${file.name} is larger than 300 MB.`; continue; }
      try {
        const blob = await upload(`production/${file.name}`, file, { access: 'public', handleUploadUrl: '/api/production/upload', onUploadProgress: e => progress(`Uploading ${file.name} ${Math.round(e.percentage)}%`) });
        added.push({ url: blob.url, name: file.name, type });
      } catch (err) { problem = `${file.name} did not upload${err instanceof Error && err.message ? `: ${err.message}` : ''}. Try again.`; }
    }
    if (added.length && !(await postCustom({ attachKey: key, files: [...(attachments[key] || []), ...added].slice(0, 12) }))) return 'The upload did not save. Try again.';
    return problem;
  }
  // Factory queue priority: shown at once, then saved; put back if the save fails.
  async function reorderQueue(ids: string[]) {
    const before = queueOrder;
    setQueueOrder(ids);
    if (!(await postCustom({ queueOrder: ids }))) setQueueOrder(before);
  }
  function removeRunFile(product: string, index: number) {
    const key = clean(product);
    postCustom({ attachKey: key, files: (attachments[key] || []).filter((_, i) => i !== index) });
  }
  function addLink() {
    const url = linkDraft.trim();
    if (!customForm || !url) return;
    if (!/^https:\/\/\S+$/.test(url)) { setError('Paste a full link that starts with https://'); return; }
    setCustomForm({ ...customForm, files: [...customForm.files, { url, name: url.replace(/^https:\/\//, '').slice(0, 60), type: 'link' as const }].slice(0, 12) });
    setLinkDraft('');
  }
  // Show Chinese beside the English across the whole board (remembered per browser).
  const [zh, setZh] = useState(false);
  useEffect(() => { try { const v = window.localStorage.getItem('pb_zh'); setZh(v === '1' || (v === null && factory)); } catch { setZh(factory); } }, [factory]);
  const toggleZh = () => setZh(v => { try { window.localStorage.setItem('pb_zh', v ? '0' : '1'); } catch { /* private mode */ } return !v; });
  const t = (en: string, cn: string) => zh ? `${en} ${cn}` : en;
  const dt = (iso?: string) => zh && iso ? `${shortDate(iso)} (${zhDate(iso)})` : shortDate(iso);

  const [paceMode, setPaceMode] = useState<'30' | '90'>('90');
  const [target, setTarget] = useState<'60' | '90' | '120'>('120');
  const [view, setView] = useState<'now' | 'next' | 'all' | 'later'>('now');
  const [sort, setSort] = useState<'most' | 'least' | 'name'>('most');
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [boardSearch, setBoardSearch] = useState('');
  // Per-line tick + quantity tweaks on the new-arrival/sample cards (local
  // until the order is placed, same feel as the product cards above).
  const [customPicks, setCustomPicks] = useState<Record<string, Record<number, { on?: boolean; qty?: number }>>>({});
  const [zoom, setZoom] = useState<{ url: string; name: string } | null>(null);

  // Per-variant overrides of the suggested selection (tick + quantity).
  const [picks, setPicks] = useState<Record<string, { on?: boolean; qty?: number }>>({});
  const [etaByGroup, setEtaByGroup] = useState<Record<string, string>>({});
  // Orders placed before the board existed are logged at the stage they are already at.
  const [stageByGroup, setStageByGroup] = useState<Record<string, 'ordered' | 'production' | 'shipped'>>({});
  const [savingGroup, setSavingGroup] = useState<string | null>(null);
  const [editFactory, setEditFactory] = useState<string | null>(null);
  const [factoryDraft, setFactoryDraft] = useState('');
  const [showReceived, setShowReceived] = useState(false);
  const [tab, setTab] = useState<'need' | 'approve' | 'factory' | 'making' | 'history'>('need');
  const [historyDays, setHistoryDays] = useState<'30' | '60' | '90' | '120'>('30');
  const [factoryPath, setFactoryPath] = useState<string | null>(null);
  // Only the people who plan production may change steps 1 and 2; everyone
  // else sees them read-only (null = not known yet).
  const [canPlan, setCanPlan] = useState<boolean | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [planners, setPlanners] = useState<string[]>([]);
  const [plannerDraft, setPlannerDraft] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  // Quantities the approver changed on a request, by line id.
  const [approveQty, setApproveQty] = useState<Record<string, number>>({});

  // ── Loading ──
  useEffect(() => {
    cachedJson<{ source?: string; items?: InvItem[]; bags?: InvItem[]; extra?: InvItem[] }>(
      '/api/windsor/inventory',
      data => {
        if (data.source === 'shopify_live') { const main = [...(data.bags || []), ...(data.items || [])];
          // Search-only listings never double up a line that is already listed.
          const have = new Set(main.map(i => normKey(i.product, i.variant)));
          const more = (data.extra || []).filter(i => { const k = normKey(i.product, i.variant); if (have.has(k)) return false; have.add(k); return true; });
          setInv([...main, ...more]); setStatus('ok'); }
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
      .then(d => { if (d?.factoryNames) setFactoryNames(d.factoryNames); if (Array.isArray(d?.queueOrder)) setQueueOrder(d.queueOrder); if (Array.isArray(d?.pinned)) setPinned(new Set(d.pinned)); if (d?.seasonal && typeof d.seasonal === 'object') setSeasonal(d.seasonal); if (d?.factoryPath) setFactoryPath(d.factoryPath); if (Array.isArray(d?.custom)) setCustom(d.custom); if (d?.configured) { setLegacyImported(typeof d.legacyImported === 'string' ? d.legacyImported : ''); setLegacyHidden(typeof d.legacyHidden === 'string' ? d.legacyHidden : ''); setLegacyDone(Array.isArray(d.legacyDone) ? d.legacyDone : []); setLegacyParts({ production: !!d.legacyProdImported, prepared: !!d.legacyPreparedImported }); } if (d?.attachments && typeof d.attachments === 'object') setAttachments(d.attachments);
        const plan = d?.canPlan !== false; setCanPlan(plan); setCanManage(Boolean(d?.canManage)); setPlanners(Array.isArray(d?.planners) ? d.planners : []); })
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
      const pace = use30 ? (i.unitsSold30d as number) / paceDays(i, 30) : i.unitsSold90d / paceDays(i, 90);
      const stock = Math.max(0, i.currentStock);
      const cover = pace > 0 ? stock / pace : null;
      const level: Level = pace <= 0 ? (stock > 0 ? 'idle' : 'idle')
        : stock <= 0 ? 'soldout' : cover! < 15 ? 'critical' : cover! <= 30 ? 'low' : cover! <= 45 ? 'watch' : 'ok';
      const incoming = incomingByKey.get(key) || 0;
      const suggested = pace > 0 ? Math.max(0, ceil10(pace * days - stock - incoming)) : 0;
      const isPinned = pinned.has(key);
      const mover = pace >= 0.15; // about 5 a month — below that, a sold-out length is not urgent on its own
      const priority = isPinned || (!i.extra && mover && (level === 'soldout' || level === 'critical') && suggested > 0);
      const addOn = !i.extra && !priority && suggested > 0 && level !== 'ok' && level !== 'idle';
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
      g.extraOnly = g.rows.every(r => r.extra && !r.pinned);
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

  // "Ordered enough for now" hides a product only while its order is still
  // open: once that order is received (or removed) the product comes back by itself.
  const seasonal = useMemo(() => {
    const open = new Set(openReorders.map(r => clean(r.product)));
    return Object.fromEntries(Object.entries(seasonalRaw).filter(([k, v]) => v.note !== ENOUGH || open.has(k)));
  }, [seasonalRaw, openReorders]);
  const categories = useMemo(() => Array.from(new Set(groups.filter(g => !g.extraOnly).map(g => g.category))).sort((a, b) => Number(a === 'Other') - Number(b === 'Other') || a.localeCompare(b)), [groups]);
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
      if (q) return wordMatch(search, g.product, factoryNames[g.key] || '');
      if (g.extraOnly) return false;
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
    const pace = paceMode === '30' && typeof item.unitsSold30d === 'number' ? item.unitsSold30d / paceDays(item, 30) : item.unitsSold90d / paceDays(item, 90);
    if (pace <= 0) return '';
    // Shipped: the arrival date. In production: a week after it is finished.
    // Not started: the date it was asked for.
    const arrival = l.stage === 'shipped' ? l.eta : l.stage === 'production' && l.estCompletion
      ? new Date(Date.parse(l.estCompletion + 'T12:00:00') + 7 * 86400000).toLocaleDateString('en-CA') : l.eta;
    if (!arrival) return '';
    const daysToArrival = Math.round((Date.parse(arrival) - Date.parse(todayPst())) / 86400000);
    const daysOfStock = Math.max(0, item.currentStock) / pace;
    if (daysOfStock >= daysToArrival) return '';
    const name = l.variant || t('This', '此款');
    return item.currentStock <= 0
      ? t(`${name}: sold out now, about ${Math.max(0, daysToArrival)} days until this arrives`, `已售罄，约${Math.max(0, daysToArrival)}天后到货`)
      : t(`${name}: ${item.currentStock} left, sells out in about ${Math.round(daysOfStock)} days, ${Math.round(daysToArrival - daysOfStock)} days before this arrives`,
        `剩${item.currentStock}件，约${Math.round(daysOfStock)}天售完，比到货早${Math.round(daysToArrival - daysOfStock)}天`);
  };

  const isOn = (r: VariantRow) => picks[r.key]?.on ?? ((r.priority || r.addOn) && r.suggested > 0);
  const qtyOf = (r: VariantRow) => picks[r.key]?.qty ?? r.suggested;
  const setPick = (key: string, p: { on?: boolean; qty?: number }) => setPicks(prev => ({ ...prev, [key]: { ...prev[key], ...p } }));

  // ── Actions ──
  const savingRef = useRef(false);
  async function createRun(g: Group) {
    const lines = g.rows.filter(r => isOn(r) && qtyOf(r) > 0).map(r => ({ product: r.product, variant: r.variant, qty: qtyOf(r) }));
    if (lines.length === 0) return;
    // A fast double tap can fire twice before the button greys out, which
    // logged the same order twice; the ref blocks the second one at once.
    if (savingRef.current) return;
    savingRef.current = true;
    setSavingGroup(g.key); setError('');
    try {
      const res = await fetch('/api/reorders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines, orderedDate: todayPst(), eta: etaByGroup[g.key] || '', stage: stageByGroup[g.key] || 'ordered' }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d?.error || 'Could not save the order. Try again.'); return; }
      if (Array.isArray(d?.reorders)) setReorders(prev => [...prev, ...d.reorders]);
      setPicks(prev => { const next = { ...prev }; for (const r of g.rows) delete next[r.key]; return next; });
      setPlaced({ name: g.product, tab: (stageByGroup[g.key] || 'ordered') === 'ordered' ? 'factory' : 'making' });
      loadReorders();
    } catch { setError('Could not save the order. Check your connection and try again.'); }
    finally { setSavingGroup(null); savingRef.current = false; }
  }

  async function updateRun(ids: string[], patch: RunPatch & { qtys?: Record<string, number> }) {
    const today = todayPst();
    const before = reorders;
    const { stage, qtys, shipQtys, doneIds, ...fields } = patch;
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
      if (shipQtys || qtys || doneIds) loadReorders();
      if (patch.product) {
        // Photos, the factory's name and the queue position follow the new title.
        const from = clean(before.find(r => ids.includes(r.id))?.product || ''); const to = clean(patch.product);
        if (from && to && from !== to) {
          setFactoryNames(prev => prev[from] && !prev[to] ? { ...prev, [to]: prev[from] } : prev);
          await postCustom({ renameKey: { from, to } });
        }
      }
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

  useEffect(() => {
    if (!canManage || legacyParts === null || legacyImported !== '' || status !== 'ok' || inv.length === 0 || legacyProdSent.current) return;
    const todo = (['production', 'prepared'] as const).filter(part => !legacyParts[part]);
    if (todo.length === 0) return;
    legacyProdSent.current = true;
    (async () => {
      let count = 0; let units = 0;
      for (const part of todo) {
        const lines = LEGACY_ORDERS.filter(l => l.stage !== 'ordered' && l.qty > 0 && (part === 'prepared') === !!l.prepared).map(l => {
          const m = l.isNew ? null : matchLegacy(l, inv);
          return { product: m ? m.product : l.isNew ? `[New] ${l.family}` : l.family, variant: m ? m.variant : l.option, qty: l.qty, stage: l.stage };
        });
        try {
          const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ importLegacy: lines, legacyPart: part }) });
          if (res.ok) { count += lines.length; units += lines.reduce((s, l) => s + l.qty, 0); }
          else if (res.status !== 409) { legacyProdSent.current = false; break; }
        } catch { legacyProdSent.current = false; break; }
      }
      if (legacyProdSent.current) setLegacyParts({ production: true, prepared: true });
      if (count > 0) { setLegacyProdNote(`${count} orders that were already in production, prepared or shipped on the old sheets (${units.toLocaleString()} units) were moved into In production & shipping. Mark any that already arrived as received.`); loadReorders(); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canManage, legacyParts, legacyImported, status, inv]);

  async function postCustom(body: object): Promise<boolean> {
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d?.error || 'That did not save. Try again.'); return false; }
      if (Array.isArray(d?.custom)) setCustom(d.custom);
      if (d?.attachments && typeof d.attachments === 'object') setAttachments(d.attachments);
      if (Array.isArray(d?.queueOrder)) setQueueOrder(d.queueOrder);
      return true;
    } catch { setError('That did not save. Check your connection and try again.'); return false; }
  }
  async function saveCustom() {
    if (!customForm) return;
    const lines = customForm.lines.map(l => ({ option: l.option.trim(), qty: Math.max(0, Math.round(Number(l.qty) || 0)) })).filter(l => l.qty > 0);
    if (!customForm.name.trim() || lines.length === 0) { setError('Add a name and at least one quantity.'); return; }
    setCustomBusy('form'); setError('');
    if (await postCustom({ custom: { id: customForm.id, kind: customForm.kind, name: customForm.name, note: customForm.note, group: customForm.group || '', lines, files: customForm.files } })) setCustomForm(null);
    setCustomBusy('');
  }
  async function clearAllCustom(kind: 'new' | 'sample') {
    const count = custom.filter(c => c.kind === kind).length;
    if (!count) return;
    const what = kind === 'new' ? t('new arrivals', '新品') : t('samples', '样品');
    if (!window.confirm(t(`Remove all ${count} ${what} from this list? This cannot be undone.`, `确定要删除全部 ${count} 个${what}吗？此操作无法撤销。`))) return;
    setCustomBusy('clear'); setError('');
    await postCustom({ clearCustomKind: kind });
    setCustomBusy('');
  }
  async function removeCustom(c: CustomItem) {
    if (!window.confirm(`Remove "${c.name}" from the list?`)) return;
    setCustomBusy(c.id); setError('');
    await postCustom({ removeCustom: c.id });
    setCustomBusy('');
  }
  // The line as shown: stored values plus any local tick/quantity tweak.
  function customLine(c: CustomItem, i: number): { on: boolean; qty: number } {
    const p = customPicks[c.id]?.[i];
    return { on: p?.on ?? true, qty: p?.qty ?? c.lines[i].qty };
  }
  function setCustomPick(id: string, i: number, patch: { on?: boolean; qty?: number }) {
    setCustomPicks(prev => ({ ...prev, [id]: { ...prev[id], [i]: { ...prev[id]?.[i], ...patch } } }));
  }
  // Sends the TICKED lines (at their adjusted quantities) into the same
  // approval → factory flow as a normal reorder. Unticked lines stay on the
  // card so they can be ordered later.
  async function sendCustom(c: CustomItem) {
    const picked = c.lines.map((l, i) => ({ l, i, p: customLine(c, i) })).filter(x => x.p.on && x.p.qty > 0);
    if (!picked.length) { setError(t('Tick at least one option to order.', '请至少勾选一个款式。')); return; }
    setCustomBusy(c.id); setError('');
    try {
      // The collection name rides on the PO, so everything from one launch
      // (Sandstone, Rose, Aqua, ...) stays together in the factory queue and
      // is findable with the board search.
      const coll = (c.group || '').split(' — ')[0].trim();
      const product = `[${c.kind === 'sample' ? 'Sample' : 'New'}]${coll ? ` [${coll}]` : ''} ${c.name}${c.note ? ` · ${c.note}` : ''}`;
      const res = await fetch('/api/reorders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lines: picked.map(x => ({ product, variant: x.l.option, qty: x.p.qty })), orderedDate: todayPst() }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(d?.error || 'Could not place the order. Try again.'); return; }
      if (Array.isArray(d?.reorders)) setReorders(prev => [...prev, ...d.reorders]);
      if (c.files?.length) await postCustom({ attachKey: clean(product), files: c.files });
      const leftover = c.lines.filter((_, i) => !picked.some(x => x.i === i));
      if (leftover.length) await postCustom({ custom: { ...c, lines: leftover } });
      else await postCustom({ removeCustom: c.id });
      setCustomPicks(prev => { const next = { ...prev }; delete next[c.id]; return next; });
      setPlaced({ name: c.name, tab: 'factory' });
      loadReorders();
    } catch { setError('Could not place the order. Check your connection and try again.'); }
    finally { setCustomBusy(''); }
  }

  // Place every card of a launch collection, one PO per product.
  async function orderCollection(g: string, cards: CustomItem[]) {
    const name = g.split(' — ')[0];
    if (!window.confirm(t(`Place ${cards.length} orders — everything in ${name}? Each product becomes its own PO in the factory queue.`, `确定要为 ${name} 下 ${cards.length} 个订单吗？每个产品会生成一张独立的工厂订单。`))) return;
    for (const c of cards) await sendCustom(c);
  }

  // until = a date saves the product for that season; '' brings it back.
  async function saveSeason(productKey: string, until: string, note: string) {
    setSeasonForm(null);
    const before = seasonalRaw;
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
    const exact = imageByProduct.get(k) || attachments[k]?.find(f => f.type === 'image')?.url;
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

  // Board-wide search: every order line whose product, variant, PO or factory
  // name matches, whatever stage it is at, newest first.
  const boardMatches = useMemo(() => {
    const q = clean(boardSearch);
    if (q.length < 2) return [];
    return reorders
      .filter(r => wordMatch(boardSearch, r.product, r.variant, r.po || '', factoryNames[clean(r.product)] || ''))
      .sort((a, b) => (b.receivedDate || b.stageDate || b.orderedDate || '').localeCompare(a.receivedDate || a.stageDate || a.orderedDate || ''))
      .slice(0, 50);
  }, [reorders, boardSearch, factoryNames]);

  // History: what was received, and what shipped and is still on its way, in the chosen window.
  const history = useMemo(() => {
    const d = new Date(); d.setDate(d.getDate() - Number(historyDays));
    const cutoff = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const dupe = (r: Reorder) => r.shipping === 'Already made on another order';
    const received = toRuns(reorders.filter(r => r.status === 'received' && !dupe(r) && (r.receivedDate || '') >= cutoff))
      .sort((a, b) => (b.lines[0].receivedDate || '').localeCompare(a.lines[0].receivedDate || ''));
    const shipped = toRuns(reorders.filter(r => r.status === 'open' && r.stage === 'shipped' && (r.stageDate || r.orderedDate || '') >= cutoff))
      .sort((a, b) => (b.stageDate || '').localeCompare(a.stageDate || ''));
    // Sizes taken off an order because another order already covered them. Listed, never totalled.
    const takenOff = toRuns(reorders.filter(r => r.status === 'received' && dupe(r) && (r.receivedDate || '') >= cutoff))
      .sort((a, b) => (b.lines[0].receivedDate || '').localeCompare(a.lines[0].receivedDate || ''));
    const units = (list: typeof received) => list.reduce((n, r) => n + r.units, 0);
    const cost = (list: typeof received) => list.reduce((n, r) => n + (Number(r.shipCost) || 0), 0);
    return { received, shipped, takenOff, receivedUnits: units(received), shippedUnits: units(shipped), cost: cost(received) + cost(shipped) };
  }, [reorders, historyDays]);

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

  async function savePlanners() {
    const list = (plannerDraft || '').split(/[\s,;]+/).map(e => e.toLowerCase().trim()).filter(Boolean);
    setPlannerDraft(null);
    try {
      const res = await fetch('/api/production', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planners: list }) });
      const d = await res.json();
      if (!res.ok) throw new Error();
      setPlanners(Array.isArray(d?.planners) ? d.planners : list);
    } catch { setError('That did not save. Try again.'); }
  }

  const ALL_TABS = [
    { key: 'need' as const,    step: 1, label: t('Needs ordering', '需要下单'),         count: nowCount + custom.length },
    { key: 'approve' as const, step: 2, label: t('To approve', '待批准'),             count: pendingRuns.length },
    { key: 'factory' as const, step: 3, label: t('Factory queue', '工厂待开工'),            count: queueCount },
    { key: 'making' as const,  step: 4, label: t('In production & shipping', '生产与发货'), count: makingCount },
    { key: 'history' as const, step: 5, label: t('Shipped & received', '已发货与已收货'), count: history.received.length + history.shipped.length },
  ];
  // Orders now go straight to the factory queue. The approval step only shows
  // while requests made before that change are still waiting in it.
  const TABS = ALL_TABS.filter(tb => tb.key !== 'approve' || pendingRuns.length > 0).map((tb, i) => ({ ...tb, step: i + 1 }));
  const viewOnly = canPlan === false;
  const viewOnlyNote = viewOnly && (
    <p className="mb-3 bg-gray-100 border border-gray-200 rounded-xl px-4 py-2.5 text-sm text-gray-700">
      🔒 <b>{t('View only.', '仅供查看。')}</b> {t('Only Angie and Orly can place orders here. You can look, search and filter, but not change anything.', '只有 Angie 和 Orly 可以在这里下单。你可以查看、搜索和筛选，但不能修改。')}
    </p>
  );

  return (
    <div>
      <Header
        title={t('Production Board', '生产看板')}
        subtitle={t('What needs ordering from selling pace, and where each order is at the factory.', '根据销售速度显示需要下单的产品，以及每个订单在工厂的进度。')}
      />
      <div className="flex justify-end -mt-2 mb-3">
        <button type="button" onClick={toggleZh} aria-pressed={zh}
          className={`text-xs font-semibold px-3 py-1.5 rounded-lg border ${zh ? 'bg-gray-800 text-white border-gray-800' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`}>
          {zh ? '中文 Chinese: on' : '中文 Show Chinese'}
        </button>
      </div>

      {placed && (
        <div role="status" className="sticky top-2 z-20 flex flex-wrap items-center gap-2 bg-emerald-50 border border-emerald-300 rounded-xl px-4 py-2.5 mb-4 text-sm text-emerald-900 shadow-sm">
          <span className="flex-1 min-w-[12rem]">✓ <b>{placed.name}</b> {placed.tab === 'factory' ? t('was sent to the Factory queue.', '已发送到工厂待开工。') : t('was logged under In production & shipping.', '已记录在生产与发货中。')}</span>
          <button type="button" onClick={() => { setTab(placed.tab); setPlaced(null); window.scrollTo({ top: 0 }); }} className="font-semibold px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white">{t('See it', '查看')}</button>
          <button type="button" onClick={() => setPlaced(null)} className="font-bold px-1" aria-label="Dismiss">✕</button>
        </div>
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 mb-4 text-sm text-red-700">
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError('')} className="font-bold px-1" aria-label="Dismiss">✕</button>
        </div>
      )}
      {!storeReady && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-2.5 mb-4 text-sm text-amber-800">
          {t('Order storage is not connected on this deployment, so orders cannot be saved yet.', '订单存储尚未连接，暂时无法保存订单。')}
        </div>
      )}

      {canManage && legacyHidden === '' && legacyImported !== null && status === 'ok' && (
        <LegacyImport inv={inv} skipProduction={!!legacyParts?.production && !!legacyParts?.prepared}
          again={legacyImported !== ''} doneIdx={legacyDone}
          onBoard={[...reorders.filter(r => (r.po || '').startsWith('oldsheet_')).map(r => ({ product: r.product, variant: r.variant })), ...custom.filter(c => c.addedBy === 'old sheet').flatMap(c => c.lines.map(l => ({ product: c.name, variant: l.option })))]}
          onDone={(hidden, idx) => { if (hidden) setLegacyHidden(todayPst()); else { setLegacyImported(todayPst()); setLegacyDone(prev => [...prev, ...idx]); } loadReorders(); fetch('/api/production', { cache: 'no-store' }).then(r => r.json()).then(d => { if (Array.isArray(d?.custom)) setCustom(d.custom); }).catch(() => {}); }} />
      )}
      {legacyProdNote && (
        <p role="status" className="mb-4 bg-green-50 border border-green-200 rounded-xl px-4 py-2.5 text-sm text-green-900 flex items-start gap-2">
          <span className="flex-1">{legacyProdNote}</span>
          <button type="button" onClick={() => setLegacyProdNote('')} className="font-bold px-1" aria-label="Dismiss">✕</button>
        </p>
      )}
      {/* ── The four steps ── */}
      <div role="tablist" aria-label="Production steps" className={`grid grid-cols-2 ${TABS.length === 5 ? 'lg:grid-cols-5' : 'lg:grid-cols-4'} gap-2 ${canManage ? 'mb-2' : 'mb-5'}`}>
        {TABS.map(tb => (
          <button key={tb.key} type="button" role="tab" aria-selected={tab === tb.key} onClick={() => setTab(tb.key)}
            className={`text-left rounded-xl border px-3 py-2.5 ${tab === tb.key ? 'bg-violet-600 border-violet-600 text-white' : 'bg-white border-gray-200 text-gray-700 hover:border-gray-400'}`}>
            <span className={`block text-xs ${tab === tb.key ? 'text-violet-200' : 'text-gray-400'}`}>{tb.key === 'history' ? t('History', '记录') : zh ? `Step ${tb.step} 第${tb.step}步` : `Step ${tb.step}`}{viewOnly && (tb.key === 'need' || tb.key === 'approve') ? ` · 🔒 ${t('view only', '仅查看')}` : ''}</span>
            <span className="flex items-center gap-2">
              <span className="text-sm font-bold leading-tight">{tb.label}</span>
              <span className={`ml-auto text-xs font-bold rounded-full px-2 py-0.5 ${tab === tb.key ? 'bg-white text-violet-700' : tb.count > 0 && tb.key === 'approve' ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-700'}`}>{tb.count}</span>
            </span>
          </button>
        ))}
      </div>

      {/* Board-wide search: find a product anywhere — queue, production, shipped or received. */}
      <div className={canManage ? 'mb-2' : 'mb-5'}>
        <input type="search" value={boardSearch} onChange={e => setBoardSearch(e.target.value)}
          placeholder={t('Search the whole board — is it in queue, ordered, or shipped?', '搜索整个看板——在排队、已下单还是已发货？')}
          aria-label="Search all orders on the board"
          className="w-full max-w-xl text-sm bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 focus:outline-none focus:border-violet-400" />
        {boardSearch.trim().length >= 2 && (
          <div className="mt-2 bg-white border border-gray-200 rounded-2xl p-4">
            {boardMatches.length === 0 ? (
              <p className="text-sm text-gray-500">{t('No order on the board matches that. Check the Needs ordering tab to see if it still needs a production run.', '看板上没有匹配的订单。请到“需下单”页查看是否仍需安排生产。')}</p>
            ) : (<>
              <p className="text-xs text-gray-500 mb-2">{t(`${boardMatches.length} matching order line${boardMatches.length === 1 ? '' : 's'} on the board (newest first):`, `看板上有 ${boardMatches.length} 条匹配的订单（最新在前）：`)}</p>
              <ul className="divide-y divide-gray-100">
                {boardMatches.map((r, i) => {
                  const s = r.status === 'received' ? { label: t('Received', '已收货'), cls: 'bg-green-100 text-green-800', date: r.receivedDate, tab: 'history' as const }
                    : r.stage === 'shipped' ? { label: t('Shipped', '已发货'), cls: 'bg-sky-100 text-sky-800', date: r.stageDate || r.orderedDate, tab: 'making' as const }
                    : r.stage === 'production' ? { label: t('In production', '生产中'), cls: 'bg-violet-100 text-violet-800', date: r.stageDate || r.orderedDate, tab: 'making' as const }
                    : r.stage === 'pending' ? { label: t('Waiting approval', '待审批'), cls: 'bg-orange-100 text-orange-800', date: r.orderedDate, tab: 'approve' as const }
                    : { label: t('Factory queue', '工厂排队'), cls: 'bg-amber-100 text-amber-800', date: r.orderedDate, tab: 'factory' as const };
                  return (
                    <li key={i} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                      <span className="font-semibold text-gray-900">{r.product}</span>
                      <span className="text-gray-500">{r.variant} ×{r.qty}</span>
                      <button type="button" onClick={() => { setTab(s.tab); setBoardSearch(''); }}
                        className={`ml-auto text-xs font-bold rounded-full px-2 py-0.5 ${s.cls}`}>{s.label}{s.date ? ` · ${s.date}` : ''}</button>
                    </li>
                  );
                })}
              </ul>
            </>)}
          </div>
        )}
      </div>

      {canManage && (
        <div className="mb-5 text-xs text-gray-500">
          {plannerDraft === null ? (
            <p>
              🔒 {t('Step 1 (placing orders) can only be changed by you', '第1步（下单）仅限你修改')}{planners.length > 0 ? ` + ${planners.join(', ')}` : ''}. {t('Everyone else can view it but not change anything.', '其他成员只能查看，不能修改。')}{' '}
              <button type="button" onClick={() => setPlannerDraft(planners.join(', '))} className="font-semibold text-violet-700 hover:text-violet-900">{t('Change who', '修改名单')}</button>
            </p>
          ) : (
            <form onSubmit={e => { e.preventDefault(); savePlanners(); }} className="flex flex-wrap items-center gap-2">
              <label className="flex-1 min-w-[240px] flex flex-col gap-1">
                {t('Login emails that can also place orders (comma between each)', '可以下单的登录邮箱（用逗号分隔）')}
                <input autoFocus type="text" value={plannerDraft} onChange={e => setPlannerDraft(e.target.value)} placeholder="orly@example.com"
                  className="border border-gray-300 rounded-md px-2 py-1.5 text-sm text-gray-800" />
              </label>
              <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Save', '保存')}</button>
              <button type="button" onClick={() => setPlannerDraft(null)} className="text-sm px-2 py-2 text-gray-500">{t('Cancel', '取消')}</button>
            </form>
          )}
        </div>
      )}

      {/* ── Step 2: requests waiting for approval ── */}
      {tab === 'approve' && (
        <section aria-label="Orders to approve">
          {viewOnlyNote}
          <p className="text-sm text-gray-600 mb-3">{t('Requests from the Needs ordering list. Change any quantity, then approve. Approved orders go to the factory queue.', '来自“需要下单”的申请。可修改数量后批准，批准的订单进入工厂待开工。')}</p>
          {pendingRuns.length === 0 && (
            <p className="text-sm text-gray-500 py-10 text-center bg-white border border-gray-100 rounded-2xl">{t('Nothing waiting for approval.', '没有待批准的订单。')}</p>
          )}
          {/* Newspaper-style columns: each card sits right under the one above, whatever their heights. */}
          <fieldset disabled={viewOnly} className={`columns-1 xl:columns-2 gap-4 min-w-0 ${viewOnly ? 'opacity-80' : ''}`}>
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
                      <h3 className="text-base font-bold text-gray-900 leading-snug break-words">{splitNote(run.product, zh).title}</h3>
                      {splitNote(run.product, zh).note && <p className="text-xs text-gray-600 mt-1 break-words">Note: {splitNote(run.product, zh).note}</p>}
                      {fname && <p className="text-xs text-amber-800 mt-0.5">{t('Factory name', '工厂名称')}: <b>{fname}</b></p>}
                      <p className="text-xs text-gray-500 mt-1">
                        {t('Requested', '申请')} {dt(run.orderedDate)}{run.orderedBy ? ` by ${run.orderedBy}` : ''}{run.eta ? ` · ${t('needed by', '交货期限')} ${dt(run.eta)}` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-col divide-y divide-gray-100 border-t border-gray-100">
                    {run.lines.map(l => {
                      const stock = inv.find(i => normKey(i.product, i.variant) === normKey(l.product, l.variant));
                      return (
                        <div key={l.id} className="py-2.5 flex items-center gap-3">
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-semibold text-gray-900 break-words">{l.variant || t('One size', '均码')}</span>
                            {stock && <span className="block text-xs text-gray-500">{stock.currentStock.toLocaleString()} {t('on hand', '库存')}</span>}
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
                    <p className="text-sm text-gray-700 flex-1 min-w-[120px]"><b>{total.toLocaleString()} {t('units', '件')}</b></p>
                    <button type="button" onClick={() => removeRun(ids, run.product)}
                      className="text-sm font-semibold px-4 py-2.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">{t('Decline', '拒绝')}</button>
                    <button type="button" onClick={() => updateRun(ids, { stage: 'ordered', ...(Object.keys(changed).length ? { qtys: changed } : {}) })}
                      className="text-sm font-bold px-5 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Approve', '批准')}</button>
                  </div>
                </article>
              );
            })}
          </fieldset>
        </section>
      )}

      {/* ── Step 3: approved, waiting for the factory ── */}
      {tab === 'factory' && (
        <section aria-label="Factory queue">
          <div className="bg-white border border-gray-200 rounded-2xl px-4 py-3 mb-4">
            <p className="text-sm font-bold text-gray-900">{t('The factory’s own page', '工厂专用页面')}</p>
            <p className="text-xs text-gray-600 mt-0.5 mb-2">{t('Send the factory this private link. It needs no login and shows only placed orders, with photos. They tap Start production, set the completion date, and add shipping details there. Anyone with the link can update statuses, so share it only with the factory.', '把这个私密链接发给工厂。无需登录，只显示已批准的订单和图片。工厂可在页面上开始生产、填写完成日期和物流信息。任何有链接的人都能更新状态，请只发给工厂。')}</p>
            {factoryUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="flex-1 min-w-[200px] text-xs bg-gray-50 border border-gray-200 rounded-lg px-2.5 py-2 text-gray-700 break-all">{factoryUrl}</code>
                <button type="button" onClick={copyFactoryLink} className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{linkCopied ? t('Copied', '已复制') : t('Copy link', '复制链接')}</button>
                <a href={factoryUrl} target="_blank" rel="noreferrer" className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-200 text-gray-700">{t('Preview', '预览')}</a>
                <button type="button" onClick={resetFactoryLink} className="text-xs text-gray-400 hover:text-red-600">{t('Reset link', '重置链接')}</button>
              </div>
            ) : <p className="text-xs text-gray-500">{t('The link is not available yet. Reload the page.', '链接暂不可用，请刷新页面。')}</p>}
          </div>
          <RunStages runs={runs} show={['ordered']} mode={factory ? 'factory' : 'team'} imageFor={imageFor} filesFor={p => attachments[clean(p)] || []} order={queueOrder} onReorder={canPlan !== false ? reorderQueue : undefined} onAddFiles={canPlan !== false ? addRunFiles : undefined} onRemoveFile={canPlan !== false ? removeRunFile : undefined} factoryNames={factoryNames}
            onUpdate={updateRun} onRemove={removeRun} onZoom={setZoom} brand={client.name} lineNote={lineNote} bilingual={zh} canPlan={canPlan !== false} />
        </section>
      )}

      {/* ── Step 4: being made, then on its way ── */}
      {tab === 'making' && (
        <section aria-label="In production and shipping">
          {canPlan === true && !factory && (
            <PackingImport lines={openReorders.filter(r => r.stage !== 'pending')} factoryNames={factoryNames} clean={clean} today={todayPst()} onDone={loadReorders} />
          )}
          {canPlan === true && !factory && (
            <ArrivalCheck lines={openReorders.filter(r => r.stage === 'shipped')} normKey={normKey} onDone={loadReorders} />
          )}
          <RunStages runs={runs} show={['production', 'shipped']} mode={factory ? 'factory' : 'team'} imageFor={imageFor} filesFor={p => attachments[clean(p)] || []} onAddFiles={canPlan !== false ? addRunFiles : undefined} onRemoveFile={canPlan !== false ? removeRunFile : undefined} factoryNames={factoryNames}
            onUpdate={updateRun} onRemove={removeRun} onZoom={setZoom} brand={client.name} lineNote={lineNote} bilingual={zh} canPlan={canPlan !== false} />
          {receivedRuns.length > 0 && (
            <div className="mt-3">
              <button type="button" onClick={() => setShowReceived(v => !v)} className="text-xs font-semibold text-gray-500 hover:text-gray-800">
                {showReceived ? t('Hide recently received', '隐藏最近收货') : t(`Recently received (${receivedRuns.length})`, '最近收货')}
              </button>
              {showReceived && (
                <div className="mt-2 flex flex-col gap-1.5">
                  {receivedRuns.map(run => (
                    <div key={run.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-white border border-gray-100 rounded-lg px-3 py-2 text-xs text-gray-600">
                      <span className="font-semibold text-gray-800 flex-1 min-w-0 break-words">{splitNote(run.product, zh).title}</span>
                      <span>{run.lines.map(l => `${l.variant ? l.variant + ' ' : ''}×${l.qty}`).join(' · ')}</span>
                      <span>{run.lines[0].shipping === 'Already made on another order' ? t('Taken off: already shipped on another order', '已移除：已在其他订单中发货') : t('Received', '已收货')} {dt(run.lines[0].receivedDate)}</span>
                      <button type="button" onClick={() => updateRun(run.lines.map(l => l.id), { stage: 'shipped' })} className="font-semibold text-gray-500 hover:text-gray-800 underline">{t('Undo', '撤销')}</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <p className="text-xs text-gray-400 mt-3">{t('Marking an order Received closes it here. Stock counts still come from Shopify, so receive the shipment there as usual.', '标记“已收货”后订单在此关闭。库存数量仍来自 Shopify，请照常在 Shopify 收货。')}</p>
        </section>
      )}

      {tab === 'history' && (
        <section aria-label="Made and received">
          <div className="bg-white border border-gray-200 rounded-xl px-4 py-3 mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="flex-1 min-w-[220px]">
              <h2 className="text-base font-bold text-gray-900">{t('Shipped and received', '已发货与已收货')}</h2>
              <p className="text-sm text-gray-600 mt-0.5">
                <b className="text-gray-900">{history.receivedUnits.toLocaleString()}</b> {t(`units received in ${history.received.length} orders`, `件已收货（${history.received.length} 个订单）`)}
                {' · '}<b className="text-gray-900">{history.shippedUnits.toLocaleString()}</b> {t(`units shipped and on the way in ${history.shipped.length} orders`, `件已发货在途（${history.shipped.length} 个订单）`)}
                {history.cost > 0 && <>{' · '}{t('shipping cost', '运费')} <b className="text-gray-900">${history.cost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></>}
              </p>
            </div>
            <div role="group" aria-label="Time window" className="flex gap-1">
              {(['30', '60', '90', '120'] as const).map(dn => (
                <button key={dn} type="button" aria-pressed={historyDays === dn} onClick={() => setHistoryDays(dn)}
                  className={`text-sm font-semibold px-3 py-2 rounded-lg border ${historyDays === dn ? 'bg-violet-600 border-violet-600 text-white' : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                  {t(`${dn} days`, `${dn}天`)}
                </button>
              ))}
            </div>
          </div>
          {([['received', t('Received', '已收货'), history.received], ['shipped', t('Shipped, on the way', '已发货，在途'), history.shipped], ['takenOff', t('Taken off as already shipped (not counted in the totals)', '已移除：已在其他订单中发货（不计入合计）'), history.takenOff]] as const).map(([kind, title, list]) => (
            <div key={kind} className="mb-4">
              <h3 className="text-sm font-bold text-gray-800 mb-1.5">{title} <span className="font-normal text-gray-500">({list.length})</span></h3>
              {list.length === 0 && <p className="text-sm text-gray-500 bg-white border border-gray-100 rounded-lg px-3 py-3">{kind === 'received' ? t(`Nothing was marked received in the last ${historyDays} days.`, `近${historyDays}天没有已收货的订单。`) : kind === 'takenOff' ? t(`No sizes were taken off as already shipped in the last ${historyDays} days.`, `近${historyDays}天没有因已发货而移除的规格。`) : t(`Nothing shipped in the last ${historyDays} days is still on the way.`, `近${historyDays}天没有在途的发货。`)}</p>}
              <div className="flex flex-col gap-1.5">
                {list.map(run => {
                  const img = imageFor(run.product);
                  const method = SHIP_METHODS.find(m => m.key === run.shipMethod);
                  return (
                    <div key={run.id + kind} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-white border border-gray-100 rounded-lg px-3 py-2 text-sm text-gray-700">
                      {img
                        // eslint-disable-next-line @next/next/no-img-element
                        ? <img src={img} alt="" className="w-11 h-11 rounded-md object-cover border border-gray-200 shrink-0" />
                        : <span className="w-11 h-11 rounded-md bg-gray-100 shrink-0" aria-hidden="true" />}
                      <div className="flex-1 min-w-[180px]">
                        <p className="font-semibold text-gray-900 break-words">{splitNote(run.product, zh).title}</p>
                        <p className="text-xs text-gray-600 break-words">{run.lines.map(l => `${l.variant ? l.variant + ' ' : ''}×${l.qty.toLocaleString()}`).join(' · ')}</p>
                      </div>
                      <span className="font-bold text-gray-900 tabular-nums whitespace-nowrap">{run.units.toLocaleString()} {t('units', '件')}</span>
                      <span className="text-xs text-gray-600 w-full sm:w-auto">
                        {kind === 'received' ? <>{t('Received', '已收货')} <b>{dt(run.lines[0].receivedDate)}</b></> : kind === 'takenOff' ? <>{t('Taken off', '移除于')} <b>{dt(run.lines[0].receivedDate)}</b></> : <>{t('Shipped', '发货')} <b>{dt(run.stageDate)}</b>{run.eta ? <> · {t('arrives', '预计到货')} <b>{dt(run.eta)}</b></> : null}</>}
                        {' · '}{t('ordered', '下单')} {dt(run.orderedDate)}
                        {method ? <> · {t(method.en, method.zh)}</> : null}
                        {run.shipCost ? <> · ${Number(run.shipCost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</> : null}
                      </span>
                      {kind === 'takenOff' && canPlan !== false && !factory && (
                        <button type="button" onClick={() => updateRun(run.lines.map(l => l.id), { stage: 'ordered', shipping: '' })} className="text-xs font-semibold text-violet-700 hover:text-violet-900 underline">{t('Put back in the factory queue', '放回工厂待开工')}</button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          <p className="text-xs text-gray-400">{t('Received means the order was marked Received on this board. Shipped orders move to Received once someone marks them.', '“已收货”指订单已在此看板标记收货。已发货订单在标记收货后移入“已收货”。')}</p>
        </section>
      )}

      {/* ── Step 1: what the selling pace says to make ── */}
      {tab === 'need' && (
      <section aria-label="Products that need ordering">
        {viewOnlyNote}
        <h2 className="sr-only">Needs ordering</h2>
        {canPlan === true && !factory && <ListCheck rows={groups.flatMap(g => g.rows)} orders={openReorders} today={todayPst()} onPlaced={loadReorders} />}
        {/* One toolbar: which list (the only coloured part), then filters and settings in quiet grey. */}
        <div className="bg-white border border-gray-200 rounded-2xl mb-4">
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2 px-2 pt-1 border-b border-gray-100">
            {([['now', t('Make now', '立即生产'), nowCount, 'bg-orange-100 text-orange-700'], ['next', t('Running low', '库存偏低'), nextCount, 'bg-amber-100 text-amber-800'],
              ['all', t('All products', '全部产品'), null, ''], ['later', t('Saved for later', '留待以后'), laterCount, 'bg-sky-100 text-sky-800']] as [typeof view, string, number | null, string][]).map(([v, l, n, chip]) => {
              const active = view === v && !search;
              return (
                <button key={v} type="button" onClick={() => { setView(v); setSearch(''); }} aria-pressed={active}
                  className={`flex items-center gap-1.5 text-sm px-3 py-2.5 -mb-px border-b-2 ${active ? 'border-violet-600 text-gray-900 font-bold' : 'border-transparent text-gray-500 font-medium hover:text-gray-800'}`}>
                  {l}
                  {n !== null && <span className={`text-xs font-bold rounded-full px-1.5 py-0.5 ${n > 0 ? chip : 'bg-gray-100 text-gray-400'}`}>{n}</span>}
                </button>
              );
            })}
            <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={t('Search product or factory name', '搜索产品或工厂名称')}
              aria-label="Search product or factory name"
              className="ml-auto flex-1 min-w-[180px] max-w-sm text-sm bg-gray-50 border border-gray-200 rounded-lg px-3 py-1.5 mb-1.5 focus:outline-none focus:border-gray-400 focus:bg-white" />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
            {categories.length > 1 && (
              <div className="flex gap-1 flex-wrap">
                {['all', ...categories].map(c => (
                  <button key={c} type="button" onClick={() => setCategory(c)} aria-pressed={category === c}
                    className={`text-xs px-2.5 py-1 rounded-md ${category === c ? 'bg-gray-800 text-white font-semibold' : 'text-gray-600 hover:bg-gray-100'}`}>
                    {c === 'all' ? t('All types', '全部类别') : zh && TYPE_ZH[c.toLowerCase()] ? `${c} ${TYPE_ZH[c.toLowerCase()]}` : c}
                  </button>
                ))}
              </div>
            )}
            <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
               <Picker label={t('Pace', '销售速度')} value={has30 ? paceMode : '90'} onChange={setPaceMode}
                options={has30 ? [{ v: '30', l: t('Last 30 days', '近30天') }, { v: '90', l: t('Last 90 days', '近90天') }] : [{ v: '90', l: t('Last 90 days', '近90天') }]} />
              <Picker label={t('Make enough for', '备货天数')} value={target} onChange={setTarget} options={[{ v: '60', l: t('60 days', '60天') }, { v: '90', l: t('90 days', '90天') }, { v: '120', l: t('120 days', '120天') }]} />
              <Picker label={t('Sort', '排序')} value={sort} onChange={setSort} options={[{ v: 'most', l: t('Most critical', '最紧急') }, { v: 'least', l: t('Least critical', '最不紧急') }, { v: 'name', l: t('A to Z', '按名称') }]} />
            </div>
          </div>
        </div>

        <button type="button" onClick={() => setShowNew(v => !v)} aria-expanded={showNew || !!customForm}
          className="w-full mb-4 flex items-center gap-2 bg-white border border-gray-200 rounded-2xl px-4 py-2.5 text-sm font-semibold text-violet-700 hover:border-violet-300 text-left">
          {t('New arrivals and samples', '新品和样品')}{custom.length > 0 && <span className="text-xs font-bold rounded-full px-1.5 py-0.5 bg-violet-100 text-violet-700">{custom.length} {t('waiting to be ordered', '待下单')}</span>}
          <span className="ml-auto text-xs font-normal text-gray-500">{showNew || customForm ? t('Hide', '收起') + ' ▲' : t('Show', '展开') + ' ▼'}</span>
        </button>
        {(showNew || customForm) && (<>
        {/* New arrivals and samples: not in Shopify, so they are typed in here. */}
        <fieldset id="new-arrivals" disabled={viewOnly} className={`min-w-0 mb-4 bg-white border border-gray-200 rounded-2xl px-4 py-3 ${viewOnly ? 'opacity-80' : ''}`}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-bold text-gray-900">{t('New arrivals and samples', '新品和样品')}{custom.length > 0 && <span className="ml-2 text-xs font-bold rounded-full px-1.5 py-0.5 bg-violet-100 text-violet-700">{custom.length}</span>}</h3>
              <p className="text-xs text-gray-500">{t('For things that are not in Shopify yet. Add them here, then place the order and it goes to the factory queue.', '用于尚未上架 Shopify 的产品。在此添加，然后下单，订单会进入工厂待开工。')}</p>
            </div>
            {!customForm && !viewOnly && (
              <div className="flex gap-2">
                <button type="button" onClick={() => setCustomForm({ kind: 'new', name: '', note: '', files: [], lines: [{ option: '', qty: '' }] })} className="text-sm font-semibold px-3 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white">+ {t('New arrival', '新品')}</button>
                <button type="button" onClick={() => setCustomForm({ kind: 'sample', name: '', note: '', files: [], lines: [{ option: '', qty: '' }] })} className="text-sm font-semibold px-3 py-2 rounded-lg border border-violet-300 text-violet-700 hover:bg-violet-50">+ {t('Sample', '样品')}</button>
                {custom.some(c => c.kind === 'new') && (
                  <button type="button" disabled={customBusy === 'clear'} onClick={() => clearAllCustom('new')} className="text-sm font-semibold px-3 py-2 rounded-lg border border-red-200 text-red-600 hover:bg-red-50 disabled:opacity-50">{customBusy === 'clear' ? t('Clearing…', '清除中…') : t('Clear all new arrivals', '清除所有新品')}</button>
                )}
              </div>
            )}
          </div>

          {customForm && (
            <div className="mt-3 pt-3 border-t border-gray-100 space-y-3" data-custom-form>
              <div className="flex flex-wrap gap-3">
                <label className="text-xs font-semibold text-gray-600">{t('Type', '类型')}
                  <select value={customForm.kind} onChange={e => setCustomForm({ ...customForm, kind: e.target.value as 'new' | 'sample' })} className="mt-1 block text-sm font-normal border border-gray-200 rounded-lg px-2 py-2 bg-white">
                    <option value="new">{t('New arrival', '新品')}</option>
                    <option value="sample">{t('Sample', '样品')}</option>
                  </select>
                </label>
                <label className="text-xs font-semibold text-gray-600 flex-1 min-w-[200px]">{t('Product name', '产品名称')}
                  <input value={customForm.name} onChange={e => setCustomForm({ ...customForm, name: e.target.value })} maxLength={120} placeholder="e.g. Beaded Phone Strap"
                    className="mt-1 block w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
                </label>
                <label className="text-xs font-semibold text-gray-600 flex-1 min-w-[200px]">{t('Collection (optional)', '系列（可不填）')}
                  <input value={customForm.group || ''} onChange={e => setCustomForm({ ...customForm, group: e.target.value })} maxLength={80} list="custom-collections" placeholder={t('e.g. Sandstone', '例如 Sandstone')}
                    className="mt-1 block w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
                  <datalist id="custom-collections">
                    {Array.from(new Set(custom.map(c => c.group || '').filter(Boolean))).map(g => <option key={g} value={g} />)}
                  </datalist>
                </label>
              </div>
              <div>
                <p className="text-xs font-semibold text-gray-600 mb-1">{t('Colors or options, and how many of each', '颜色或款式，以及各自数量')}</p>
                <div className="space-y-1.5">
                  {customForm.lines.map((l, i) => (
                    <div key={i} className="flex gap-2 items-center">
                      <input value={l.option} onChange={e => setCustomForm({ ...customForm, lines: customForm.lines.map((x, j) => j === i ? { ...x, option: e.target.value } : x) })} maxLength={80}
                        aria-label={`Color or option ${i + 1}`} placeholder={t('Color / option (optional)', '颜色／款式（可不填）')}
                        className="flex-1 min-w-0 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
                      <input type="number" min={1} inputMode="numeric" value={l.qty} onChange={e => setCustomForm({ ...customForm, lines: customForm.lines.map((x, j) => j === i ? { ...x, qty: e.target.value } : x) })}
                        aria-label={`Quantity ${i + 1}`} placeholder={t('Qty', '数量')}
                        className="w-24 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
                      {customForm.lines.length > 1 && (
                        <button type="button" aria-label={`Remove option ${i + 1}`} onClick={() => setCustomForm({ ...customForm, lines: customForm.lines.filter((_, j) => j !== i) })} className="text-gray-400 hover:text-red-600 px-1 text-lg leading-none">×</button>
                      )}
                    </div>
                  ))}
                </div>
                <button type="button" onClick={() => setCustomForm({ ...customForm, lines: [...customForm.lines, { option: '', qty: '' }] })} className="mt-1.5 text-xs font-semibold text-violet-700 hover:text-violet-900">+ {t('Add another color or option', '再加一个颜色或款式')}</button>
              </div>
              <label className="block text-xs font-semibold text-gray-600">{t('Note for the factory (optional)', '给工厂的备注（可不填）')}
                <input value={customForm.note} onChange={e => setCustomForm({ ...customForm, note: e.target.value })} maxLength={300} placeholder="e.g. match the gold of Champagne Bubbles"
                  className="mt-1 block w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
              </label>
              <div>
                <p className="text-xs font-semibold text-gray-600">{t('Reference photos and videos (optional)', '参考图片和视频（可不填）')}</p>
                <p className="text-xs text-gray-500 mb-1.5">{t('Design ideas, inspiration, sketches. The factory sees these on the order.', '设计想法、灵感、草图。工厂会在订单上看到这些。')}</p>
                <RefFiles files={customForm.files} onZoom={setZoom} onRemove={i => setCustomForm({ ...customForm, files: customForm.files.filter((_, j) => j !== i) })} />
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  {uploadsOn ? (
                    <label className={`text-sm font-semibold px-3 py-2 rounded-lg border border-violet-300 text-violet-700 hover:bg-violet-50 cursor-pointer ${uploading ? 'opacity-60 pointer-events-none' : ''}`}>
                      {uploading ? `${t('Uploading', '上传中')} ${uploading}` : `+ ${t('Add photos or videos', '添加图片或视频')}`}
                      <input type="file" accept="image/*,video/*" multiple className="sr-only" disabled={!!uploading} onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; addFiles(picked); }} />
                    </label>
                  ) : (
                    <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">{t('File upload is not switched on yet (it needs a storage setting in Vercel). Until then, paste links.', '文件上传尚未开启。目前请粘贴链接。')}</p>
                  )}
                  <input value={linkDraft} onChange={e => setLinkDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addLink(); } }} placeholder={t('or paste a link (https://…)', '或粘贴链接')} aria-label="Reference link"
                    className="flex-1 min-w-[180px] text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
                  <button type="button" onClick={addLink} disabled={!linkDraft.trim()} className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-200 text-gray-700 disabled:opacity-40">{t('Add link', '添加链接')}</button>
                </div>
              </div>
              {error && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>}
              <div className="flex gap-2">
                <button type="button" onClick={saveCustom} disabled={customBusy === 'form' || !!uploading} className="text-sm font-semibold px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50">{customBusy === 'form' ? t('Saving…', '保存中…') : customForm.id ? t('Save changes', '保存修改') : t('Add to Needs ordering', '加入待下单')}</button>
                <button type="button" onClick={() => setCustomForm(null)} className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-200 text-gray-700">{t('Cancel', '取消')}</button>
              </div>
            </div>
          )}

          {custom.length > 0 && (() => {
            // Cards filed under their launch collection, in the order the
            // collections first appear; loose cards (no collection) last.
            const order: string[] = [];
            for (const c of custom) { const g = c.group || ''; if (g && !order.includes(g)) order.push(g); }
            const groupsOut: [string, CustomItem[]][] = [
              ...order.map(g => [g, custom.filter(c => (c.group || '') === g)] as [string, CustomItem[]]),
              ...(custom.some(c => !c.group) ? [['', custom.filter(c => !c.group)] as [string, CustomItem[]]] : []),
            ];
            return groupsOut.map(([g, cards]) => (
            <div key={g || 'loose'} className="mt-4">
              {g && (
                <div className="flex items-baseline gap-2 mb-2">
                  <h4 className="text-sm font-bold text-violet-800">{g.split(' — ')[0]}</h4>
                  {g.includes(' — ') && <span className="text-[11px] text-gray-500">{g.split(' — ').slice(1).join(' — ')}</span>}
                  <span className="text-[11px] font-bold rounded-full px-1.5 py-0.5 bg-violet-100 text-violet-700">{cards.length}</span>
                  {!viewOnly && cards.length > 1 && (
                    <button type="button" onClick={() => orderCollection(g, cards)} disabled={!!customBusy}
                      className="ml-auto text-xs font-semibold px-2.5 py-1 rounded-lg border border-violet-300 text-violet-700 hover:bg-violet-50 disabled:opacity-50">
                      {t(`Order all ${cards.length}`, `全部下单（${cards.length}）`)}
                    </button>
                  )}
                </div>
              )}
            <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
              {cards.map(c => (
                <article key={c.id} className="border border-gray-200 rounded-xl p-3 flex flex-col gap-2">
                  <div className="flex items-start gap-2">
                    <span className={`shrink-0 text-[11px] font-bold rounded-full px-2 py-0.5 ${c.kind === 'sample' ? 'bg-sky-100 text-sky-800' : 'bg-violet-100 text-violet-700'}`}>{c.kind === 'sample' ? t('Sample', '样品') : t('New arrival', '新品')}</span>
                    <h4 className="text-sm font-bold text-gray-900 min-w-0 break-words">{c.name}</h4>
                  </div>
                  <ul className="text-sm text-gray-700 space-y-1">
                    {c.lines.map((l, i) => {
                      const p = customLine(c, i);
                      return (
                        <li key={i} className={`flex items-center gap-2 rounded-lg px-1 py-0.5 ${p.on ? '' : 'opacity-50'}`}>
                          <input type="checkbox" checked={p.on} onChange={e => setCustomPick(c.id, i, { on: e.target.checked })}
                            aria-label={`Order ${l.option || c.name}`} className="h-4 w-4 shrink-0 rounded border-gray-300 text-violet-600 focus:ring-violet-400" />
                          <span className="min-w-0 break-words flex-1">{l.option || t('One option', '单一款式')}</span>
                          <span className="flex items-center shrink-0 border border-gray-200 rounded-lg overflow-hidden">
                            <button type="button" onClick={() => setCustomPick(c.id, i, { qty: Math.max(0, p.qty - 10) })} aria-label="Less" className="px-2 py-1 text-gray-500 hover:bg-gray-50">−</button>
                            <input type="number" inputMode="numeric" min={0} value={p.qty} aria-label={`Quantity for ${l.option || c.name}`}
                              onChange={e => setCustomPick(c.id, i, { qty: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
                              className="w-14 text-center text-sm font-semibold tabular-nums border-x border-gray-200 py-1 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none" />
                            <button type="button" onClick={() => setCustomPick(c.id, i, { qty: p.qty + 10 })} aria-label="More" className="px-2 py-1 text-gray-500 hover:bg-gray-50">+</button>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {c.note && <p className="text-xs text-gray-500 break-words">{c.note}</p>}
                  <RefFiles files={c.files || []} onZoom={setZoom} />
                  <p className="text-[11px] text-gray-400">{t('Added', '添加于')} {dt(c.addedAt)}{c.addedBy ? ` · ${c.addedBy}` : ''}</p>
                  <div className="mt-auto flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => sendCustom(c)} disabled={customBusy === c.id} className="text-sm font-semibold px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50">
                      {customBusy === c.id ? t('Sending…', '提交中…') : (() => {
                        const u = c.lines.reduce((n, _, i) => { const p = customLine(c, i); return n + (p.on ? p.qty : 0); }, 0);
                        return `${t('Place order', '下单')} · ${u.toLocaleString()}`;
                      })()}
                    </button>
                    <button type="button" onClick={() => setCustomForm({ id: c.id, kind: c.kind, name: c.name, note: c.note, group: c.group || '', files: c.files || [], lines: c.lines.map(l => ({ option: l.option, qty: String(l.qty) })) })} className="text-xs font-semibold text-gray-600 hover:text-gray-900">{t('Edit', '修改')}</button>
                    <button type="button" onClick={() => removeCustom(c)} disabled={customBusy === c.id} className="text-xs text-gray-400 hover:text-red-600">{t('Remove', '删除')}</button>
                    {!/strap|chain\b|crown|twin\b|swing|ozzie|edge\b|hoodie|chain top|\btop\b/i.test(c.name) && (c.summer ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-green-800 bg-green-50 border border-green-200 rounded-full px-2.5 py-1">
                        ✓ {t('Ordered with Summer', '已跟 Summer 下单')} · {c.summer}
                        <button type="button" onClick={async () => { setCustomBusy(c.id); await postCustom({ summerCustom: { id: c.id, on: false } }); setCustomBusy(''); }} disabled={customBusy === c.id}
                          aria-label="Undo ordered with Summer" className="text-green-700 hover:text-red-600 font-bold">×</button>
                      </span>
                    ) : (
                      <button type="button" disabled={customBusy === c.id}
                        onClick={async () => { setCustomBusy(c.id); await postCustom({ summerCustom: { id: c.id, on: true } }); setCustomBusy(''); }}
                        className="text-xs font-semibold px-2.5 py-1 rounded-lg border border-amber-300 text-amber-800 hover:bg-amber-50 disabled:opacity-50">{t('Ordered with Summer', '已跟 Summer 下单')}</button>
                    ))}
                  </div>
                </article>
              ))}
            </div>
            </div>
            ));
          })()}
        </fieldset>
        </>)}

        {status === 'ok' && dueCount > 0 && view !== 'now' && !search && (
          <button type="button" onClick={() => setView('now')}
            className="w-full text-left mb-3 bg-violet-50 border border-violet-200 rounded-xl px-4 py-2.5 text-sm text-violet-900">
            <b>{dueCount} saved {dueCount === 1 ? 'product is' : 'products are'} back in season.</b> See {dueCount === 1 ? 'it' : 'them'} in Make now.{zh && ` ${dueCount} 个留待以后的产品已到季节，请在“立即生产”查看。`}
          </button>
        )}
        {status === 'loading' && <p className="text-sm text-gray-400 py-10 text-center">{t('Loading stock from Shopify…', '正在从 Shopify 加载库存…')}</p>}
        {status === 'error' && (
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
            {t('Stock levels could not be loaded from Shopify. Reload the page in a minute. Orders above are still up to date.', '无法从 Shopify 加载库存，请稍后刷新。订单信息仍是最新的。')}
          </div>
        )}
        {status === 'ok' && shown.length === 0 && (
          <p className="text-sm text-gray-500 py-10 text-center bg-white border border-gray-100 rounded-2xl">
            {search ? t('No product matches that search.', '没有匹配的产品。') : view === 'now' ? t('Nothing urgent. Everything selling is covered by stock, a request or an open order.', '没有紧急项目。在售产品都有库存、申请或在途订单。') : view === 'later' ? t('Nothing saved for later. Use “Save for later” on any product card to park it until its season.', '没有留待以后的产品。可在产品卡片上点“留待以后”，到季节再提醒。') : t('Nothing in this list.', '此列表为空。')}
          </p>
        )}

        {/* View only: a click anywhere on the cards explains why nothing happens. */}
        <div onClick={viewOnly ? () => window.alert(zh ? 'View only. Ask Angie to add your login email so you can place orders and save products for later. 仅供查看。请让 Angie 添加你的登录邮箱。' : 'You have view-only access here, so buttons on these cards do nothing. Ask Angie to add your login email (Production Board → Change who) so you can place orders and save products for later.') : undefined}>
        <fieldset disabled={viewOnly} className={`min-w-0 ${viewOnly ? 'opacity-80 pointer-events-none' : ''}`}>
        {sections.map(sec => (
        <div key={sec.title || 'one'} className="mb-6">
        {sec.title && (
          <h3 className="flex items-center gap-2 text-sm font-bold text-gray-900 uppercase tracking-wide mb-2.5 pb-1.5 border-b border-gray-200">
            {zh && TYPE_ZH[sec.title.toLowerCase()] ? `${sec.title} ${TYPE_ZH[sec.title.toLowerCase()]}` : sec.title}
            <span className="text-xs font-semibold normal-case tracking-normal text-gray-500">{sec.list.length} {sec.list.length === 1 ? 'product' : 'products'}{zh && ` ${sec.list.length}个产品`}</span>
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
                    <p className="text-xs text-gray-400 mt-0.5">{zh && TYPE_ZH[g.category.toLowerCase()] ? `${g.category} ${TYPE_ZH[g.category.toLowerCase()]}` : g.category}</p>
                    {/* Whole-product totals, to compare with the product's "Sales past 90 days" in Shopify. */}
                    <p className="text-xs text-gray-500 mt-0.5">
                      {t('Sold, all options', '全部规格销量')}: <b className="text-gray-700">{g.rows.reduce((n, r) => n + r.unitsSold90d, 0).toLocaleString()}</b> {t('in 90 days', '近90天')}
                      {g.rows.every(r => typeof r.unitsSold30d === 'number') && <> · <b className="text-gray-700">{g.rows.reduce((n, r) => n + (r.unitsSold30d || 0), 0).toLocaleString()}</b> {t('in 30 days', '近30天')}</>}
                    </p>
                    {g.extraOnly && (
                      <p className="text-xs text-amber-700">
                        {t('Found by search only. It is not on the regular lists because it has no stock and no sales in 90 days, or it is a bundle listing whose count Shopify shares with another product. You can still order it.', '仅通过搜索显示：近90天无库存无销量，或为与其他产品共用库存的组合商品，仍可下单。')}
                      </p>
                    )}
                    {g.rows.some(r => typeof r.daysLive === 'number' && r.daysLive < 90) && (
                      <p className="text-xs text-sky-700">
                        {t(`New: on sale ${Math.max(...g.rows.map(r => r.daysLive ?? 0))} days, so the pace is worked out over those days, not a full 90.`, `新品：上架 ${Math.max(...g.rows.map(r => r.daysLive ?? 0))} 天，销售速度按实际上架天数计算。`)}
                      </p>
                    )}
                    {g.rows.some(r => r.bundle90) && (
                      <p className="text-xs text-gray-500">
                        {t('Includes', '其中包含')} <b className="text-gray-700">{g.rows.reduce((n, r) => n + (r.bundle90 || 0), 0).toLocaleString()}</b> {t('sold inside Strings Hoodies and bundles (90 days), which Shopify’s product page does not count.', '件通过卫衣套装和组合售出（近90天），Shopify 产品页不包含这部分。')}
                      </p>
                    )}
                    {editing ? (
                      <form onSubmit={e => { e.preventDefault(); saveFactoryName(g.key); }} className="flex items-center gap-1.5 mt-1.5">
                        <input autoFocus value={factoryDraft} onChange={e => setFactoryDraft(e.target.value)} onBlur={() => saveFactoryName(g.key)}
                          placeholder={t('What the factory calls it', '工厂对它的叫法')} aria-label={`Factory name for ${g.product}`}
                          className="flex-1 min-w-0 text-sm border border-amber-300 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-amber-200" />
                        <button type="submit" className="text-xs font-bold px-2.5 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Save', '保存')}</button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => { setEditFactory(g.key); setFactoryDraft(fname || ''); }}
                        className={`mt-1.5 text-xs rounded-lg px-2 py-1 text-left ${fname ? 'bg-amber-50 border border-amber-200 text-amber-900' : 'border border-dashed border-gray-300 text-gray-500 hover:border-gray-500'}`}>
                        {fname ? <>{t('Factory name', '工厂名称')}: <b>{fname}</b> <span className="text-amber-600">· {t('edit', '修改')}</span></> : t('+ Add the factory’s name for this', '添加工厂名称')}
                      </button>
                    )}
                    {!viewOnly && !seasonal[g.key] && seasonForm !== g.key && g.rows.some(r => r.incoming > 0) && (
                      <button type="button" onClick={() => saveSeason(g.key, plusDays(180), ENOUGH)}
                        title="Hides this from Needs ordering until the open order arrives"
                        className="mt-1.5 ml-1.5 text-xs font-semibold rounded-lg px-2 py-1 border border-emerald-300 bg-emerald-50 text-emerald-800 hover:border-emerald-500">
                        ✓ {t('Ordered enough for now', '已订够')}
                      </button>
                    )}
                    {!seasonal[g.key] && seasonForm !== g.key && (
                      <button type="button" onClick={() => { setSeasonForm(g.key); setSeasonDate(plusDays(90)); setSeasonNote(''); }}
                        className="mt-1.5 ml-1.5 text-xs rounded-lg px-2 py-1 border border-dashed border-gray-300 text-gray-500 hover:border-gray-500">
                        {t('Save for later', '留待以后')}
                      </button>
                    )}
                  </div>
                </div>

                {seasonal[g.key] && seasonForm !== g.key && (
                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-violet-50 border border-violet-200 px-3 py-2 text-sm text-violet-900">
                    <span className="flex-1 min-w-[160px]">
                      <b>{seasonal[g.key].note === ENOUGH ? t('Hidden until the open order arrives', '在途订单到货前隐藏') : isDue(g) ? t('Back in season', '已到季节') : `${t('Saved until', '留待至')} ${dt(seasonal[g.key].until)}`}</b>
                      {isDue(g) && ` · ${t('reminder set for', '提醒日期')} ${dt(seasonal[g.key].until)}`}
                      {seasonal[g.key].note && seasonal[g.key].note !== ENOUGH && ` · ${seasonal[g.key].note}`}
                    </span>
                    <button type="button" onClick={() => { setSeasonForm(g.key); setSeasonDate(isDue(g) ? plusDays(90) : seasonal[g.key].until); setSeasonNote(seasonal[g.key].note); }}
                      className="text-xs font-semibold text-violet-700 hover:text-violet-900">{isDue(g) ? t('Save for later again', '再次留待以后') : t('Change', '修改')}</button>
                    <button type="button" onClick={() => saveSeason(g.key, '', '')}
                      className="text-xs font-semibold text-violet-700 hover:text-violet-900">{isDue(g) ? t('Clear reminder', '清除提醒') : t('Bring back now', '现在恢复')}</button>
                  </div>
                )}
                {seasonForm === g.key && (
                  <form onSubmit={e => { e.preventDefault(); if (seasonDate) saveSeason(g.key, seasonDate, seasonNote); }}
                    className="mt-3 flex flex-wrap items-end gap-2 rounded-lg bg-violet-50 border border-violet-200 px-3 py-2.5">
                    <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                      {t('Remind us to reorder on', '提醒下单日期')}
                      <input type="date" required min={plusDays(1)} value={seasonDate} onChange={e => setSeasonDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                    </label>
                    <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1 flex-1 min-w-[140px]">
                      {t('Note (optional)', '备注（可选）')}
                      <input type="text" value={seasonNote} onChange={e => setSeasonNote(e.target.value)} placeholder="Summer 2027" maxLength={120} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                    </label>
                    <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Save', '保存')}</button>
                    <button type="button" onClick={() => setSeasonForm(null)} className="text-sm px-2 py-2 text-gray-500">{t('Cancel', '取消')}</button>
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
                            <span className="block text-sm font-semibold text-gray-900 break-words">{r.variant || t('One size', '均码')}</span>
                            <span className="block text-xs text-gray-500">
                              {r.currentStock.toLocaleString()} {t('on hand', '库存')}
                              {r.pace > 0 ? ` · ${t('sells', '月销')} ${Math.max(1, Math.round(r.pace * 30))}/mo` : ''}
                              {r.cover !== null && r.currentStock > 0 ? ` · ${Math.round(r.cover)} ${t('days left', '天可售')}` : ''}
                            </span>
                            <span className="flex items-center gap-1.5 flex-wrap mt-1">
                              {r.priority && <span className="text-xs font-bold rounded-full px-2 py-0.5 bg-orange-500 text-white">{t('Priority', '优先')}</span>}
                              {r.addOn && <span className="text-xs font-semibold rounded-full px-2 py-0.5 bg-gray-100 text-gray-600">{t('Same run', '同批生产')}</span>}
                              <span className="text-xs font-semibold rounded-full px-2 py-0.5" style={{ background: lv.bg, color: lv.text }}>{t(lv.label, LEVEL_ZH[r.level])}</span>
                              {r.incoming > 0 && <span className="text-xs font-semibold rounded-full px-2 py-0.5 bg-violet-100 text-violet-700">{r.incoming.toLocaleString()} {t('requested or on order', '已申请或在途')}</span>}
                              {r.incoming > 0 && r.suggested > 0 && <span className="text-xs font-semibold rounded-full px-2 py-0.5 border border-orange-300 text-orange-700">{t(`Selling faster: ${r.suggested.toLocaleString()} more needed`, `销售加快，还需${r.suggested.toLocaleString()}件`)}</span>}
                            </span>
                          </span>
                        </label>
                        <div className="flex items-center gap-1 ml-auto">
                          <button type="button" onClick={() => togglePin(r.key)} title={r.pinned ? t('Remove priority flag', '取消优先') : t('Flag as a priority request', '标为优先')}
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
                          <button type="button" onClick={() => skipVariant(r)} title={t('Not reordering this one', '不再补货')} aria-label={`Stop suggesting ${r.variant || r.product}`}
                            className="w-8 h-9 text-gray-300 hover:text-red-500">✕</button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {visibleRows(g).length < g.rows.length && (
                  <button type="button" onClick={() => setExpanded(prev => new Set(prev).add(g.key))}
                    className="mt-2 text-xs font-semibold text-violet-700 hover:text-violet-900">
                    + {t(`Show ${g.rows.length - visibleRows(g).length} healthy ${g.rows.length - visibleRows(g).length === 1 ? 'option' : 'options'}`, `显示${g.rows.length - visibleRows(g).length}个库存充足的规格`)}
                  </button>
                )}
                {expanded.has(g.key) && g.rows.some(needsLook) && g.rows.some(r => !needsLook(r)) && (
                  <button type="button" onClick={() => setExpanded(prev => { const n = new Set(prev); n.delete(g.key); return n; })}
                    className="mt-2 text-xs font-semibold text-violet-700 hover:text-violet-900">
                    {t('Hide healthy options', '隐藏库存充足的规格')}
                  </button>
                )}

                <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="text-sm text-gray-700 flex-1 min-w-[150px]">
                    {selected.length > 0
                      ? <><b>{units.toLocaleString()} units</b> across {selected.length} {selected.length === 1 ? 'line' : 'lines'}{zh && ` 共${units.toLocaleString()}件，${selected.length}个规格`}</>
                      : <span className="text-gray-400">{t('Tick what to make', '勾选要生产的规格')}</span>}
                  </p>
                  <label className="text-xs text-gray-500 flex items-center gap-1.5">
                    {t('Need by (optional)', '交货期限（可不填）')}
                    <input type="date" value={etaByGroup[g.key] ?? ''} onChange={e => setEtaByGroup(prev => ({ ...prev, [g.key]: e.target.value }))}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 text-gray-800" />
                  </label>
                  <label className="text-xs text-gray-500 flex items-center gap-1.5">
                    {t('Status', '状态')}
                    <select value={stageByGroup[g.key] || 'ordered'} onChange={e => setStageByGroup(prev => ({ ...prev, [g.key]: e.target.value as 'ordered' | 'production' | 'shipped' }))}
                      className="text-sm border border-gray-200 rounded-lg px-2 py-1.5 text-gray-800 bg-white">
                      <option value="ordered">{t('New or already ordered', '新订单或已下单')}</option>
                      <option value="production">{t('Already in production', '已在生产')}</option>
                      <option value="shipped">{t('Already shipped', '已发货')}</option>
                    </select>
                  </label>
                  <button type="button" disabled={selected.length === 0 || savingGroup === g.key || !storeReady} onClick={() => createRun(g)}
                    className="text-sm font-bold px-4 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:bg-gray-200 disabled:text-gray-400">
                    {savingGroup === g.key ? t('Sending…', '提交中…') : (stageByGroup[g.key] || 'ordered') === 'ordered' ? t('Place order', '下单') : t('Log order', '记录订单')}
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
        </fieldset>
        </div>
        {status === 'ok' && (
          <p className="text-xs text-gray-400 mt-4">
            Priority = sold out or under 15 days of stock on a length that sells at least 5 a month, or anything starred. Same run = another length of the same product with 45 days or less.
            When a length is already requested or on order, the quantity shown is only the extra needed at today&apos;s pace. Quantities cover the chosen number of days at the chosen pace, less stock on hand and units already requested or on order, rounded up to the next 10.
            {zh && <span lang="zh-CN" className="block mt-1">优先 = 月销至少5件的规格已售罄或库存不足15天，或已加星标。同批生产 = 同一产品中库存45天或以下的其他规格。已申请或在途的规格，只显示按当前销售速度还需要的数量。数量 = 所选天数 × 销售速度 − 现有库存 − 已申请或在途数量，向上取整到10。</span>}
          </p>
        )}
      </section>
      )}

      <Lightbox zoom={zoom} caption={zoom && factoryNames[clean(zoom.name)] ? `${t('Factory name', '工厂名称')}: ${factoryNames[clean(zoom.name)]}` : undefined} onClose={() => setZoom(null)} />
    </div>
  );
}
