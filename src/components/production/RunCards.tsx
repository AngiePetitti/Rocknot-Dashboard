'use client';

import { useState } from 'react';

// Shared by the team's Production Board and the factory's private page: the
// cards for an approved production run as it moves
//   Ready to start → In production → Shipped (→ Received, team only).

export type Stage = 'pending' | 'ordered' | 'production' | 'shipped';

export interface Line {
  id: string; product: string; variant: string; qty: number;
  orderedDate: string; orderedBy?: string; status: 'open' | 'received';
  receivedDate?: string; eta?: string; stage?: Stage; po?: string; stageDate?: string;
  estCompletion?: string; shipping?: string; approvedBy?: string;
}

export interface Run {
  id: string; product: string; lines: Line[]; stage: Stage; units: number;
  orderedDate: string; orderedBy?: string; approvedBy?: string;
  eta?: string; estCompletion?: string; shipping?: string; stageDate?: string;
}

export interface RunPatch { stage?: Stage | 'received'; estCompletion?: string; shipping?: string; eta?: string }

// Hand-typed order names never byte-match Shopify's strings (curly quotes,
// hyphens, "Default Title") — compare on letters and digits only.
export const clean = (s: string) => s.toLowerCase().replace(/default title/g, '').replace(/[^a-z0-9]/g, '');
export const todayPst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
export const plusDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); };
export const shortDate = (iso?: string) => iso ? new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
export const thumb = (url: string, w: number) => url ? `${url}${url.includes('?') ? '&' : '?'}width=${w}` : '';

