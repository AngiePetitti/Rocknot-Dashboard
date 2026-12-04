'use client';

import { useEffect, useState } from 'react';
import Card from '@/src/components/ui/Card';

import { ROLE_LABELS, ROLE_HELP, type Role } from '@/src/lib/access';

interface ListedUser { email: string; role: Role; locked: boolean; source: 'owner' | 'env' | 'sheet'; hasPassword?: boolean; }

export default function AdminUsers({ currentEmail }: { currentEmail: string }) {
  const [users, setUsers] = useState<ListedUser[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [newRole, setNewRole] = useState<Role>('team');
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const r = await fetch('/api/admin/users', { cache: 'no-store' });
      const d = await r.json();
      if (!r.ok) { setError(d.error || 'Could not load users'); setStatus('error'); return; }
      setUsers(d.users || []); setStatus('ok');
    } catch { setStatus('error'); }
  }
  useEffect(() => { load(); }, []);

  async function apply(fn: () => Promise<Response>) {
    setBusy(true); setError(null);
    try {
      const r = await fn();
      const d = await r.json();
      if (!r.ok) { setError(d.error || 'Something went wrong'); return; }
      setUsers(d.users || []);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  const addUser = () => {
    if (!newEmail.trim()) return;
    apply(() => fetch('/api/admin/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: newEmail.trim(), role: newRole }) }))
      .then(() => setNewEmail(''));
  };
  const changeRole = (email: string, role: Role) =>
    apply(() => fetch(`/api/admin/users/${encodeURIComponent(email)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) }));
  // Factory users sign in with email + a password set here (Google is blocked in China).
  const setPassword = (u: ListedUser) => {
    const pw = window.prompt(`${u.hasPassword ? 'New password' : 'Password'} for ${u.email} (at least 8 characters). They sign in with this email and password instead of Google. Leave empty to remove the password.`);
    if (pw === null) return;
    if (pw && pw.length < 8) { window.alert('That password was not saved. It needs at least 8 characters.'); setError('Password not saved: it needs at least 8 characters'); return; }
    apply(() => fetch(`/api/admin/users/${encodeURIComponent(u.email)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) }));
  };
  // A one-time link the factory user opens to choose their own password.
  const [setupLink, setSetupLink] = useState<{ email: string; url: string } | null>(null);
  const makeSetupLink = async (u: ListedUser) => {
    setBusy(true); setError(null);
    try {
      const r = await fetch(`/api/admin/users/${encodeURIComponent(u.email)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setupLink: true }) });
      const d = await r.json();
      if (!r.ok) { setError(d.error || 'Could not create the link'); return; }
      const url = `${window.location.origin}${d.setupPath}`;
      setSetupLink({ email: u.email, url });
      try { await navigator.clipboard.writeText(url); } catch { /* shown below to copy by hand */ }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const remove = (email: string) => {
    if (!confirm(`Remove ${email}? They'll lose access on their next sign-in.`)) return;
    apply(() => fetch(`/api/admin/users/${encodeURIComponent(email)}`, { method: 'DELETE' }));
  };

  return (
    <div className="space-y-5">
      <Card accentColor="#818cf8">
        <h2 className="text-sm font-bold text-gray-700 mb-1">Add a person</h2>
        <p className="text-xs text-gray-400 mb-3">They sign in with this Google email. Admins see everything incl. Financials; Team sees everything except Financials. Sales (showroom) sees only the Showroom tab.</p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)}
            placeholder="name@company.com"
            className="flex-1 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300"
          />
          <select value={newRole} onChange={e => setNewRole(e.target.value as Role)} className="text-sm border border-gray-200 rounded-lg px-2 py-2 bg-white">
            <option value="team">Team</option>
            <option value="partner">{ROLE_LABELS.partner}</option>
                      <option value="sales">{ROLE_LABELS.sales}</option>
                      <option value="factory">{ROLE_LABELS.factory}</option>
            <option value="admin">Admin</option>
          </select>
          <button onClick={addUser} disabled={busy || !newEmail.trim()} className="text-sm font-semibold text-white bg-violet-600 hover:bg-violet-700 disabled:opacity-50 rounded-lg px-4 py-2">Add</button>
        </div>
        {error && <p className="text-xs text-red-600 mt-2">{error}</p>}
      </Card>

      <Card accentColor="#86efac">
        <h2 className="text-sm font-bold text-gray-700 mb-3">People with access</h2>
        {status === 'loading' ? (
          <p className="text-sm text-gray-400 py-4">Loading…</p>
        ) : users.length === 0 ? (
          <p className="text-sm text-gray-400 py-4">No one yet.</p>
        ) : (
          <div className="divide-y divide-gray-50">
            {users.map(u => (
              <div key={u.email} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                <div className="w-8 h-8 rounded-full bg-violet-100 text-violet-700 text-xs font-bold flex items-center justify-center shrink-0">{u.email.charAt(0).toUpperCase()}</div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-800 break-all sm:break-normal sm:truncate">{u.email}{u.email === currentEmail && <span className="text-gray-400 font-normal"> (you)</span>}</p>
                  {u.role === 'factory' && <p className="text-[10px] text-gray-500">{u.hasPassword ? 'Signs in with email + password (no Google needed)' : 'No password yet. Set one so they can sign in without Google.'}</p>}
                  {u.locked && <p className="text-[10px] text-gray-400">{u.source === 'owner' ? 'Agency owner — permanent' : 'Permanent admin (set in env) — manage in Vercel'}</p>}
                </div>
                {u.locked ? (
                  <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${u.role === 'partner' || u.role === 'sales' || u.role === 'factory' ? 'bg-amber-50 text-amber-700' : 'bg-violet-50 text-violet-700'}`} title={ROLE_HELP[u.role]}>{ROLE_LABELS[u.role] || u.role}</span>
                ) : (
                  <div className="w-full sm:w-auto pl-11 sm:pl-0 flex flex-wrap items-center gap-x-4 gap-y-2">
                    <select value={u.role} disabled={busy} onChange={e => changeRole(u.email, e.target.value as Role)} className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white">
                      <option value="team">Team</option>
                      <option value="partner">{ROLE_LABELS.partner}</option>
                      <option value="sales">{ROLE_LABELS.sales}</option>
                      <option value="factory">{ROLE_LABELS.factory}</option>
                      <option value="admin">Admin</option>
                    </select>
                    {u.role === 'factory' && <button onClick={() => makeSetupLink(u)} disabled={busy} className="text-xs text-violet-700 hover:text-violet-900 font-semibold py-1.5">Link to choose own password</button>}
                    {u.role === 'factory' && <button onClick={() => setPassword(u)} disabled={busy} className="text-xs text-violet-700 hover:text-violet-900 font-semibold py-1.5">{u.hasPassword ? 'Change password' : 'Set password'}</button>}
                    <button onClick={() => remove(u.email)} disabled={busy} className="text-xs text-red-600 hover:text-red-800 font-medium py-1.5">Remove</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {setupLink && (
          <div className="mt-3 bg-violet-50 border border-violet-200 rounded-xl px-3 py-2.5 text-xs text-violet-900">
            <p className="font-semibold">Send this link to {setupLink.email}. They open it and choose their own password.</p>
            <code className="block mt-1.5 bg-white border border-violet-200 rounded-lg px-2 py-1.5 break-all text-gray-700">{setupLink.url}</code>
            <p className="mt-1.5">It works once and expires in 7 days. Anyone who has the link can set the password, so send it only to them. Making a new link cancels this one.</p>
            <div className="mt-1.5 flex gap-3">
              <button type="button" onClick={() => { try { navigator.clipboard.writeText(setupLink.url); } catch { /* copy by hand */ } }} className="font-semibold underline">Copy again</button>
              <button type="button" onClick={() => setSetupLink(null)} className="font-semibold underline">Done</button>
            </div>
          </div>
        )}
        <p className="text-[11px] text-gray-400 mt-3">People stay signed in for 30 days on each device. A role change or removal takes effect within about 15 minutes. Any admin can add people, change roles and remove people. The agency owner accounts are permanent and can&apos;t be changed or removed by anyone.</p>
      </Card>
    </div>
  );
}
