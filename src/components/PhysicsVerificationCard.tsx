import React, { useMemo } from 'react';
import { ShieldCheck, AlertTriangle, Activity, Scale } from 'lucide-react';
import type { ThesisProject } from '../types/thesis';
import type { StudioLocale } from '../utils/i18n';
import { extractPhysicsVerification } from '../utils/physicsVerification';

interface PhysicsVerificationCardProps {
  project: ThesisProject;
  locale: StudioLocale;
}

export const PhysicsVerificationCard: React.FC<PhysicsVerificationCardProps> = ({
  project,
  locale,
}) => {
  const isAr = locale === 'ar';
  const verif = useMemo(() => extractPhysicsVerification(project), [project]);

  // Only render when real y+ or structural safety/reaction evidence exists (Mass Balance is already shown separately)
  if (!verif.yPlus && !verif.structural) return null;

  const yPlusBadge = verif.yPlus
    ? verif.yPlus.regime === 'viscous'
      ? {
          cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
          ar: 'طبقة لزجة محلولة بالكامل (y+ ≤ 5)',
          en: 'Viscous Sublayer Resolved (y+ ≤ 5)',
        }
      : verif.yPlus.regime === 'log_law'
        ? {
            cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
            ar: 'نطاق دوال الجدار المثالي (30 ≤ y+ ≤ 300)',
            en: 'Log-Law Wall Function Optimal (30–300)',
          }
        : verif.yPlus.regime === 'buffer'
          ? {
              cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
              ar: 'منطقة انتقالية (Buffer 5–30) — يُفضَّل تنعيم الطبقة الحدية',
              en: 'Buffer Layer (5–30) — Refine Boundary Inflation',
            }
          : {
              cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
              ar: 'شبكة جدار خشنة (y+ > 300) — يلزم تنعيم الجدار',
              en: 'Coarse Wall Mesh (y+ > 300) — Wall Refinement Required',
            }
    : null;

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="rounded-2xl border border-slate-800 bg-slate-950/80 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="flex items-center gap-2 text-xs font-bold text-white">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          <span>
            {isAr
              ? 'بطاقة التحقق الفيزيائي للخبراء (أدلة المحرك الفعلية)'
              : 'Expert Physics Verification Scorecard (Empirical Solver Evidence)'}
          </span>
        </div>
        <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[10px] text-sky-300">
          ASME V&amp;V 20 · ZERO-MOCK
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {verif.yPlus && yPlusBadge && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Activity className="h-3.5 w-3.5 text-cyan-400" />
                {isAr ? 'دقة الطبقة الحدية للجدار (Wall y+)' : 'Wall Boundary Layer Resolution (y+)'}
              </span>
              <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${yPlusBadge.cls}`}>
                {isAr ? yPlusBadge.ar : yPlusBadge.en}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2 font-mono text-xs">
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">y+ min</div>
                <div className="font-bold text-white">{verif.yPlus.min !== null ? verif.yPlus.min.toFixed(2) : '—'}</div>
              </div>
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">y+ avg</div>
                <div className="font-bold text-cyan-300">{verif.yPlus.avg.toFixed(2)}</div>
              </div>
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">y+ max</div>
                <div className="font-bold text-white">{verif.yPlus.max !== null ? verif.yPlus.max.toFixed(2) : '—'}</div>
              </div>
            </div>
          </div>
        )}

        {verif.structural && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Scale className="h-3.5 w-3.5 text-amber-400" />
                {isAr ? 'معامل الأمان الإنشائي واتزان القوى' : 'Structural Safety Factor & Reactions'}
              </span>
              {verif.structural.safetyStatus && (
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                    verif.structural.safetyStatus === 'safe'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : verif.structural.safetyStatus === 'marginal'
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                        : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                  }`}
                >
                  {verif.structural.safetyStatus === 'yielding' && <AlertTriangle className="h-3 w-3" />}
                  {verif.structural.safetyStatus === 'safe'
                    ? isAr ? 'آمن إنشائياً' : 'SAFE'
                    : verif.structural.safetyStatus === 'marginal'
                      ? isAr ? 'هامش أمان محدود' : 'MARGINAL'
                      : isAr ? 'تجاوز حد الخضوع' : 'YIELDING'}
                </span>
              )}
            </div>
            <div className="grid grid-cols-3 gap-2 font-mono text-xs">
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">FoS (σy/σvM)</div>
                <div className="font-bold text-emerald-300">
                  {verif.structural.safetyFactor !== null ? `${verif.structural.safetyFactor.toFixed(2)}x` : '—'}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">σvM max</div>
                <div className="font-bold text-white">
                  {verif.structural.maxVonMisesMpa !== null ? `${verif.structural.maxVonMisesMpa.toFixed(2)} MPa` : '—'}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950 px-2.5 py-1.5">
                <div className="text-[10px] text-slate-400">Max Reaction</div>
                <div className="font-bold text-sky-300">
                  {verif.structural.maxReactionN !== null ? `${verif.structural.maxReactionN.toFixed(1)} N` : '—'}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};