'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RunStages, Lightbox, toRuns, clean, todayPst, Line, RunPatch, RefFile } from '@/src/components/production/RunCards';

// What the factory sees: approved orders only, with photos and their own
// names for each product, in three steps — Ready to start, In production,
// Shipped. No sales, stock or prices.
export default function FactoryContent({ token, brand }: { token: string; brand: string }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [images, setImages] = useState<Record<string, string>>({});
  const [factoryNames, setFactoryNames] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<Record<string, RefFile[]>>({});
  const [queueOrder, setQueueOrder] = useState<string[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState<{ url: string; name: string } | null>(null);
  // Chinese is shown beside the English unless switched off; the choice is remembered on this device.
  const [zh, setZh] = useState(true);
  useEffect(() => { try { if (window.localStorage.getItem('factory_zh') === '0') setZh(false); } catch { /* private mode */ } }, []);
  const toggleZh = () => setZh(v => { try { window.localStorage.setItem('factory_zh', v ? '0' : '1'); } catch { /* private mode */ } return !v; });

  const load = useCallback(() => {
    fetch(`/api/factory/${token}`, { cache: 'no-store' })
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => { setLines(d.lines || []); setImages(d.images || {}); setFactoryNames(d.factoryNames || {}); setAttachments(d.attachments || {}); setQueueOrder(Array.isArray(d.queueOrder) ? d.queueOrder : []); setStatus('ok'); })
      .catch(() => setStatus(s => s === 'ok' ? 'ok' : 'error'));
  }, [token]);
  useEffect(() => { load(); }, [load]);

  async function update(ids: string[], patch: RunPatch) {
    if (patch.stage === 'received' || patch.stage === 'pending') return;
    const before = lines;
    const { stage, shipQtys, qtys, doneIds, ...fields } = patch;
    if (!shipQtys) setLines(prev => prev.map(l => !ids.includes(l.id) ? l : { ...l, ...fields, ...(qtys?.[l.id] ? { qty: qtys[l.id] } : {}), ...(stage ? { stage, stageDate: todayPst() } : {}) }));
    setError('');
    try {
      const res = await fetch(`/api/factory/${token}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, ...patch }) });
      if (!res.ok) throw new Error();
      if (shipQtys || qtys || doneIds) load();
    } catch { setLines(before); setError('That change did not save. Please try again. 更改未保存，请重试。'); }
  }

  const runs = useMemo(() => toRuns(lines), [lines]);
  const units = runs.reduce((s, r) => s + r.units, 0);

  return (
    <main className="max-w-6xl mx-auto px-4 py-6">
      <header className="mb-5">
        <div className="flex justify-end mb-2">
          <button type="button" onClick={toggleZh} aria-pressed={!zh}
            className="text-sm font-semibold px-3 py-2 rounded-lg border border-gray-300 bg-white text-gray-800 hover:bg-gray-50">
            {zh ? 'English only' : <>English + <span lang="zh-CN">中文</span></>}
          </button>
        </div>
        <h1 className="text-xl md:text-2xl font-bold text-gray-900">{brand} production orders{zh && <span lang="zh-CN"> 生产订单</span>}</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          {status === 'ok' ? `${runs.length} open order${runs.length === 1 ? '' : 's'} · ${units.toLocaleString()} units. ` : ''}
          Tap a photo to enlarge it. Please update each order when you start it, when the finish date changes, and when it ships.
        </p>
        {zh && <p lang="zh-CN" className="text-sm text-gray-500 mt-0.5">
          {status === 'ok' ? `${runs.length} 个未完成订单 · 共 ${units.toLocaleString()} 件。` : ''}
          点击图片可放大。开始生产、完成日期有变化、以及发货时，请更新每个订单。
        </p>}
      </header>

      {error && (
        <div role="alert" className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 mb-4 text-sm text-red-700">
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError('')} className="font-bold px-1" aria-label="Dismiss 关闭">✕</button>
        </div>
      )}
      {status === 'loading' && <p className="text-sm text-gray-400 py-10 text-center">Loading orders… 正在加载订单…</p>}
      {status === 'error' && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">
          The orders could not be loaded. 订单加载失败。 <button type="button" onClick={load} className="font-bold underline">Try again 重试</button>
        </div>
      )}
      {status === 'ok' && (
        <RunStages runs={runs} show={['ordered', 'production', 'shipped']} mode="factory"
          imageFor={p => images[clean(p)] || attachments[clean(p)]?.find(f => f.type === 'image')?.url || ''} filesFor={p => attachments[clean(p)] || []} order={queueOrder} factoryNames={factoryNames} onUpdate={update} onZoom={setZoom} brand={brand} bilingual={zh} />
      )}
      <Lightbox zoom={zoom} caption={zoom ? factoryNames[clean(zoom.name)] : undefined} onClose={() => setZoom(null)} />
    </main>
  );
}
