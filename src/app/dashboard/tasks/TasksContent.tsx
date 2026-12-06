'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Header from '@/src/components/Header';
import CallNotesImporter from '@/src/components/CallNotesImporter';

type TaskStatus = 'todo' | 'in_progress' | 'done';
type Priority = 'low' | 'medium' | 'high';

interface Task {
  id: string;
  title: string;
  description?: string;
  assignee?: string;
  dueDate?: string;
  priority: Priority;
  status: TaskStatus;
  createdAt: string;
  createdBy?: string;
  updatedAt: string;
  completedAt?: string;
  order: number;
  link?: string;
}

const COLUMNS: { key: TaskStatus; label: string; accent: string; bg: string }[] = [
  { key: 'todo', label: '📋 To Do', accent: '#93c5fd', bg: 'bg-blue-50/50' },
  { key: 'in_progress', label: '🔨 In Progress', accent: '#fcd34d', bg: 'bg-amber-50/50' },
  { key: 'done', label: '✅ Done', accent: '#86efac', bg: 'bg-green-50/50' },
];

const PRIORITY_META: Record<Priority, { label: string; dot: string; chip: string }> = {
  high: { label: 'High', dot: '#ef4444', chip: 'bg-red-50 text-red-600 border-red-200' },
  medium: { label: 'Medium', dot: '#f59e0b', chip: 'bg-amber-50 text-amber-600 border-amber-200' },
  low: { label: 'Low', dot: '#9ca3af', chip: 'bg-gray-50 text-gray-500 border-gray-200' },
};