/** Lines ordered together share a PO id; older lines group by product + order date. */
export function toRuns(lines: Line[]): Run[] {
  const m = new Map<string, Run>();
  for (const l of lines) {
    const stage = l.stage || 'ordered';
    const id = `${l.po || l.orderedDate}|${clean(l.product)}|${stage}`;
    let run = m.get(id);
    if (!run) {
      run = { id, product: l.product, lines: [], stage, units: 0, orderedDate: l.orderedDate, orderedBy: l.orderedBy, approvedBy: l.approvedBy, eta: l.eta, estCompletion: l.estCompletion, shipping: l.shipping, stageDate: l.stageDate };
      m.set(id, run);
    }
    run.lines.push(l); run.units += l.qty;
    if (!run.estCompletion && l.estCompletion) run.estCompletion = l.estCompletion;
    if (!run.shipping && l.shipping) run.shipping = l.shipping;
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

const STAGE_META: Record<'ordered' | 'production' | 'shipped', { title: string; hint: string; tone: string; head: string; empty: string; zh: { title: string; hint: string; empty: string } }> = {
  ordered:    { title: 'Ready to start',  hint: 'Approved. Waiting for the factory to begin.',           tone: 'border-amber-200 bg-amber-50',   head: 'text-amber-900',  empty: 'No approved orders waiting to start.',
                zh: { title: '待开工', hint: '已批准，等待工厂开始生产。', empty: '没有待开工的订单。' } },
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
  factoryNames: Record<string, string>;
  onUpdate: (ids: string[], patch: RunPatch) => void | Promise<void>;
  onRemove?: (ids: string[], name: string) => void;
  onZoom: (z: { url: string; name: string }) => void;
  brand?: string;
  /** Team board only: a warning for a line whose stock will run out before the order arrives. */
  lineNote?: (l: Line) => string;
}

export function RunStages({ runs, show, mode, imageFor, factoryNames, onUpdate, onRemove, onZoom, brand, lineNote }: StagesProps) {
  // Which card has its "start" / "ship" form open, and the form's values.
  const [form, setForm] = useState<{ id: string; kind: 'start' | 'ship' } | null>(null);
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState<string | null>(null);

  function copyRun(run: Run) {
    const fname = factoryNames[clean(run.product)];
    const text = [
      `${brand ? brand + ' ' : ''}order — ${shortDate(run.orderedDate)}`,
      fname ? `${fname} (${run.product})` : run.product,
      ...run.lines.map(l => `  ${l.variant || 'One size'}: ${l.qty}`),
      `Total: ${run.units} units`,
    ].join('\n');
    try { navigator.clipboard.writeText(text); setCopied(run.id); setTimeout(() => setCopied(null), 2000); } catch { /* clipboard blocked */ }
  }

  // The factory's page is bilingual: Chinese beside (or under) every English label.
  const zh = mode === 'factory';
  const t = (en: string, cn: string) => zh ? `${en} ${cn}` : en;
  const dt = (iso?: string) => zh && iso ? `${shortDate(iso)} (${zhDate(iso)})` : shortDate(iso);

  const cols = show.length >= 3 ? 'lg:grid-cols-3' : show.length === 2 ? 'lg:grid-cols-2' : '';
  return (
    <div className={`grid grid-cols-1 ${cols} gap-3 items-start`}>
      {show.map(stage => {
        const meta = STAGE_META[stage];
        const col = runs.filter(r => r.stage === stage).sort((a, b) =>
          ((stage === 'shipped' ? a.eta : stage === 'production' ? a.estCompletion : a.orderedDate) || '9999')
            .localeCompare((stage === 'shipped' ? b.eta : stage === 'production' ? b.estCompletion : b.orderedDate) || '9999'));
        return (
          <div key={stage} className={`rounded-2xl border ${meta.tone} p-3`}>
            <div className="flex items-center gap-2 mb-0.5">
              <h3 className={`text-base font-bold ${meta.head}`}>{meta.title}{zh && <span lang="zh-CN" className="ml-2">{meta.zh.title}</span>}</h3>
              <span className="ml-auto text-xs font-bold bg-white/80 rounded-full px-2 py-0.5 text-gray-700">{col.length}</span>
            </div>
            <p className="text-xs text-gray-600 mb-2.5">{meta.hint}{zh && <span lang="zh-CN" className="block">{meta.zh.hint}</span>}</p>
            {col.length === 0 && <p className="text-sm text-gray-500 py-4 text-center">{meta.empty}{zh && <span lang="zh-CN" className="block">{meta.zh.empty}</span>}</p>}
            {/* As many cards per row as fit, so a wide panel is not one long stack. */}
            <div className="grid gap-2.5 items-start" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))' }}>
              {col.map(run => {
                const ids = run.lines.map(l => l.id);
                const fname = factoryNames[clean(run.product)];
                const img = imageFor(run.product);
                const open = form?.id === run.id ? form.kind : null;
                const done = dueBadge(run.estCompletion, 'Done by', 'No completion date', zh ? { word: '完成日期 ', none: '未填完成日期' } : undefined);
                const arrive = dueBadge(run.eta, 'Arrives', 'No arrival date', zh ? { word: '预计到货 ', none: '未填到货日期' } : undefined);
                return (
                  <div key={run.id} className="bg-white rounded-xl border border-gray-200 p-3 shadow-sm">
                    <div className="flex gap-3">
                      <Photo url={img} name={run.product} size={72} onOpen={() => onZoom({ url: img, name: run.product })} />
                      <div className="min-w-0 flex-1">
                        {fname && <p className="text-base font-bold text-amber-900 leading-snug break-words">{fname}</p>}
                        <p className={`${fname ? 'text-xs text-gray-500' : 'text-base font-bold text-gray-900'} leading-snug break-words`}>{run.product}</p>
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {run.lines.map(l => (
                            <span key={l.id} className="text-sm bg-gray-100 text-gray-800 rounded-md px-1.5 py-0.5">
                              {l.variant ? `${l.variant} ` : ''}<b>×{l.qty.toLocaleString()}</b>
                            </span>
                          ))}
                        </div>
                        <p className="text-xs text-gray-500 mt-1"><b className="text-gray-700">{run.units.toLocaleString()} units</b> total{zh && <span lang="zh-CN"> · 共 {run.units.toLocaleString()} 件</span>}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2.5 text-xs text-gray-500">
                      {stage === 'ordered' && (
                        <span>{t('Approved', '已批准')}{run.approvedBy && !zh ? ` by ${run.approvedBy}` : ''}{run.stageDate ? ` ${dt(run.stageDate)}` : ''}{run.eta ? ` · ${t('needed by', '交货期限')} ${dt(run.eta)}` : ''}</span>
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
                      <form onSubmit={e => { e.preventDefault(); onUpdate(ids, { stage: 'shipped', shipping: note, eta: date }); setForm(null); }}
                        className="mt-2.5 p-2.5 rounded-lg bg-sky-50 border border-sky-200 flex flex-col gap-2">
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

                    {!open && (
                      <div className="flex items-center gap-2 mt-2.5">
                        {stage === 'ordered' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'start' }); setDate(run.estCompletion || plusDays(21)); }}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Start production', '开始生产')}</button>
                        )}
                        {stage === 'production' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'ship' }); setDate(plusDays(7)); setNote(run.shipping || ''); }}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">{t('Finished — mark shipped', '已完成，标记发货')}</button>
                        )}
                        {stage === 'shipped' && mode === 'team' && (
                          <button type="button" onClick={() => onUpdate(ids, { stage: 'received' })}
                            className="flex-1 text-sm font-bold px-3 py-2.5 rounded-lg bg-violet-600 text-white hover:bg-violet-700">Received</button>
                        )}
                        {stage === 'shipped' && (
                          <button type="button" onClick={() => { setForm({ id: run.id, kind: 'ship' }); setDate(run.eta || plusDays(7)); setNote(run.shipping || ''); }}
                            className={`text-sm font-semibold px-3 py-2.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 ${mode === 'factory' ? 'flex-1' : ''}`}>{t('Update shipping', '更新物流信息')}</button>
                        )}
                        {stage !== 'ordered' && (
                          <button type="button" onClick={() => onUpdate(ids, { stage: stage === 'shipped' ? 'production' : 'ordered' })}
                            title={t('Move back one step', '退回上一步')} aria-label={t('Move back one step', '退回上一步')}
                            className="text-sm font-semibold px-3 py-2.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">←</button>
                        )}
                      </div>
                    )}

                    {mode === 'team' && (
                      <div className="flex items-center gap-3 mt-2 text-xs">
                        <button type="button" onClick={() => copyRun(run)} className="font-semibold text-gray-500 hover:text-gray-800">{copied === run.id ? 'Copied' : 'Copy as text'}</button>
                        {stage === 'ordered' && <button type="button" onClick={() => onUpdate(ids, { stage: 'pending' })} className="font-semibold text-gray-500 hover:text-gray-800">Back to approval</button>}
                        {onRemove && <button type="button" onClick={() => onRemove(ids, run.product)} className="ml-auto text-gray-400 hover:text-red-600">Remove</button>}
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
