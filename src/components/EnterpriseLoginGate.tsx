import React, { useState } from 'react';
import {
  ShieldCheck,
  Lock,
  Mail,
  KeyRound,
  Languages,
  UserPlus,
  LogIn,
  AlertTriangle,
  Building2,
  User,
} from 'lucide-react';
import type { StudioLocale } from '../utils/i18n';
import { extractApiError, readJson } from '../utils/apiError';

interface EnterpriseLoginGateProps {
  locale: StudioLocale;
  onToggleLocale: () => void;
  hasUsers: boolean;
  adminPasscodeRequired: boolean;
  onSignIn: (email: string, password: string) => Promise<unknown>;
  onBootstrapSuccess: (token: string) => Promise<void> | void;
}

export const EnterpriseLoginGate: React.FC<EnterpriseLoginGateProps> = ({
  locale,
  onToggleLocale,
  hasUsers,
  adminPasscodeRequired,
  onSignIn,
  onBootstrapSuccess,
}) => {
  const isAr = locale === 'ar';
  const [mode, setMode] = useState<'login' | 'bootstrap'>(hasUsers ? 'login' : 'bootstrap');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [workspaceName, setWorkspaceName] = useState('NASEER Engineering Organization');
  const [adminPasscode, setAdminPasscode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const iconPos = isAr ? 'right-3' : 'left-3';
  const inputPad = isAr ? 'pr-10 pl-3' : 'pl-10 pr-3';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (mode === 'login') {
        await onSignIn(email.trim(), password);
      } else {
        const res = await fetch('/api/enterprise/auth/bootstrap', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: email.trim(),
            full_name: fullName.trim() || 'Platform Admin',
            password,
            workspace_name: workspaceName.trim() || 'NASEER Engineering Organization',
            admin_passcode: adminPasscode.trim() || undefined,
          }),
        });
        const data = await readJson(res);
        if (!res.ok || !data?.access_token) {
          throw new Error(extractApiError(data, `Admin setup failed (${res.status})`));
        }
        await onBootstrapSuccess(String(data.access_token));
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذّر تسجيل الدخول.'
            : 'Authentication failed.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="flex min-h-screen w-screen flex-col items-center justify-center bg-slate-950 px-4 py-8 font-['Inter','Cairo',sans-serif] text-slate-100"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-7 shadow-2xl shadow-sky-950/30 backdrop-blur">
        <div className="mb-6 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
              <ShieldCheck className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">
                NASEER Universal CAE Studio
              </h1>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'بوابة الدخول الآمنة لمنصة المحاكاة الهندسية متعددة المستأجرين'
                  : 'Enforced Multi-Tenant Engineering Simulation Portal'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onToggleLocale}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-500/50 hover:text-white"
          >
            <Languages className="h-3.5 w-3.5" />
            {isAr ? 'EN' : 'عربي'}
          </button>
        </div>

        <div className="mb-5 rounded-xl border border-sky-500/20 bg-sky-500/5 px-3.5 py-2.5 text-xs text-sky-200/90">
          <div className="flex items-center gap-2 font-medium text-sky-300">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>
              {mode === 'login'
                ? isAr
                  ? 'تسجيل الدخول إلزامي في وضع الإنتاج المحصّن'
                  : 'Authentication Required (Enforced Production Mode)'
                : isAr
                  ? 'التهيئة الأولى: إنشاء حساب مدير المنصة'
                  : 'First-Time Setup: Bootstrap Platform Admin'}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-slate-400">
            {mode === 'login'
              ? isAr
                ? 'أدخل بيانات حسابك الهندسي للوصول إلى مساحة العمل والمشاريع المعزولة.'
                : 'Sign in with your workspace credentials to access your isolated CAE projects and solvers.'
              : isAr
                ? 'لا يوجد مستخدمون مسجلون بعد. أنشئ حساب المدير الأول لتفعيل النظام.'
                : 'No users exist yet. Create the initial administrator account for this deployment.'}
          </p>
        </div>

        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'bootstrap' && (
            <>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {isAr ? 'الاسم الكامل' : 'Full Name'}
                </label>
                <div className="relative">
                  <User className={`pointer-events-none absolute top-2.5 h-4 w-4 text-slate-500 ${iconPos}`} />
                  <input
                    type="text"
                    required
                    minLength={2}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder={isAr ? 'م. نصير' : 'Lead Engineer'}
                    className={`w-full rounded-lg border border-slate-700 bg-slate-950 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none ${inputPad}`}
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  {isAr ? 'اسم المؤسسة / مساحة العمل' : 'Organization / Workspace'}
                </label>
                <div className="relative">
                  <Building2 className={`pointer-events-none absolute top-2.5 h-4 w-4 text-slate-500 ${iconPos}`} />
                  <input
                    type="text"
                    required
                    value={workspaceName}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                    className={`w-full rounded-lg border border-slate-700 bg-slate-950 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none ${inputPad}`}
                  />
                </div>
              </div>
            </>
          )}

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              {isAr ? 'البريد الإلكتروني' : 'Email Address'}
            </label>
            <div className="relative">
              <Mail className={`pointer-events-none absolute top-2.5 h-4 w-4 text-slate-500 ${iconPos}`} />
              <input
                type="email"
                required
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@naseer-cae.local"
                className={`w-full rounded-lg border border-slate-700 bg-slate-950 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none ${inputPad}`}
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-300">
              {isAr ? 'كلمة المرور' : 'Password'}
            </label>
            <div className="relative">
              <KeyRound className={`pointer-events-none absolute top-2.5 h-4 w-4 text-slate-500 ${iconPos}`} />
              <input
                type="password"
                required
                minLength={mode === 'bootstrap' ? 10 : 1}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className={`w-full rounded-lg border border-slate-700 bg-slate-950 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none ${inputPad}`}
              />
            </div>
          </div>

          {mode === 'bootstrap' && adminPasscodeRequired && (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                {isAr ? 'رمز تأسيس المدير (NASEER_ADMIN_PASSCODE)' : 'Admin Bootstrap Passcode'}
              </label>
              <input
                type="password"
                required
                value={adminPasscode}
                onChange={(e) => setAdminPasscode(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {mode === 'login' ? <LogIn className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
            {submitting
              ? isAr
                ? 'جاري التحقق...'
                : 'Authenticating…'
              : mode === 'login'
                ? isAr
                  ? 'تسجيل الدخول إلى المنصة'
                  : 'Sign In to Studio'
                : isAr
                  ? 'إنشاء حساب المدير والدخول'
                  : 'Create Admin Account & Enter'}
          </button>
        </form>

        {!hasUsers && (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setMode(mode === 'login' ? 'bootstrap' : 'login');
              }}
              className="text-xs text-sky-400 hover:text-sky-300"
            >
              {mode === 'login'
                ? isAr
                  ? 'تأسيس حساب المدير الأول'
                  : 'Switch to Initial Admin Setup'
                : isAr
                  ? 'لديك حساب بالفعل؟ تسجيل الدخول'
                  : 'Already have an account? Sign In'}
            </button>
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2 border-t border-slate-800 pt-4 text-[10px] text-slate-500">
          <span className="rounded bg-slate-800/70 px-2 py-0.5">JWT RBAC Enforced</span>
          <span className="rounded bg-slate-800/70 px-2 py-0.5">Air-Gapped Solvers</span>
          <span className="rounded bg-slate-800/70 px-2 py-0.5">OpenFOAM · CalculiX · ElmerFEM</span>
        </div>
      </div>
    </div>
  );
};