function todayStr(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

// Each non-empty description line is a checklist item; a "[x] " prefix marks
// it done. The state lives in the description text itself so it syncs through
// the same save path (and reads fine as plain text in the Sheet).
const CHECKED_RE = /^\[x\]\s?/i;
function parseChecklist(desc: string): { text: string; checked: boolean; lineIdx: number }[] {
  return desc.split('\n')
    .map((line, lineIdx) => ({ line, lineIdx }))
    .filter(({ line }) => line.trim() !== '')
    .map(({ line, lineIdx }) => ({
      text: line.replace(CHECKED_RE, '').trim(),
      checked: CHECKED_RE.test(line.trim()),
      lineIdx,
    }));
}
function toggleChecklistLine(desc: string, lineIdx: number): string {
  const lines = desc.split('\n');
  const line = lines[lineIdx] ?? '';
  lines[lineIdx] = CHECKED_RE.test(line.trim())
    ? line.trim().replace(CHECKED_RE, '')
    : `[x] ${line.trim()}`;
  return lines.join('\n');
}

function dueMeta(dueDate: string | undefined, status: TaskStatus): { text: string; cls: string } | null {
  if (!dueDate) return null;
  const today = todayStr();
  const nice = new Date(dueDate + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if (status === 'done') return { text: nice, cls: 'text-gray-400' };
  if (dueDate < today) return { text: `${nice} · overdue`, cls: 'text-red-600 font-semibold' };
  if (dueDate === today) return { text: `${nice} · today`, cls: 'text-amber-600 font-semibold' };
  return { text: nice, cls: 'text-gray-400' };
}

export default function TasksContent() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [briefFor, setBriefFor] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [editDescFor, setEditDescFor] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null);
  const [filterAssignee, setFilterAssignee] = useState('');

  // New-task form
  const [nTitle, setNTitle] = useState('');
  const [nDesc, setNDesc] = useState('');
  const [nAssignee, setNAssignee] = useState('');
  const [nDue, setNDue] = useState('');
  const [nPriority, setNPriority] = useState<Priority>('medium');
  const [saving, setSaving] = useState(false);

  const [teamNames, setTeamNames] = useState<string[]>([]);

  useEffect(() => {
    fetch('/api/tasks', { cache: 'no-store' })
      .then(r => r.json())
      .then(d => { if (Array.isArray(d?.tasks)) setTasks(d.tasks); setLoaded(true); })
      .catch(() => { setError('Could not load tasks'); setLoaded(true); });
    fetch('/api/tasks/assignees', { cache: 'no-store' })
      .then(r => r.json())
      .then(d => { if (Array.isArray(d?.assignees)) setTeamNames(d.assignees); })
      .catch(() => {});
  }, []);

  // Dropdown = saved team names plus anyone already on a task.
  const assignees = useMemo(
    () => Array.from(new Set([...teamNames, ...(tasks.map(t => t.assignee).filter(Boolean) as string[])])).sort((a, b) => a.localeCompare(b)),
    [tasks, teamNames]
  );

  async function addTeamName(): Promise<string | null> {
    const name = (window.prompt('New team member name:') || '').trim();
    if (!name) return null;
    try {
      const res = await fetch('/api/tasks/assignees', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const d = await res.json();
      if (Array.isArray(d?.assignees)) setTeamNames(d.assignees);
    } catch { /* name still usable locally */ }
    return name;
  }

  // Rename a team member everywhere: the chip, the dropdown and their tasks.
  async function renameTeamName(from: string) {
    const to = (window.prompt(`Rename "${from}" to:`, from) || '').trim();
    if (!to || to === from) return;
    try {
      const res = await fetch('/api/tasks/assignees', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to }),
      });
      const d = await res.json();
      if (!res.ok || d?.error) { setError(d?.error || 'Could not rename'); return; }
      if (Array.isArray(d?.assignees)) setTeamNames(d.assignees);
      setTasks(ts => ts.map(t => (t.assignee && t.assignee.toLowerCase() === from.toLowerCase() ? { ...t, assignee: to } : t)));
      setFilterAssignee(to);
    } catch { setError('Could not rename'); }
  }

  const visible = useMemo(
    () => filterAssignee ? tasks.filter(t => (t.assignee || '') === filterAssignee) : tasks,
    [tasks, filterAssignee]
  );

  // Saves go through Google Sheets and take seconds. Two rules keep quick
  // successive drags from reverting each other:
  //   1. Writes run ONE AT A TIME (a queue) — two concurrent saves each load
  //      the pre-move board server-side and the slower one erases the faster
  //      one's change.
  //   2. The server's returned board only replaces local state when no newer
  //      write is pending — otherwise the stale snapshot visually undoes the
  //      optimistic moves made while the request was in flight.
  const writeQueue = useRef<Promise<unknown>>(Promise.resolve());
  const pendingWrites = useRef(0);
  function api(method: string, body?: Record<string, unknown>, query?: string): Promise<boolean> {
    setError(null);
    pendingWrites.current += 1;
    const run = writeQueue.current.then(async () => {
      try {
        const res = await fetch(`/api/tasks${query || ''}`, {
          method,
          ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
        });
        const d = await res.json();
        if (!res.ok || d.error) throw new Error(d.error || 'Request failed');
        if (pendingWrites.current === 1 && Array.isArray(d.tasks)) setTasks(d.tasks);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Request failed');
        return false;
      } finally {
        pendingWrites.current -= 1;
      }
    });
    writeQueue.current = run.catch(() => {});
    return run;
  }

  async function createTask() {
    if (!nTitle.trim()) return;
    setSaving(true);
    const ok = await api('POST', {
      title: nTitle, description: nDesc, assignee: nAssignee, dueDate: nDue, priority: nPriority,
    });
    setSaving(false);
    if (ok) {
      setNTitle(''); setNDesc(''); setNDue(''); setNPriority('medium');
      setAdding(false);
    }
  }

  function moveTask(id: string, status: TaskStatus) {
    // Optimistic: reflect the move instantly, persist behind it.
    setTasks(prev => prev.map(t => t.id === id ? { ...t, status } : t));
    api('PUT', { id, status });
  }

  async function updateTask(id: string, fields: Record<string, unknown>) {
    // Optimistic so dropdowns/inputs reflect the change instantly.
    setTasks(prev => prev.map(t => t.id === id ? { ...t, ...fields } as Task : t));
    await api('PUT', { id, ...fields });
  }

  async function deleteTask(id: string) {
    if (!confirm('Delete this task?')) return;
    setTasks(prev => prev.filter(t => t.id !== id));
    await api('DELETE', undefined, `?id=${encodeURIComponent(id)}`);
  }

  const doneCount = tasks.filter(t => t.status === 'done').length;
  const overdueCount = tasks.filter(t => t.status !== 'done' && t.dueDate && t.dueDate < todayStr()).length;

  return (
    <div>
      <Header title="Tasks" subtitle={`Internal task board · ${tasks.length - doneCount} open${overdueCount ? ` · ${overdueCount} overdue` : ''}`}>
        <div className="flex gap-2">
          <button
            onClick={() => { setImporting(i => !i); setAdding(false); }}
            className="px-4 py-2 bg-white border border-violet-200 hover:bg-violet-50 text-violet-700 text-sm font-semibold rounded-xl transition-colors"
          >
            {importing ? 'Close' : '📞 Import call notes'}
          </button>
          <button
            onClick={() => { setAdding(a => !a); setImporting(false); }}
            className="px-4 py-2 bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold rounded-xl transition-colors"
          >
            {adding ? 'Close' : '+ New task'}
          </button>
        </div>
      </Header>

      {importing && (
        <CallNotesImporter
          people={teamNames}
          onClose={() => setImporting(false)}
          onCreated={() => { fetch('/api/tasks', { cache: 'no-store' }).then(r => r.json()).then(d => { if (Array.isArray(d?.tasks)) setTasks(d.tasks); }).catch(() => {}); }}
        />
      )}

      {error && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 mb-4 text-xs text-red-700">
          <span>⚠️</span><span>{error}</span>
        </div>
      )}

      {/* ── New task form ── */}
      {adding && (
        <div className="bg-white border border-violet-200 rounded-2xl p-4 mb-5 shadow-sm">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              autoFocus
              value={nTitle}
              onChange={e => setNTitle(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') createTask(); }}
              placeholder="Task title *"
              className="sm:col-span-2 px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
            <textarea
              value={nDesc}
              onChange={e => setNDesc(e.target.value)}
              placeholder="Details (optional)"
              rows={2}
              className="sm:col-span-2 px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-violet-300"
            />
            <select
              value={nAssignee}
              onChange={async e => {
                if (e.target.value === '__add__') {
                  const name = await addTeamName();
                  if (name) setNAssignee(name);
                } else {
                  setNAssignee(e.target.value);
                }
              }}
              className="px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-violet-300"
            >
              <option value="">Assignee: nobody yet</option>
              {assignees.map(a => <option key={a} value={a}>{a}</option>)}
              <option value="__add__">＋ Add new name…</option>
            </select>
            <label onClick={e => { const inp = e.currentTarget.querySelector('input[type="date"]') as HTMLInputElement | null; try { inp?.showPicker(); } catch { inp?.focus(); } }} className="relative flex items-center gap-1.5 px-3 py-2 border border-gray-200 rounded-lg text-sm text-gray-600 bg-white cursor-pointer">
              📅 {nDue ? new Date(nDue + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Due date (optional)'}
              <input
                type="date"
                value={nDue}
                onChange={e => setNDue(e.target.value)}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
            </label>
            <div className="flex items-center gap-2 sm:col-span-2">
              {(['high', 'medium', 'low'] as Priority[]).map(p => (
                <button
                  key={p}
                  onClick={() => setNPriority(p)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${nPriority === p ? PRIORITY_META[p].chip : 'bg-white text-gray-400 border-gray-200'}`}
                >
                  {PRIORITY_META[p].label}
                </button>
              ))}
              <button
                onClick={createTask}
                disabled={saving || !nTitle.trim()}
                className="ml-auto px-4 py-2 bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-sm font-semibold rounded-xl"
              >
                {saving ? 'Adding…' : 'Add task'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Assignee filter ── */}
      {assignees.length > 0 && (
        <div className="flex items-center gap-2 mb-4 flex-wrap">
          <button
            onClick={() => setFilterAssignee('')}
            className={`px-3 py-1 rounded-full text-xs font-semibold border ${!filterAssignee ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-gray-500 border-gray-200'}`}
          >
            Everyone
          </button>
          {assignees.map(a => (
            <button
              key={a}
              onClick={() => setFilterAssignee(f => f === a ? '' : a)}
              className={`px-3 py-1 rounded-full text-xs font-semibold border ${filterAssignee === a ? 'bg-violet-600 text-white border-violet-600' : 'bg-white text-gray-500 border-gray-200'}`}
            >
              {a}
            </button>
          ))}
          {filterAssignee && (
            <button onClick={() => renameTeamName(filterAssignee)} title={`Rename ${filterAssignee} everywhere, including their tasks`} className="text-[11px] font-semibold text-violet-600 hover:text-violet-800 px-1">✎ Rename</button>
          )}
        </div>
      )}

      {/* ── Board ── */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
        {COLUMNS.map(col => {
          const colTasks = visible
            .filter(t => t.status === col.key)
            .sort((a, b) => {
              // Overdue/soonest due first, then priority, then position.
              const pd = { high: 0, medium: 1, low: 2 };
              return (a.dueDate || '9999').localeCompare(b.dueDate || '9999')
                || pd[a.priority] - pd[b.priority]
                || a.order - b.order;
            });
          return (
            <div
              key={col.key}
              onDragOver={e => { e.preventDefault(); setDragOver(col.key); }}
              onDragLeave={() => setDragOver(o => (o === col.key ? null : o))}
              onDrop={e => {
                e.preventDefault();
                setDragOver(null);
                if (dragId) { moveTask(dragId, col.key); setDragId(null); }
              }}
              className={`rounded-2xl border-2 p-3 min-h-[160px] transition-colors ${col.bg} ${dragOver === col.key ? 'border-violet-300' : 'border-transparent'}`}
              style={{ borderTopColor: col.accent, borderTopWidth: 3 }}
            >
              <div className="flex items-center justify-between px-1 mb-2">
                <h2 className="text-sm font-bold text-gray-700">{col.label}</h2>
                <span className="text-xs font-semibold text-gray-400 bg-white rounded-full px-2 py-0.5 border border-gray-100">{colTasks.length}</span>
              </div>
              <div className="space-y-2">
                {colTasks.map(t => {
                  const due = dueMeta(t.dueDate, t.status);
                  const isOpen = expanded === t.id;
                  const colIdx = COLUMNS.findIndex(c => c.key === col.key);
                  return (
                    <div
                      key={t.id}
                      draggable
                      onDragStart={() => setDragId(t.id)}
                      onDragEnd={() => { setDragId(null); setDragOver(null); }}
                      className={`bg-white rounded-xl border border-gray-100 shadow-sm p-3 cursor-grab active:cursor-grabbing ${dragId === t.id ? 'opacity-50' : ''}`}
                    >
                      <div className="flex items-start gap-2">
                        <span className="mt-1.5 w-2 h-2 rounded-full shrink-0" style={{ background: PRIORITY_META[t.priority].dot }} title={`${PRIORITY_META[t.priority].label} priority`} />
                        <button onClick={() => setExpanded(isOpen ? null : t.id)} className="text-left flex-1">
                          <p className={`text-sm font-semibold ${t.status === 'done' ? 'text-gray-400 line-through' : 'text-gray-800'}`}>{t.title}</p>
                        </button>
                        {t.description && (
                          <button
                            onClick={() => setBriefFor(t.id)}
                            title="Open full brief"
                            aria-label="Open full brief"
                            className="text-gray-300 hover:text-violet-600 p-0.5 shrink-0 text-sm leading-none"
                          >
                            ⤢
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-1.5 pl-4 flex-wrap">
                        {t.assignee && (
                          <span className="text-[11px] font-semibold bg-violet-50 text-violet-700 border border-violet-100 rounded-full px-2 py-0.5">{t.assignee}</span>
                        )}
                        {due && <span className={`text-[11px] ${due.cls}`}>📅 {due.text}</span>}
                        {t.description && (() => {
                          const items = parseChecklist(t.description);
                          if (!items.length) return null;
                          const done = items.filter(i => i.checked).length;
                          return (
                            <span className={`text-[11px] font-semibold ${done === items.length ? 'text-green-600' : 'text-gray-400'}`}>
                              ☑ {done}/{items.length}
                            </span>
                          );
                        })()}
                        {t.link && (
                          <a
                            href={t.link}
                            target={t.link.startsWith('/brief/') ? '_blank' : undefined}
                            rel="noopener noreferrer"
                            className="text-[11px] font-semibold text-violet-600 hover:text-violet-800"
                          >
                            Open ↗
                          </a>
                        )}
                      </div>

                      {isOpen && (
                        <div className="mt-2 pl-4 space-y-2">
                          <input
                            defaultValue={t.title}
                            placeholder="Task title"
                            onBlur={e => { const v = e.target.value.trim(); if (v && v !== t.title) updateTask(t.id, { title: v }); }}
                            className="w-full px-2 py-1 border border-gray-200 rounded-lg text-sm font-semibold focus:outline-none focus:ring-1 focus:ring-violet-300"
                          />
                          {editDescFor === t.id || !t.description ? (
                            <textarea
                              defaultValue={t.description || ''}
                              placeholder="Details — each line becomes a checkbox"
                              rows={3}
                              autoFocus={editDescFor === t.id}
                              onBlur={e => {
                                if (e.target.value !== (t.description || '')) updateTask(t.id, { description: e.target.value });
                                setEditDescFor(null);
                              }}
                              className="w-full px-2 py-1 border border-gray-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-violet-300"
                            />
                          ) : (
                            <div className="space-y-0.5">
                              {parseChecklist(t.description).map(item => (
                                <button
                                  key={item.lineIdx}
                                  onClick={() => updateTask(t.id, { description: toggleChecklistLine(t.description!, item.lineIdx) })}
                                  className="flex items-start gap-2 text-left w-full group"
                                >
                                  <span className={`mt-0.5 w-3.5 h-3.5 shrink-0 rounded border text-[9px] font-bold flex items-center justify-center ${item.checked ? 'bg-green-500 border-green-500 text-white' : 'border-gray-300 bg-white group-hover:border-violet-400'}`}>
                                    {item.checked ? '✓' : ''}
                                  </span>
                                  <span className={`text-xs ${item.checked ? 'text-gray-300 line-through' : 'text-gray-600'}`}>{item.text}</span>
                                </button>
                              ))}
                              <button onClick={() => setEditDescFor(t.id)} className="text-[10px] text-gray-300 hover:text-gray-500 font-semibold">✏️ Edit list</button>
                            </div>
                          )}
                          <div className="grid grid-cols-2 gap-2">
                            <select
                              value={t.assignee || ''}
                              onChange={async e => {
                                if (e.target.value === '__add__') {
                                  const name = await addTeamName();
                                  if (name) updateTask(t.id, { assignee: name });
                                } else {
                                  updateTask(t.id, { assignee: e.target.value });
                                }
                              }}
                              className="px-2 py-1 border border-gray-200 rounded-lg text-xs bg-white focus:outline-none focus:ring-1 focus:ring-violet-300"
                            >
                              <option value="">Unassigned</option>
                              {assignees.map(a => <option key={a} value={a}>{a}</option>)}
                              <option value="__add__">＋ Add new name…</option>
                            </select>
                            {/* iOS shows an empty date input as a blank gray
                                pill — wrap it in a visible label and float the
                                native picker invisibly on top. */}
                            <label onClick={e => { const inp = e.currentTarget.querySelector('input[type="date"]') as HTMLInputElement | null; try { inp?.showPicker(); } catch { inp?.focus(); } }} className="relative flex items-center justify-center gap-1 px-2 py-1 border border-gray-200 rounded-lg text-xs text-gray-600 bg-white cursor-pointer">
                              📅 {t.dueDate ? new Date(t.dueDate + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Set due date'}
                              <input
                                type="date"
                                value={t.dueDate || ''}
                                onChange={e => updateTask(t.id, { dueDate: e.target.value })}
                                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                              />
                            </label>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {(['high', 'medium', 'low'] as Priority[]).map(p => (
                              <button
                                key={p}
                                onClick={() => updateTask(t.id, { priority: p })}
                                className={`px-2 py-0.5 rounded-lg text-[11px] font-semibold border ${t.priority === p ? PRIORITY_META[p].chip : 'bg-white text-gray-300 border-gray-100'}`}
                              >
                                {PRIORITY_META[p].label}
                              </button>
                            ))}
                            <button
                              onClick={() => deleteTask(t.id)}
                              className="ml-auto text-[11px] text-gray-300 hover:text-red-500 font-semibold"
                            >
                              Delete
                            </button>
                          </div>
                          <p className="text-[10px] text-gray-300">
                            Added {new Date(t.createdAt).toLocaleDateString()}{t.createdBy ? ` by ${t.createdBy}` : ''}
                            {t.completedAt ? ` · done ${new Date(t.completedAt).toLocaleDateString()}` : ''}
                          </p>
                        </div>
                      )}

                      {/* Mobile / no-drag move buttons */}
                      <div className="flex items-center gap-1.5 mt-2 pl-4">
                        {colIdx > 0 && (
                          <button
                            onClick={() => moveTask(t.id, COLUMNS[colIdx - 1].key)}
                            className="text-[11px] font-semibold text-gray-400 hover:text-gray-600 bg-gray-50 border border-gray-100 rounded-lg px-2 py-1"
                          >
                            ← {COLUMNS[colIdx - 1].label.replace(/^\S+\s/, '')}
                          </button>
                        )}
                        {colIdx < COLUMNS.length - 1 && (
                          <button
                            onClick={() => moveTask(t.id, COLUMNS[colIdx + 1].key)}
                            className="text-[11px] font-semibold text-violet-600 hover:text-violet-800 bg-violet-50 border border-violet-100 rounded-lg px-2 py-1 ml-auto"
                          >
                            {COLUMNS[colIdx + 1].label.replace(/^\S+\s/, '')} →
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                {loaded && !colTasks.length && (
                  <p className="text-xs text-gray-300 text-center py-6">{col.key === 'todo' ? 'No tasks — add one above' : 'Nothing here'}</p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-[11px] text-gray-400 mt-4">
        Drag cards between columns (or use the move buttons on mobile). Tap a title to edit details, or ⤢ to open
        the full campaign brief. Tasks are shared with the whole team and saved to your Sheet.
      </p>

      {/* ── Full-brief view: a wide READING layout for design/campaign tasks.
            The brief renders as a document — headings, labeled fields, prose —
            not as a checklist. Only lines someone explicitly wrote as
            checkboxes ("[ ]" / "[x]") get a toggle. ── */}
      {briefFor && (() => {
        const t = tasks.find(x => x.id === briefFor);
        if (!t) return null;
        const due = dueMeta(t.dueDate, t.status);
        const desc = t.description || '';
        const CHECKBOX_RE = /^\[( |x)\]\s?/i;
        const lines = desc.split('\n').map((raw, lineIdx) => ({ raw, text: raw.trim(), lineIdx }));
        const checkboxCount = lines.filter(l => CHECKBOX_RE.test(l.text)).length;
        const checkedCount = lines.filter(l => /^\[x\]/i.test(l.text)).length;
        const toggleBox = (lineIdx: number) => {
          const all = desc.split('\n');
          const s = (all[lineIdx] ?? '').trim();
          all[lineIdx] = /^\[x\]/i.test(s) ? s.replace(/^\[x\]\s?/i, '[ ] ') : s.replace(/^\[ \]\s?/, '[x] ');
          updateTask(t.id, { description: all.join('\n') });
        };
        // Section headings: an ALL-CAPS line ("BODY", "CTA: SHOP…") or a
        // known brief label. "Label: content" on one line renders as a bold
        // inline label instead.
        const isHeading = (s: string) => /^[A-Z0-9 ()&/™:'-]{3,60}$/.test(s) && s === s.toUpperCase();
        const labelMatch = (s: string) => s.match(/^(subject( line)?|preview( text)?|hook|angle|format( note)?s?|cta( button)?|products?( \(.*\))?|list|audience|send time|notes?)\s*:\s*(.+)/i);
        return (
          <div
            className="fixed inset-0 z-50 bg-black/40 flex items-start md:items-center justify-center p-3 md:p-8 overflow-y-auto"
            onClick={() => setBriefFor(null)}
          >
            <div
              onClick={e => e.stopPropagation()}
              className="bg-white rounded-2xl shadow-xl w-full max-w-2xl my-6 md:my-0 max-h-[90dvh] flex flex-col"
            >
              <div className="flex items-start gap-3 px-5 py-4 border-b border-gray-100">
                <span className="mt-1.5 w-2.5 h-2.5 rounded-full shrink-0" style={{ background: PRIORITY_META[t.priority].dot }} />
                <div className="flex-1 min-w-0">
                  <h2 className={`text-base font-bold ${t.status === 'done' ? 'text-gray-400 line-through' : 'text-gray-900'}`}>{t.title}</h2>
                  <div className="flex items-center gap-2 mt-1 flex-wrap">
                    {t.assignee && <span className="text-[11px] font-semibold bg-violet-50 text-violet-700 border border-violet-100 rounded-full px-2 py-0.5">{t.assignee}</span>}
                    {due && <span className={`text-[11px] ${due.cls}`}>📅 {due.text}</span>}
                    <span className="text-[11px] text-gray-400 capitalize">{t.status.replace('_', ' ')}</span>
                    {checkboxCount > 0 && (
                      <span className="text-[11px] font-semibold text-gray-400">☑ {checkedCount}/{checkboxCount}</span>
                    )}
                  </div>
                </div>
                <button onClick={() => setBriefFor(null)} aria-label="Close" className="text-gray-300 hover:text-gray-600 p-1">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M2 2L14 14M14 2L2 14" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
                </button>
              </div>
              <div className="px-5 py-4 overflow-y-auto">
                {desc.trim() ? (() => {
                  // Campaign-brief mode when the text has document structure
                  // (headings or "Subject:" style labels); otherwise it's a
                  // plain task and every line stays a toggleable to-do,
                  // matching the board card.
                  const isDocument = lines.some(l => l.text && (isHeading(l.text) || labelMatch(l.text)));
                  if (!isDocument) {
                    return (
                      <div className="space-y-1">
                        {lines.filter(l => l.text).map(l => {
                          const checked = /^\[x\]/i.test(l.text);
                          return (
                            <button
                              key={l.lineIdx}
                              onClick={() => updateTask(t.id, { description: toggleChecklistLine(desc, l.lineIdx) })}
                              className="flex items-start gap-2 text-left w-full group"
                            >
                              <span className={`mt-1 w-3.5 h-3.5 shrink-0 rounded border text-[9px] font-bold flex items-center justify-center ${checked ? 'bg-green-500 border-green-500 text-white' : 'border-gray-300 bg-white group-hover:border-violet-400'}`}>
                                {checked ? '✓' : ''}
                              </span>
                              <span className={`text-sm leading-relaxed flex-1 ${checked ? 'text-gray-300 line-through' : 'text-gray-700'}`}>{l.text.replace(CHECKED_RE, '')}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  }
                  return (
                    <div className="space-y-2">
                      {lines.map(l => {
                        if (!l.text) return null;
                        if (CHECKBOX_RE.test(l.text)) {
                          const checked = /^\[x\]/i.test(l.text);
                          const label = l.text.replace(CHECKBOX_RE, '');
                          return (
                            <button key={l.lineIdx} onClick={() => toggleBox(l.lineIdx)} className="flex items-start gap-2 text-left w-full group">
                              <span className={`mt-1 w-3.5 h-3.5 shrink-0 rounded border text-[9px] font-bold flex items-center justify-center ${checked ? 'bg-green-500 border-green-500 text-white' : 'border-gray-300 bg-white group-hover:border-violet-400'}`}>
                                {checked ? '✓' : ''}
                              </span>
                              <span className={`text-sm leading-relaxed flex-1 ${checked ? 'text-gray-300 line-through' : 'text-gray-700'}`}>{label}</span>
                            </button>
                          );
                        }
                        if (isHeading(l.text)) {
                          return <p key={l.lineIdx} className="text-[11px] font-bold text-gray-400 uppercase tracking-wide pt-4 first:pt-0">{l.text.replace(/:$/, '')}</p>;
                        }
                        const lm = labelMatch(l.text);
                        if (lm) {
                          const label = l.text.slice(0, l.text.indexOf(':'));
                          const content = l.text.slice(l.text.indexOf(':') + 1).trim();
                          return (
                            <p key={l.lineIdx} className="text-sm leading-relaxed text-gray-700">
                              <span className="font-bold text-gray-900">{label}:</span> {content}
                            </p>
                          );
                        }
                        return <p key={l.lineIdx} className="text-sm leading-relaxed text-gray-700 whitespace-pre-wrap">{l.raw}</p>;
                      })}
                    </div>
                  );
                })() : (
                  <p className="text-sm text-gray-400">No details on this task yet.</p>
                )}
                {t.link && (
                  <a href={t.link} target="_blank" rel="noopener noreferrer" className="inline-block mt-4 text-xs font-semibold text-violet-600 hover:text-violet-800">Open linked brief ↗</a>
                )}
              </div>
              <div className="px-5 py-3 border-t border-gray-100 flex items-center gap-3">
                <button
                  onClick={() => { setExpanded(t.id); setBriefFor(null); }}
                  className="text-xs font-semibold text-violet-600"
                >
                  ✏️ Edit on board
                </button>
                <button
                  onClick={() => { if (confirm('Delete this task?')) { deleteTask(t.id); setBriefFor(null); } }}
                  className="text-xs font-semibold text-gray-400 hover:text-red-500 ml-auto"
                >
                  Delete
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
