'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Shared by the team's Production Board and the factory's private page: the
// cards for an approved production run as it moves
//   Ready to start → In production → Shipped (→ Received, team only).

export type Stage = 'pending' | 'ordered' | 'production' | 'shipped';

export interface Line {
  id: string; product: string; variant: string; qty: number;
  orderedDate: string; orderedBy?: string; status: 'open' | 'received';
  receivedDate?: string; eta?: string; stage?: Stage; po?: string; stageDate?: string;
  estCompletion?: string; shipping?: string; approvedBy?: string; shipMethod?: string; shipCost?: string; origQty?: number;
}

export interface Run {
  id: string; product: string; lines: Line[]; stage: Stage; units: number;
  orderedDate: string; orderedBy?: string; approvedBy?: string;
  eta?: string; estCompletion?: string; shipping?: string; stageDate?: string; shipMethod?: string; shipCost?: string;
}

/** How a shipment travels, with the usual door-to-door days used to suggest an arrival date. */
export const SHIP_METHODS = [
  { key: 'fast_air', en: 'Fastest air', zh: '快速空运', days: 7 },
  { key: 'slow_air', en: 'Slow air', zh: '普通空运', days: 14 },
  { key: 'boat', en: 'By boat', zh: '海运', days: 40 },
] as const;

export interface RunPatch { stage?: Stage | 'received'; estCompletion?: string; shipping?: string; shipMethod?: string; shipCost?: string; eta?: string; /** New quantity per line id (e.g. rounded to full boxes). */ qtys?: Record<string, number>; /** Line ids already made on another order: closed so they are not made twice. */ doneIds?: string[]; /** Units shipping now per line id, when only part of the order ships. */ shipQtys?: Record<string, number>; /** New title for the whole order. */ product?: string }

// Hand-typed order names never byte-match Shopify's strings (curly quotes,
// hyphens, "Default Title") — compare on letters and digits only.
export const clean = (s: string) => s.toLowerCase().replace(/default title/g, '').replace(/[^a-z0-9]/g, '');
// New arrivals and samples carry their note inside the stored name
// ("[New 新品] Name · note"). Show the name as the title and the note under it.
export const splitNote = (product: string, zh = false): { title: string; note: string } => {
  const m = /^\[(New|Sample)(?: [^\]]*)?\]/.exec(product);
  // The tag is plain English; Chinese is added only when Chinese is switched on.
  const tag = !m ? '' : zh ? (m[1] === 'New' ? '[New 新品]' : '[Sample 样品]') : `[${m[1]}]`;
  const rest = m ? product.slice(m[0].length) : product;
  const i = rest.indexOf(' · ');
  return i < 0 ? { title: tag + rest, note: '' } : { title: tag + rest.slice(0, i), note: rest.slice(i + 3) };
};
/** True when every word of the query appears somewhere in the given fields — so "petite crown rose" finds "PETITE CROWN STRAP - Rose". */
export const wordMatch = (query: string, ...fields: string[]) => {
  const words = query.toLowerCase().split(/[^a-z0-9"']+/).map(w => w.replace(/[^a-z0-9]/g, '')).filter(Boolean);
  if (!words.length) return false;
  const hay = fields.join(' ').toLowerCase();
  return words.every(w => hay.includes(w));
};
export const todayPst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
export const plusDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); };
export const shortDate = (iso?: string) => iso ? new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
export const thumb = (url: string, w: number) => url ? `${url}${url.includes('?') ? '&' : '?'}width=${w}` : '';

/** A reference photo, video or link attached to a new arrival or sample. */
export interface RefFile { url: string; name: string; type: 'image' | 'video' | 'link' }

