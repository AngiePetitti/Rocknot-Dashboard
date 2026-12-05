'use client';

import { Suspense, useState } from 'react';
import { signIn } from 'next-auth/react';
import { useSearchParams } from 'next/navigation';
import { useClient } from '@/src/components/ClientProvider';

// Opened from the one-time link an admin sends: the person chooses their own
// password, then is signed in. English and Chinese, for the factory.
function Inner() {
  const params = useSearchParams();
  const client = useClient();
  // Bilingual labels are for Rocknot only (per Angie, Dec 5 2026).
  const zh = client.id === 'rocknot';
  const email = params.get('email') || '';
  const token = params.get('token') || '';
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pw.length < 8) { setError('The password needs at least 8 characters.' + (zh ? ' 密码至少需要8个字符。' : '')); return; }
    if (pw !== pw2) { setError('The two passwords are not the same.' + (zh ? ' 两次输入的密码不一致。' : '')); return; }
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/auth/set-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, token, password: pw }) });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(d?.error === 'link' ? 'This link has expired or was already used. Ask for a new one.' + (zh ? ' 此链接已过期或已使用，请索取新链接。' : '') : 'That did not save. Please try again.' + (zh ? ' 保存失败，请重试。' : ''));
        setBusy(false); return;
      }
      try { localStorage.setItem('login_by_email', '1'); localStorage.setItem('login_email', email); } catch { /* storage blocked */ }
      const r = await signIn('password', { email, password: pw, redirect: false, callbackUrl: '/dashboard/production' }).catch(() => null);
      window.location.href = r?.ok && !r.error ? '/dashboard/production' : '/login?email=1';
    } catch { setError('That did not save. Please try again.' + (zh ? ' 保存失败，请重试。' : '')); setBusy(false); }
  }

  const field = 'mt-1 w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300';
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-white rounded-2xl shadow-sm border border-gray-100 p-8 space-y-3">
        <h1 className="text-lg font-bold text-gray-800 text-center">{client.wordmark} Dashboard</h1>
        <p className="text-sm text-gray-500 text-center">Choose your password <span lang="zh-CN">{zh ? '设置你的密码' : ''}</span></p>
        {!email || !token ? (
          <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">This link is not complete. Ask for a new one.{zh ? ' 链接不完整，请索取新链接。' : ''}</p>
        ) : (
          <>
            <p className="text-xs text-gray-600 break-all">Email{zh ? ' 邮箱' : ''}: <b>{email}</b></p>
            <label className="block text-xs font-semibold text-gray-600">New password (at least 8 characters){zh ? ' 新密码（至少8个字符）' : ''}
              <input type="password" autoComplete="new-password" required value={pw} onChange={e => setPw(e.target.value)} className={field} />
            </label>
            <label className="block text-xs font-semibold text-gray-600">Type it again{zh ? ' 再输入一次' : ''}
              <input type="password" autoComplete="new-password" required value={pw2} onChange={e => setPw2(e.target.value)} className={field} />
            </label>
            {error && <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>}
            <button type="submit" disabled={busy} className="w-full rounded-xl py-2.5 text-sm font-semibold text-white bg-violet-600 hover:bg-violet-700 disabled:opacity-50">{busy ? (zh ? 'Saving… 保存中…' : 'Saving…') : (zh ? 'Save and sign in 保存并登录' : 'Save and sign in')}</button>
          </>
        )}
      </form>
    </div>
  );
}

export default function SetPasswordPage() {
  return <Suspense><Inner /></Suspense>;
}
