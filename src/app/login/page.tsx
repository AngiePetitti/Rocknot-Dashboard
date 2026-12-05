'use client';

import { Suspense, useEffect, useState } from 'react';
import { signIn } from 'next-auth/react';
import { useSearchParams } from 'next/navigation';
import { useClient } from '@/src/components/ClientProvider';

function LoginInner() {
  const params = useSearchParams();
  const client = useClient();
  // Bilingual labels are for Rocknot's factory/production users only (per
  // Angie, Dec 5 2026) — the other dashboards' logins stay English.
  const zh = client.id === 'rocknot';
  const error = params.get('error');
  const callbackUrl = params.get('callbackUrl') || '/dashboard';
  const denied = error === 'AccessDenied';
  // Email + password sign-in (the factory: Google is blocked in China). A
  // device that used it once opens straight on this form, never on Google.
  const [byEmail, setByEmail] = useState(params.get('email') === '1');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pwError, setPwError] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    try { if (localStorage.getItem('login_by_email') === '1') setByEmail(true); const e = localStorage.getItem('login_email'); if (e) setEmail(e); } catch { /* storage blocked */ }
    setChecked(true);
  }, []);
  async function passwordSignIn(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setPwBusy(true); setPwError(false);
    // callbackUrl is passed on purpose: left out, NextAuth uses this page's own
    // address, and if that carries ?error=… (left by an earlier Google try) it
    // reports a failure even though the sign-in worked.
    const res = await signIn('password', { email: email.trim(), password, redirect: false, callbackUrl }).catch(() => null);
    if (res?.ok && !res.error) {
      try { localStorage.setItem('login_by_email', '1'); localStorage.setItem('login_email', email.trim()); } catch { /* storage blocked */ }
      window.location.href = callbackUrl;
      return;
    }
    setPwBusy(false); setPwError(true);
  }
  // Sent here by the middleware (auto=1) rather than typed in: go straight to
  // Google. With one Google account on the device this completes without a
  // tap; with several it shows the account picker. Never auto-run after an
  // error, so a denied account does not loop.
  const auto = params.get('auto') === '1' && !error && params.get('email') !== '1';
  const [starting, setStarting] = useState(auto);
  useEffect(() => {
    if (!auto || !checked) return;
    if (byEmail) { setStarting(false); return; }
    const t = setTimeout(() => { signIn('google', { callbackUrl }); }, 150);
    return () => clearTimeout(t);
  }, [auto, callbackUrl, checked, byEmail]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm border border-gray-100 p-8 text-center">
        <div className="w-12 h-12 rounded-full text-white text-xl font-bold flex items-center justify-center mx-auto mb-4 overflow-hidden" style={{ backgroundColor: client.theme.loginMark }}>
          {client.logo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={client.logo}
              alt={client.wordmark}
              className="w-full h-full object-contain p-0.5"
              onError={e => {
                e.currentTarget.style.display = 'none';
                (e.currentTarget.nextElementSibling as HTMLElement | null)?.style.removeProperty('display');
              }}
            />
          )}
          <span style={{ display: client.logo ? 'none' : undefined }}>{client.initial}</span>
        </div>
        <h1 className="text-lg font-bold text-gray-800">{client.wordmark} Dashboard</h1>
        <p className="text-sm text-gray-400 mt-1 mb-6">{starting ? 'Signing you back in with Google…' : 'Sign in to continue'}</p>

        {denied && !byEmail && (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-4">
            That Google account isn&apos;t on the approved list. Ask an admin to add your email.
          </div>
        )}

        <button
          onClick={() => { setStarting(true); signIn('google', { callbackUrl }); }}
          className="w-full flex items-center justify-center gap-2 border border-gray-200 rounded-xl py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
        >
          <svg width="18" height="18" viewBox="0 0 18 18"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.47.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>
          Sign in with Google
        </button>

        {byEmail ? (
          <form onSubmit={passwordSignIn} className="mt-4 pt-4 border-t border-gray-100 text-left space-y-2.5">
            <label className="block text-xs font-semibold text-gray-600">Email{zh ? ' 邮箱' : ''}
              <input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)}
                className="mt-1 w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
            </label>
            <label className="block text-xs font-semibold text-gray-600">Password{zh ? ' 密码' : ''}
              <input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)}
                className="mt-1 w-full text-sm font-normal border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-violet-300" />
            </label>
            {pwError && <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">Wrong email or password. After several wrong tries, wait 15 minutes.{zh ? <><br />邮箱或密码错误。多次输错后请等待15分钟。</> : null}</p>}
            <button type="submit" disabled={pwBusy} className="w-full rounded-xl py-2.5 text-sm font-semibold text-white bg-violet-600 hover:bg-violet-700 disabled:opacity-50">{pwBusy ? (zh ? 'Signing in… 登录中…' : 'Signing in…') : (zh ? 'Sign in 登录' : 'Sign in')}</button>
          </form>
        ) : (
          <button type="button" onClick={() => setByEmail(true)} className="mt-4 text-xs font-semibold text-violet-700 hover:text-violet-900">Sign in with email and password{zh ? ' 使用邮箱和密码登录' : ''}</button>
        )}

        <p className="text-[11px] text-gray-400 mt-5">Access is limited to approved team members.</p>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return <Suspense><LoginInner /></Suspense>;
}