/** Reference files as a row of thumbnails: photos enlarge, videos and links open in a new tab. */
export function RefFiles({ files, onZoom, label, onRemove }: { files: RefFile[]; onZoom?: (z: { url: string; name: string }) => void; label?: string; onRemove?: (i: number) => void }) {
  if (!files.length) return null;
  return (
    <div className="mt-2">
      {label && <p className="text-xs font-semibold text-gray-600 mb-1">{label}</p>}
      <div className="flex flex-wrap gap-1.5">
        {files.map((f, i) => (
          <span key={f.url + i} className="relative">
            {f.type === 'image' ? (
              <button type="button" onClick={() => onZoom ? onZoom({ url: f.url, name: f.name || 'Reference photo' }) : window.open(f.url, '_blank', 'noopener')} aria-label={`Open photo ${f.name}`}
                className="block w-14 h-14 rounded-lg overflow-hidden border border-gray-200 bg-gray-50">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={f.url} alt="" loading="lazy" className="w-full h-full object-cover" />
              </button>
            ) : (
              <a href={f.url} target="_blank" rel="noreferrer" title={f.name}
                className="flex flex-col items-center justify-center w-14 h-14 rounded-lg border border-gray-200 bg-gray-800 text-white text-[10px] font-semibold leading-tight text-center">
                <span className="text-base leading-none">{f.type === 'video' ? '▶' : '🔗'}</span>{f.type === 'video' ? 'Video 视频' : 'Link 链接'}
              </a>
            )}
            {onRemove && <button type="button" onClick={() => onRemove(i)} aria-label={`Remove ${f.name || 'file'}`} className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-white border border-gray-300 text-gray-600 text-xs leading-none hover:text-red-600">×</button>}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Lines ordered together share a PO id; older lines group by product + order date. */
export function toRuns(lines: Line[]): Run[] {
  const m = new Map<string, Run>();
  for (const l of lines) {
    const stage = l.stage || 'ordered';
    const id = `${l.po || l.orderedDate}|${clean(l.product)}|${stage}`;
    let run = m.get(id);
    if (!run) {
      run = { id, product: l.product, lines: [], stage, units: 0, orderedDate: l.orderedDate, orderedBy: l.orderedBy, approvedBy: l.approvedBy, eta: l.eta, estCompletion: l.estCompletion, shipping: l.shipping, shipMethod: l.shipMethod, shipCost: l.shipCost, stageDate: l.stageDate };
      m.set(id, run);
    }
    run.lines.push(l); run.units += l.qty;
    if (!run.estCompletion && l.estCompletion) run.estCompletion = l.estCompletion;
    if (!run.shipping && l.shipping) run.shipping = l.shipping;
    if (!run.shipMethod && l.shipMethod) run.shipMethod = l.shipMethod;
    if (!run.shipCost && l.shipCost) run.shipCost = l.shipCost;
    if (!run.approvedBy && l.approvedBy) run.approvedBy = l.approvedBy;
    if (l.eta && (!run.eta || l.eta < run.eta)) run.eta = l.eta;
  }
  return Array.from(m.values());
}

/** A date the Chinese way, e.g. 12月8日. */
export const zhDate = (iso?: string) => { if (!iso) return ''; const [, m, d] = iso.split('-'); return `${Number(m)}月${Number(d)}日`; };

/** zh adds the Chinese wording after the English, for the factory's page. */
export function dueBadge(iso: string | undefined, word: string, none: string, zh?: { word: string; none: string }): { label: string; cls: string } {
  if (!iso) return { label: zh ? `${none} ${zh.none}` : none, cls: 'bg-gray-100 text-gray-500' };
  const d = Math.round((Date.parse(iso) - Date.parse(todayPst())) / 86400000);
  const z = (extra: string) => zh ? ` · ${zh.word}${zhDate(iso)}${extra}` : '';
  if (d < 0) return { label: `${word} ${shortDate(iso)} · ${-d}d late${z(`，逾期${-d}天`)}`, cls: 'bg-red-100 text-red-700' };
  if (d === 0) return { label: `${word} today${zh ? ` · ${zh.word}今天` : ''}`, cls: 'bg-green-100 text-green-700' };
  if (d <= 7) return { label: `${word} ${shortDate(iso)} · ${d}d${z(`，还有${d}天`)}`, cls: 'bg-green-100 text-green-700' };
  return { label: `${word} ${shortDate(iso)}${z('')}`, cls: 'bg-gray-100 text-gray-700' };
}

export function Photo({ url, name, size, onOpen }: { url: string; name: string; size: number; onOpen?: () => void }) {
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

export function Lightbox({ zoom, caption, onClose }: { zoom: { url: string; name: string } | null; caption?: string; onClose: () => void }) {
  if (!zoom || !zoom.url) return null;
  return (
    <div role="dialog" aria-modal="true" aria-label={zoom.name} onClick={onClose}
      className="fixed inset-0 z-50 bg-black/70 flex flex-col items-center justify-center p-4 cursor-zoom-out">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={thumb(zoom.url, 1200)} alt={zoom.name} className="max-w-full max-h-[80vh] rounded-2xl bg-white" />
      <p className="text-white font-bold mt-3 text-center">{zoom.name}{caption ? ` · ${caption}` : ''}</p>
    </div>
  );
}

/** A PO number people can say out loud: the last digits of the run id, or the order date. */
export const poNumber = (run: Run) => {
  const po = (run.lines.find(l => l.po)?.po || '').split('~')[0];
  const digits = po.replace(/\D/g, '');
  return digits ? `PO-${digits.slice(-6)}` : `PO-${run.orderedDate.replace(/-/g, '').slice(2)}`;
};

/**
 * The printed purchase orders: one block per order with a big photo, the
 * factory's name for the product, and a quantity table. Lives outside the app
 * (portal to <body>) so printing shows only this, never the dashboard chrome.
 */
function PrintSheet({ runs, brand, imageFor, factoryNames, onDone }: {
  runs: Run[]; brand?: string; imageFor: (product: string) => string; factoryNames: Record<string, string>; onDone: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    const imgs = Array.from(root.current?.querySelectorAll('img') || []);
    // Wait for the photos (2.5s at most) so they are on the paper.
    Promise.race([
      Promise.all(imgs.map(i => i.complete ? null : new Promise(r => { i.onload = r; i.onerror = r; }))),
      new Promise(r => setTimeout(r, 2500)),
    ]).then(() => { if (cancelled) return; window.print(); onDone(); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const cell = { border: '1px solid #999', padding: '6px 10px' } as const;
  return createPortal(
    <div ref={root} className="po-print-root">
      <style>{`
        .po-print-root { display: none; }
        @media print {
          body > *:not(.po-print-root) { display: none !important; }
          .po-print-root { display: block; color: #000; background: #fff; font-size: 12pt; }
          .po-sheet { break-inside: avoid; break-after: page; padding: 0; }
          .po-sheet:last-child { break-after: auto; }
          @page { margin: 14mm; }
        }
      `}</style>
      {runs.map(run => {
        const fname = factoryNames[clean(run.product)];
        const img = imageFor(run.product);
        return (
          <section key={run.id} className="po-sheet">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', borderBottom: '2px solid #000', paddingBottom: 6, marginBottom: 12 }}>
              <h1 style={{ fontSize: '18pt', fontWeight: 700 }}>{brand ? `${brand} ` : ''}Purchase Order <span lang="zh-CN">采购订单</span></h1>
              <p style={{ fontSize: '14pt', fontWeight: 700 }}>{poNumber(run)}</p>
            </div>
            <div style={{ display: 'flex', gap: 18, marginBottom: 14 }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {img && <img src={thumb(img, 600)} alt="" style={{ width: 190, height: 190, objectFit: 'cover', border: '1px solid #999', borderRadius: 6 }} />}
              <div style={{ flex: 1 }}>
                {fname && <p style={{ fontSize: '16pt', fontWeight: 700 }}>{fname}</p>}
                <p style={{ fontSize: fname ? '12pt' : '16pt', fontWeight: fname ? 400 : 700 }}>{splitNote(run.product).title}</p>
                {splitNote(run.product).note && <p style={{ fontSize: '10pt', marginTop: 4 }}>Note: {splitNote(run.product).note}</p>}
                <table style={{ marginTop: 10, fontSize: '11pt' }}>
                  <tbody>
                    <tr><td style={{ paddingRight: 14 }}>Order date <span lang="zh-CN">下单日期</span></td><td><b>{shortDate(run.orderedDate)} ({zhDate(run.orderedDate)})</b></td></tr>
                    {run.eta && run.stage !== 'shipped' && <tr><td style={{ paddingRight: 14 }}>Needed by <span lang="zh-CN">交货期限</span></td><td><b>{shortDate(run.eta)} ({zhDate(run.eta)})</b></td></tr>}
                    <tr><td style={{ paddingRight: 14 }}>Finish date <span lang="zh-CN">完成日期</span></td><td>{run.estCompletion ? <b>{shortDate(run.estCompletion)} ({zhDate(run.estCompletion)})</b> : '________________'}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13pt' }}>
              <thead>
                <tr>
                  <th style={{ ...cell, textAlign: 'left' }}>Size / length <span lang="zh-CN">规格</span></th>
                  <th style={{ ...cell, textAlign: 'right', width: '30%' }}>Quantity <span lang="zh-CN">数量</span></th>
                </tr>
              </thead>
              <tbody>
                {run.lines.map(l => (
                  <tr key={l.id}><td style={cell}>{l.variant || 'One size 均码'}</td><td style={{ ...cell, textAlign: 'right', fontWeight: 700 }}>{l.qty.toLocaleString()}</td></tr>
                ))}
                <tr><td style={{ ...cell, fontWeight: 700 }}>Total <span lang="zh-CN">合计</span></td><td style={{ ...cell, textAlign: 'right', fontWeight: 700 }}>{run.units.toLocaleString()}</td></tr>
              </tbody>
            </table>
            <p style={{ marginTop: 18, fontSize: '11pt' }}>Notes <span lang="zh-CN">备注</span>:</p>
            <div style={{ borderBottom: '1px solid #999', height: 28 }} />
            <div style={{ borderBottom: '1px solid #999', height: 28 }} />
          </section>
        );
      })}
    </div>,
    document.body,
  );
}

const STAGE_META: Record<'ordered' | 'production' | 'shipped', { title: string; hint: string; tone: string; head: string; empty: string; zh: { title: string; hint: string; empty: string } }> = {
  ordered:    { title: 'Ready to start',  hint: 'Ordered. Waiting for the factory to begin.',           tone: 'border-amber-200 bg-amber-50',   head: 'text-amber-900',  empty: 'No orders waiting to start.',
                zh: { title: '待开工', hint: '已下单，等待工厂开始生产。', empty: '没有待开工的订单。' } },
  production: { title: 'In production',   hint: 'Being made now. Keep the completion date up to date.',  tone: 'border-violet-200 bg-violet-50', head: 'text-violet-900', empty: 'Nothing in production.',
                zh: { title: '生产中', hint: '正在生产，请及时更新完成日期。', empty: '没有生产中的订单。' } },
  shipped:    { title: 'Shipped',         hint: 'Finished and on its way.',                              tone: 'border-sky-200 bg-sky-50',       head: 'text-sky-900',    empty: 'Nothing in transit.',
                zh: { title: '已发货', hint: '已完成，运输途中。', empty: '没有运输中的订单。' } },
};

interface StagesProps {
  runs: Run[];
  show: Array<'ordered' | 'production' | 'shipped'>;
  mode: 'team' | 'factory';
  imageFor: (product: string) => string;
  /** Reference photos / videos attached to a new arrival or sample. */
  filesFor?: (product: string) => RefFile[];
  /** Upload photos or videos to a product's order card. Returns an error message, or '' when saved. */
  onAddFiles?: (product: string, files: File[], progress: (note: string) => void) => Promise<string>;
  onRemoveFile?: (product: string, index: number) => void;
  /** Factory queue priority, most urgent first (run ids). Runs not listed come after, oldest first. */
  order?: string[];
  /** Given: the queue can be re-ordered by dragging or with the arrows. */
  onReorder?: (ids: string[]) => void;
  factoryNames: Record<string, string>;
  onUpdate: (ids: string[], patch: RunPatch) => void | Promise<void>;
  onRemove?: (ids: string[], name: string) => void;
  onZoom: (z: { url: string; name: string }) => void;
  brand?: string;
  /** Team board only: a warning for a line whose stock will run out before the order arrives. */
  lineNote?: (l: Line) => string;
  /** Team board with the Chinese option on: show Chinese beside the English, as the factory page does. */
  bilingual?: boolean;
  /** Team board: false hides Back to approval (only planners may send an order back). */
  canPlan?: boolean;
}

export function RunStages({ runs, show, mode, imageFor, filesFor, onAddFiles, onRemoveFile, order, onReorder, factoryNames, onUpdate, onRemove, onZoom, brand, lineNote, bilingual, canPlan = true }: StagesProps) {
  // Which card has its "start" / "ship" form open, and the form's values.
  const [form, setForm] = useState<{ id: string; kind: 'start' | 'ship' | 'qty' | 'title' } | null>(null);
  const [titleDraft, setTitleDraft] = useState({ title: '', note: '' });
  const [newQty, setNewQty] = useState<Record<string, number>>({});
  const [doneNow, setDoneNow] = useState<Record<string, boolean>>({});
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [upNote, setUpNote] = useState<{ id: string; text: string; bad?: boolean } | null>(null);
  const [method, setMethod] = useState('');
  const [cost, setCost] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  // Units going out in this shipment, per line id (ship form on an order in production).
  const [shipNow, setShipNow] = useState<Record<string, number>>({});
  // Orders being sent to the printer (null = none).
  const [printing, setPrinting] = useState<Run[] | null>(null);

  function copyRun(run: Run) {
    const fname = factoryNames[clean(run.product)];
    const text = [
      `${brand ? brand + ' ' : ''}order — ${shortDate(run.orderedDate)}`,
      fname ? `${fname} (${splitNote(run.product, zh).title})` : splitNote(run.product, zh).title,
      ...(splitNote(run.product, zh).note ? [`Note: ${splitNote(run.product, zh).note}`] : []),
      ...run.lines.map(l => `  ${l.variant || 'One size'}: ${l.qty}`),
      `Total: ${run.units} units`,
    ].join('\n');
    try { navigator.clipboard.writeText(text); setCopied(run.id); setTimeout(() => setCopied(null), 2000); } catch { /* clipboard blocked */ }
  }

  // The factory's page is bilingual: Chinese beside (or under) every English label.
  const zh = bilingual ?? mode === 'factory';
  const t = (en: string, cn: string) => zh ? `${en} ${cn}` : en;
  const dt = (iso?: string) => zh && iso ? `${shortDate(iso)} (${zhDate(iso)})` : shortDate(iso);

  const cols = show.length >= 3 ? 'lg:grid-cols-3' : show.length === 2 ? 'lg:grid-cols-2' : '';
  return (
    <div className={`grid grid-cols-1 ${cols} gap-3 items-start`}>
      {printing && <PrintSheet runs={printing} brand={brand} imageFor={imageFor} factoryNames={factoryNames} onDone={() => setPrinting(null)} />}
      {show.map(stage => {
        const meta = STAGE_META[stage];
        const col = runs.filter(r => r.stage === stage).sort((a, b) =>
          ((stage === 'shipped' ? a.eta : stage === 'production' ? a.estCompletion : a.orderedDate) || '9999')
            .localeCompare((stage === 'shipped' ? b.eta : stage === 'production' ? b.estCompletion : b.orderedDate) || '9999'));
        // The factory queue runs in the priority order the planners set.
        const ranked = stage === 'ordered' && order !== undefined;
        if (ranked) { const at = (r: Run) => { const i = order!.indexOf(r.id); return i < 0 ? 1e9 : i; }; col.sort((a, b) => at(a) - at(b)); }
        // 2027 launch collections work one collection at a time (per Angie,
        // Dec 14 2026): orders tagged [Edge...], [Sandstone], [...Rose...],
        // [Aqua] sit together after the regular restocks, in that priority.
        if (stage === 'ordered') {
          const collRank = (r: Run) => {
            const m = /\]\s*\[([^\]]+)\]/.exec(r.product);
            if (!m) return 0; // regular restocks keep their place at the front
            const c = m[1].toLowerCase();
            if (c.includes('edge')) return 1;
            if (c.includes('sandstone')) return 2;
            if (c.includes('rose') || c.includes('cherry')) return 3;
            if (c.includes('aqua')) return 4;
            return 5;
          };
          const idx = new Map(col.map((r, i) => [r.id, i]));
          col.sort((a, b) => collRank(a) - collRank(b) || (idx.get(a.id)! - idx.get(b.id)!));
        }
        // In the queue, a second order for a product sits right under the first, so
        // the factory sees everything asked for that product in one place.
        const sameCount = new Map<string, number>(); const sameUnits = new Map<string, number>();
        if (stage === 'ordered') {
          for (const r of col) { const k = clean(r.product); sameCount.set(k, (sameCount.get(k) || 0) + 1); sameUnits.set(k, (sameUnits.get(k) || 0) + r.units); }
          const grouped: Run[] = []; const placed = new Set<string>();
          for (const r of col) { if (placed.has(r.id)) continue; for (const x of col) if (clean(x.product) === clean(r.product) && !placed.has(x.id)) { grouped.push(x); placed.add(x.id); } }
          col.splice(0, col.length, ...grouped);
        }
        const canSort = ranked && !!onReorder && col.length > 1;
        const move = (id: string, to: number) => {
          const list = col.map(r => r.id); const from = list.indexOf(id);
          if (from < 0 || to < 0 || to >= list.length || to === from) return;
          list.splice(to, 0, list.splice(from, 1)[0]); onReorder?.(list);
        };
        return (
          <div key={stage} className={`rounded-2xl border ${meta.tone} p-3`}>
            <div className="flex items-center gap-2 mb-0.5">
              <h3 className={`text-base font-bold ${meta.head}`}>{meta.title}{zh && <span lang="zh-CN" className="ml-2">{meta.zh.title}</span>}</h3>
              {col.length > 0 && (
                <button type="button" onClick={() => setPrinting(col)}
                  className="ml-auto whitespace-nowrap text-xs font-semibold px-2.5 py-1 rounded-lg bg-white border border-gray-300 text-gray-700 hover:bg-gray-50">
                  {zh ? (col.length === 1 ? 'Print 打印' : 'Print all 全部打印') : col.length === 1 ? 'Print PO' : `Print all ${col.length} POs`}
                </button>
              )}
              <span className={`${col.length > 0 ? '' : 'ml-auto '}text-xs font-bold bg-white/80 rounded-full px-2 py-0.5 text-gray-700`}>{col.length}</span>
            </div>
            <p className="text-xs text-gray-600 mb-2.5">{meta.hint}{zh && <span lang="zh-CN" className="block">{meta.zh.hint}</span>}</p>
            {col.length === 0 && <p className="text-sm text-gray-500 py-4 text-center">{meta.empty}{zh && <span lang="zh-CN" className="block">{meta.zh.empty}</span>}</p>}
            {/* As many columns as fit, each card right under the one above it: no holes beside a tall card. */}
            <div className="gap-2.5 -mb-2.5" style={{ columnWidth: 300 }}>
              {col.map((run, pos) => {
                const ids = run.lines.map(l => l.id);
                const fname = factoryNames[clean(run.product)];
                const img = imageFor(run.product);
                const open = form?.id === run.id ? form.kind : null;
                const done = dueBadge(run.estCompletion, 'Done by', 'No completion date', zh ? { word: '完成日期 ', none: '未填完成日期' } : undefined);
                const arrive = dueBadge(run.eta, 'Arrives', 'No arrival date', zh ? { word: '预计到货 ', none: '未填到货日期' } : undefined);
                return (
                  <div key={run.id} className={`bg-white rounded-xl border p-3 shadow-sm mb-2.5 break-inside-avoid ${over === run.id && drag && drag !== run.id ? 'border-violet-500 ring-2 ring-violet-300' : 'border-gray-200'} ${drag === run.id ? 'opacity-50' : ''}`}
                    draggable={canSort} onDragStart={canSort ? e => { setDrag(run.id); e.dataTransfer.effectAllowed = 'move'; } : undefined}
                    onDragOver={canSort && drag ? e => { e.preventDefault(); setOver(run.id); } : undefined}
                    onDrop={canSort && drag ? e => { e.preventDefault(); move(drag, pos); setDrag(null); setOver(null); } : undefined}
                    onDragEnd={canSort ? () => { setDrag(null); setOver(null); } : undefined}>
                    {ranked && (
                      <div className="flex items-center gap-1.5 mb-2">
                        <span className={`text-xs font-bold rounded-full px-2 py-0.5 ${pos === 0 ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-700'}`}>{t(`Priority ${pos + 1}`, `优先级 ${pos + 1}`)}</span>
                        {canSort && (
                          <>
                            <span className="text-xs text-gray-400 hidden sm:inline cursor-grab select-none" aria-hidden="true">⠿ {t('drag to reorder', '拖动排序')}</span>
                            <span className="ml-auto flex gap-1">
                              <button type="button" disabled={pos === 0} onClick={() => move(run.id, 0)} aria-label={`Move ${run.product} to the top`} title="Move to top" className="w-8 h-8 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 disabled:opacity-30">⤒</button>
                              <button type="button" disabled={pos === 0} onClick={() => move(run.id, pos - 1)} aria-label={`Move ${run.product} up`} title="Move up" className="w-8 h-8 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 disabled:opacity-30">↑</button>
                              <button type="button" disabled={pos === col.length - 1} onClick={() => move(run.id, pos + 1)} aria-label={`Move ${run.product} down`} title="Move down" className="w-8 h-8 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 disabled:opacity-30">↓</button>
                            </span>
                          </>
                        )}
                      </div>
                    )}
                    {stage === 'ordered' && (sameCount.get(clean(run.product)) || 0) > 1 && (() => {
                      const k = clean(run.product); const first = col.findIndex(r => clean(r.product) === k) === pos;
                      return (
                        <p className="mb-2 text-xs font-semibold rounded-lg px-2 py-1 bg-sky-50 border border-sky-200 text-sky-900">
                          {first
                            ? t(`${sameCount.get(k)} orders for this product · ${(sameUnits.get(k) || 0).toLocaleString()} units in all. More was added below.`, `此产品共有 ${sameCount.get(k)} 个订单，合计 ${(sameUnits.get(k) || 0).toLocaleString()} 件，追加订单见下方。`)
                            : t(`Added order · ${dt(run.orderedDate)} · on top of the order above`, `追加订单 · ${dt(run.orderedDate)} · 在上方订单之外另加`)}
                        </p>
                      );
                    })()}
                    <div className="flex gap-3">
                      <Photo url={img} name={run.product} size={72} onOpen={() => onZoom({ url: img, name: run.product })} />
                      <div className="min-w-0 flex-1">
                        {fname && <p className="text-base font-bold text-amber-900 leading-snug break-words">{fname}</p>}
                        <p className={`${fname ? 'text-xs text-gray-500' : 'text-base font-bold text-gray-900'} leading-snug break-words`}>{splitNote(run.product, zh).title}</p>
                        {splitNote(run.product, zh).note && <p className="text-xs text-gray-600 mt-1 break-words">{t('Note:', '备注：')} {splitNote(run.product, zh).note}</p>}
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {run.lines.map(l => (
                            <span key={l.id} className="text-sm bg-gray-100 text-gray-800 rounded-md px-1.5 py-0.5">
                              {l.variant ? `${l.variant} ` : ''}<b>×{l.qty.toLocaleString()}</b>
                              {l.origQty && l.origQty !== l.qty ? <span className="text-xs text-amber-800"> ({t(`ordered ${l.origQty.toLocaleString()}`, `原订 ${l.origQty.toLocaleString()}`)})</span> : null}
                            </span>
                          ))}
                        </div>
                        <p className="text-xs text-gray-500 mt-1"><b className="text-gray-700">{run.units.toLocaleString()} units</b> total{zh && <span lang="zh-CN"> · 共 {run.units.toLocaleString()} 件</span>}</p>
                      </div>
                    </div>
                    {filesFor && <RefFiles files={filesFor(run.product)} onZoom={onZoom} label={t('Reference photos and videos', '参考图片和视频')}
                      onRemove={onRemoveFile ? i => { if (window.confirm('Remove this photo or video from the order?')) onRemoveFile(run.product, i); } : undefined} />}
                    {onAddFiles && (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <label className={`text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-dashed border-gray-300 text-gray-600 hover:bg-gray-50 cursor-pointer focus-within:ring-2 focus-within:ring-violet-500 ${upNote?.id === run.id && !upNote.bad ? 'opacity-60 pointer-events-none' : ''}`}>
                          + {t('Add photo or video', '添加图片或视频')}
                          <input type="file" accept="image/*,video/*" multiple className="sr-only"
                            onChange={async e => {
                              const picked = Array.from(e.target.files || []); e.target.value = '';
                              if (!picked.length) return;
                              setUpNote({ id: run.id, text: 'Uploading…' });
                              const err = await onAddFiles(run.product, picked, text => setUpNote({ id: run.id, text }));
                              setUpNote(err ? { id: run.id, text: err, bad: true } : null);
                            }} />
                        </label>
                        {upNote?.id === run.id && <span role="status" className={`text-xs ${upNote.bad ? 'text-red-700 font-semibold' : 'text-gray-600'}`}>{upNote.text}</span>}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2.5 text-xs text-gray-500">
                      {stage === 'ordered' && (
                        <span>{t('Ordered', '已下单')}{(run.approvedBy || run.orderedBy) && mode === 'team' ? ` by ${run.approvedBy || run.orderedBy}` : ''}{run.stageDate ? ` ${dt(run.stageDate)}` : ''}{run.eta ? ` · ${t('needed by', '交货期限')} ${dt(run.eta)}` : ''}</span>
                      )}
                      {stage === 'production' && (
                        <>
                          <span className={`font-semibold rounded-full px-2 py-0.5 ${done.cls}`}>{done.label}</span>
                          <label className="flex items-center gap-1">
                            {t('Change', '修改')}
                            <input type="date" value={run.estCompletion || ''} onChange={e => onUpdate(ids, { estCompletion: e.target.value })}
                              aria-label={`Estimated completion for ${run.product}`}
                              className="border border-gray-200 rounded-md px-1.5 py-1 text-xs text-gray-800" />
                          </label>
                          {run.stageDate && <span>{t('Started', '开工')} {dt(run.stageDate)}</span>}
                        </>
                      )}
                      {stage === 'shipped' && (
                        <>
                          <span className={`font-semibold rounded-full px-2 py-0.5 ${arrive.cls}`}>{arrive.label}</span>
                          {run.stageDate && <span>{t('Shipped', '发货')} {dt(run.stageDate)}</span>}
                          {run.shipMethod && SHIP_METHODS.some(m => m.key === run.shipMethod) && <span className="font-semibold rounded-full px-2 py-0.5 bg-white border border-sky-200 text-sky-900">{SHIP_METHODS.filter(m => m.key === run.shipMethod).map(m => t(m.en, m.zh))[0]}</span>}
                          {run.shipCost && <span className="text-gray-700">{t('Shipping cost', '运费')}: <b>${Number(run.shipCost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>}
                          {run.shipping && <span className="w-full text-gray-700 break-words">{t('Shipping', '物流')}: <b>{run.shipping}</b></span>}
                        </>
                      )}
                    </div>

                    {(() => {
                      const notes = lineNote ? run.lines.map(l => lineNote(l)).filter(Boolean) : [];
                      return notes.length > 0 && (
                        <div className="mt-2 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5 space-y-0.5">
                          {notes.map(n => <p key={n}>{n}</p>)}
                        </div>
                      );
                    })()}

                    {open === 'start' && (
                      <form onSubmit={e => { e.preventDefault(); onUpdate(ids, { stage: 'production', estCompletion: date }); setForm(null); }}
                        className="mt-2.5 p-2.5 rounded-lg bg-violet-50 border border-violet-200 flex flex-wrap items-end gap-2">
                        <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                          {t('When will it be finished?', '预计什么时候完成？')}
                          <input type="date" required value={date} onChange={e => setDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                        </label>
                        <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Start', '开始')}</button>
                        <button type="button" onClick={() => setForm(null)} className="text-sm px-2 py-2 text-gray-500">{t('Cancel', '取消')}</button>
                      </form>
                    )}
                    {open === 'ship' && (
                      <form onSubmit={e => {
                          e.preventDefault();
                          const part = stage === 'production' && run.lines.some(l => (shipNow[l.id] ?? l.qty) < l.qty);
                          if (part && !run.lines.some(l => (shipNow[l.id] ?? l.qty) > 0)) return;
                          onUpdate(ids, { stage: 'shipped', shipping: note, shipMethod: method, shipCost: cost, eta: date, ...(part ? { shipQtys: Object.fromEntries(run.lines.map(l => [l.id, shipNow[l.id] ?? l.qty])) } : {}) });
                          setForm(null);
                        }}
                        className="mt-2.5 p-2.5 rounded-lg bg-sky-50 border border-sky-200 flex flex-col gap-2">
                        {stage === 'production' && (
                          <fieldset className="flex flex-col gap-1.5">
                            <legend className="text-xs font-semibold text-gray-700 mb-1">{t('Quantity shipping now', '本次发货数量')}</legend>
                            {run.lines.map(l => (
                              <label key={l.id} className="flex items-center gap-2 text-sm text-gray-800">
                                <span className="flex-1 min-w-0 break-words">{l.variant || t('One size', '均码')}</span>
                                <input type="number" inputMode="numeric" min={0} max={l.qty} value={shipNow[l.id] ?? l.qty}
                                  onChange={e => setShipNow(prev => ({ ...prev, [l.id]: Math.max(0, Math.min(l.qty, Math.round(Number(e.target.value) || 0))) }))}
                                  className="w-20 border border-gray-300 rounded-md px-2 py-1.5 text-sm text-right" />
                                <span className="text-xs text-gray-500 whitespace-nowrap">/ {l.qty.toLocaleString()}</span>
                              </label>
                            ))}
                            {run.lines.some(l => (shipNow[l.id] ?? l.qty) < l.qty) && (
                              <p className="text-xs text-gray-600">
                                {t(`${run.lines.reduce((s2, l) => s2 + l.qty - (shipNow[l.id] ?? l.qty), 0).toLocaleString()} units stay in production for a later shipment.`,
                                  `其余 ${run.lines.reduce((s2, l) => s2 + l.qty - (shipNow[l.id] ?? l.qty), 0).toLocaleString()} 件留在生产中，下次发货。`)}
                              </p>
                            )}
                          </fieldset>
                        )}
                        <fieldset>
                          <legend className="text-xs font-semibold text-gray-700 mb-1">{t('How is it shipping?', '运输方式')}</legend>
                          <div className="flex flex-wrap gap-1.5">
                            {SHIP_METHODS.map(m => (
                              <button key={m.key} type="button" aria-pressed={method === m.key}
                                onClick={() => { setMethod(method === m.key ? '' : m.key); if (method !== m.key) setDate(plusDays(m.days)); }}
                                className={`text-sm font-semibold px-3 py-2 rounded-lg border ${method === m.key ? 'bg-sky-700 border-sky-700 text-white' : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                                {t(m.en, m.zh)} <span className={`font-normal text-xs ${method === m.key ? 'text-sky-100' : 'text-gray-500'}`}>{t(`about ${m.days} days`, `约${m.days}天`)}</span>
                              </button>
                            ))}
                          </div>
                        </fieldset>
                        <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                          {t('Total shipping price (USD)', '运费总额（美元）')}
                          <input type="number" inputMode="decimal" min={0} step="0.01" value={cost} onChange={e => setCost(e.target.value)} placeholder="0.00" className="w-40 border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                        </label>
                        <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                          {t('Carrier and tracking number', '物流公司和运单号')}
                          <input type="text" value={note} onChange={e => setNote(e.target.value)} placeholder={t('DHL 1234567890, 4 boxes', '4箱')} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                        </label>
                        <div className="flex flex-wrap items-end gap-2">
                          <label className="text-xs font-semibold text-gray-700 flex flex-col gap-1">
                            {t('Expected arrival', '预计到货日期')}
                            <input type="date" value={date} onChange={e => setDate(e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
                          </label>
                          <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Mark shipped', '标记为已发货')}</button>
                          <button type="button" onClick={() => setForm(null)} className="text-sm px-2 py-2 text-gray-500">{t('Cancel', '取消')}</button>
                        </div>
                      </form>
                    )}

                    {open === 'qty' && (
                      <form onSubmit={e => {
                          e.preventDefault();
                          const doneIds = run.lines.filter(l => doneNow[l.id]).map(l => l.id);
                          const changed = Object.fromEntries(run.lines.filter(l => !doneNow[l.id] && newQty[l.id] > 0 && newQty[l.id] !== l.qty).map(l => [l.id, newQty[l.id]]));
                          if (doneIds.length && !window.confirm(zh ? 'Take the ticked sizes off this order because they were already shipped? 确认将勾选的规格从此订单中移除（已发货）？' : 'Take the ticked sizes off this order because they were already shipped?')) return;
                          if (Object.keys(changed).length || doneIds.length) onUpdate(ids, { ...(Object.keys(changed).length ? { qtys: changed } : {}), ...(doneIds.length ? { doneIds } : {}) });
                          setForm(null);
                        }}
                        className="mt-2.5 p-2.5 rounded-lg bg-amber-50 border border-amber-200 flex flex-col gap-2">
                        <p className="text-xs font-semibold text-gray-700">{t('Change quantities, for example to full boxes. Tick "Already shipped" for a size that already shipped on another order, so it is not made twice.', '修改数量，例如按整箱调整。如果某规格已在其他订单中发货，请勾选“已发货”，避免重复生产。')}</p>
                        {run.lines.map(l => (
                          <div key={l.id} className="flex flex-wrap items-center gap-2 text-sm text-gray-800">
                            <span className={`flex-1 min-w-[6rem] break-words ${doneNow[l.id] ? 'line-through text-gray-400' : ''}`}>{l.variant || t('One size', '均码')}</span>
                            <input type="number" inputMode="numeric" min={1} disabled={!!doneNow[l.id]} aria-label={`Quantity for ${l.variant || 'this order'}`} value={newQty[l.id] ?? l.qty}
                              onChange={e => setNewQty(prev => ({ ...prev, [l.id]: Math.max(0, Math.round(Number(e.target.value) || 0)) }))}
                              className="w-24 border border-gray-300 rounded-md px-2 py-1.5 text-sm text-right disabled:bg-gray-100 disabled:text-gray-400" />
                            <span className="text-xs text-gray-500 whitespace-nowrap">{t(`ordered ${(l.origQty || l.qty).toLocaleString()}`, `原订 ${(l.origQty || l.qty).toLocaleString()}`)}</span>
                            <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-700 whitespace-nowrap">
                              <input type="checkbox" checked={!!doneNow[l.id]} onChange={e => setDoneNow(prev => ({ ...prev, [l.id]: e.target.checked }))} className="w-4 h-4" />
                              {t('Already shipped', '已发货')}
                            </label>
                          </div>
                        ))}
                        <div className="flex items-center gap-2">
                          <button type="submit" className="text-sm font-bold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Save', '保存')}</button>
                          <button type="button" onClick={() => setForm(null)} className="text-sm px-2 py-2 text-gray-500">{t('Cancel', '取消')}</button>
                        </div>
                      </form>
                    )}

                    {!open && (stage === 'ordered' || stage === 'production') && (mode === 'factory' || canPlan) && (
                      <button type="button" onClick={() => { setForm({ id: run.id, kind: 'qty' }); setNewQty({}); setDoneNow({}); }}
                        className="mt-2 text-xs font-semibold text-violet-700 hover:text-violet-900 underline">{t('Change quantities or mark a size already shipped', '修改数量或标记已发货')}</button>
                    )}

                    {open === 'title' && (
                      <form onSubmit={e => {
                          e.preventDefault();
                          const title = titleDraft.title.trim(); const note = titleDraft.note.trim();
                          if (!title) return;
                          const next = note ? `${title} · ${note}` : title;
                          if (next !== run.product) onUpdate(ids, { product: next });
                          setForm(null);
                        }}
                        className="mt-2.5 p-2.5 rounded-lg bg-amber-50 border border-amber-200 flex flex-col gap-2">
                        <label className="text-xs font-semibold text-gray-700">Title
                          <input type="text" value={titleDraft.title} maxLength={200} onChange={e => setTitleDraft(d => ({ ...d, title: e.target.value }))}
                            className="mt-1 w-full rounded-lg border border-gray-300 px-2.5 py-2 text-sm font-normal text-gray-900" />
                        </label>
                        <label className="text-xs font-semibold text-gray-700">Note (optional, shown under the title)
                          <textarea value={titleDraft.note} maxLength={280} rows={2} onChange={e => setTitleDraft(d => ({ ...d, note: e.target.value }))}
                            className="mt-1 w-full rounded-lg border border-gray-300 px-2.5 py-2 text-sm font-normal text-gray-900" />
                        </label>
                        <div className="flex gap-2">
                          <button type="submit" disabled={!titleDraft.title.trim()} className="text-sm font-semibold px-3 py-2 rounded-lg bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50">Save</button>
                          <button type="button" onClick={() => setForm(null)} className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50">Cancel</button>
                        </div>
                      </form>
                    )}

                    {!open && mode === 'team' && canPlan && (
                      <button type="button" onClick={() => { const s = splitNote(run.product); setTitleDraft({ title: s.title, note: s.note }); setForm({ id: run.id, kind: 'title' }); }}
                        className="mt-2 mr-3 text-xs font-semibold text-violet-700 hover:text-violet-900 underline">Edit title or note</button>
                    )}

                    {!open && (
                      <div className="flex items-center gap-2 mt-2.5">
                        {stage === 'ordered' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'start' }); setDate(run.estCompletion || plusDays(21)); }}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Start production', '开始生产')}</button>
                        )}
                        {stage === 'production' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'ship' }); setDate(plusDays(7)); setNote(run.shipping || ''); setMethod(run.shipMethod || ''); setCost(run.shipCost || ''); setShipNow({}); }}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Finished — mark shipped', '已完成，标记发货')}</button>
                        )}
                        {stage === 'shipped' && mode === 'team' && (
                          <button type="button" onClick={async () => {
                            // Shipped short of what was ordered? Offer to put the
                            // shortfall back in the factory queue as its own line,
                            // so the owed units are never lost when this closes.
                            const short = run.lines
                              .filter(l => (l.origQty || 0) > l.qty)
                              .map(l => ({ product: run.product, variant: l.variant, qty: (l.origQty as number) - l.qty }));
                            if (short.length > 0) {
                              const what = short.map(s => `${s.qty}${s.variant ? ` × ${s.variant}` : ''}`).join(', ');
                              if (window.confirm(`This shipment was short of the original order: ${what} still owed by the factory.\n\nPut the missing units back into the factory queue as a new order?\n\nOK = receive AND reorder the shortfall · Cancel = just receive`)) {
                                await fetch('/api/reorders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lines: short }) }).catch(() => {});
                              }
                            }
                            onUpdate(ids, { stage: 'received' });
                          }}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Received', '已收货')}</button>
                        )}
                        {stage === 'shipped' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'ship' }); setDate(run.eta || plusDays(7)); setNote(run.shipping || ''); setMethod(run.shipMethod || ''); setCost(run.shipCost || ''); }}
                            className={`text-sm font-semibold px-3 py-2.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 ${mode === 'factory' ? 'flex-1' : ''}`}>{t('Update shipping', '更新物流信息')}</button>
                        )}
                        {stage !== 'ordered' && (
                          <button type="button" onClick={() => onUpdate(ids, { stage: stage === 'shipped' ? 'production' : 'ordered' })}
                            title={t('Move back one step', '退回上一步')} aria-label={t('Move back one step', '退回上一步')}
                            className="text-sm font-semibold px-3 py-2.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">←</button>
                        )}
                      </div>
                    )}

                    {mode === 'factory' && (
                      <div className="mt-2 text-xs">
                        <button type="button" onClick={() => setPrinting([run])} className="font-semibold text-gray-500 hover:text-gray-800">{poNumber(run)} · {t('Print', '打印')}</button>
                      </div>
                    )}
                    {mode === 'team' && (
                      <div className="flex items-center gap-3 mt-2 text-xs">
                        <button type="button" onClick={() => setPrinting([run])} className="font-semibold text-gray-500 hover:text-gray-800">{t('Print PO', '打印订单')}</button>
                        <button type="button" onClick={() => copyRun(run)} className="font-semibold text-gray-500 hover:text-gray-800">{copied === run.id ? t('Copied', '已复制') : t('Copy as text', '复制文本')}</button>
                        {onRemove && (stage !== 'ordered' || canPlan) && <button type="button" onClick={() => onRemove(ids, run.product)} className="ml-auto text-gray-400 hover:text-red-600">{stage === 'ordered' ? t('Cancel order', '取消订单') : t('Remove', '删除')}</button>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
