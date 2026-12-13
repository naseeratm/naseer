import React, { useEffect, useState } from 'react';
import {
  X,
  BookOpen,
  Printer,
  Factory,
  Box,
  Grid3X3,
  Database,
  Play,
  Award,
  ShieldCheck,
  Cpu,
  CheckCircle2,
} from 'lucide-react';
import type { StudioLocale } from '../utils/i18n';

interface InteractiveUserManualModalProps {
  isOpen: boolean;
  locale: StudioLocale;
  onClose: () => void;
}

type ManualTab = 'workflow' | 'solvers' | 'zeromock';

export const InteractiveUserManualModal: React.FC<InteractiveUserManualModalProps> = ({
  isOpen,
  locale,
  onClose,
}) => {
  const isAr = locale === 'ar';
  const [tab, setTab] = useState<ManualTab>('workflow');

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const steps = [
    {
      num: '01',
      icon: Factory,
      color: 'text-sky-400 border-sky-500/30 bg-sky-500/10',
      titleAr: 'البدء: المعالج الصناعي (3 خطوات) أو مشروع مخصص',
      titleEn: '1. Start: 3-Step Industrial Wizard or Custom Study',
      descAr:
        'اختر أحد المسارات الصناعية الجاهزة (مبادل حراري، مضخة/أنبوب، وعاء ضغط ASME، تبريد بطاريات) لتجهيز المحرك والفيزياء تلقائياً خلال ثوانٍ، أو أنشئ مشروعاً مخصصاً من الصفر.',
      descEn:
        'Pick a turnkey industrial track (Heat Exchanger, Pump/Pipe, ASME Pressure Vessel, Battery Thermal) for instant physics setup, or create a custom study from scratch.',
    },
    {
      num: '02',
      icon: Box,
      color: 'text-cyan-400 border-cyan-500/30 bg-cyan-500/10',
      titleAr: 'الهندسة (Geometry): تصميمك الخاص (.STEP / .STL) أو الأبعاد القياسية',
      titleEn: '2. Geometry: Your Custom CAD (.STEP / .STL) or Parametric Domain',
      descAr:
        'ارفع ملف تصميمك البحثي أو الصناعي مباشرةً داخل الخطوة 2 من المعالج أو من لوحة Geometry. تقوم المنصة بفحص المجسّم عبر OpenCASCADE والتحقق من الوحدات والأسطح.',
      descEn:
        'Upload your SolidWorks/CAD file directly inside Wizard Step 2 or the Geometry panel. OpenCASCADE inspects topology, units, and surfaces automatically.',
    },
    {
      num: '03',
      icon: Grid3X3,
      color: 'text-indigo-400 border-indigo-500/30 bg-indigo-500/10',
      titleAr: 'توليد الشبكة ثلاثية الأبعاد (Gmsh 3D Mesh)',
      titleEn: '3. 3D Mesh Generation (Gmsh)',
      descAr:
        'ولّد شبكة رباعية أو سداسية مع طبقات حدية (Inflation Layers) لجريان الموائع أو عناصر تربيعية (C3D10) للتحليل الإنشائي، مع قراءة حقيقية لجودة العناصر (Skewness / Orthogonality).',
      descEn:
        'Generate tetrahedral/hexahedral meshes with boundary inflation layers for CFD or 2nd-order C3D10 elements for FEA, reporting empirical mesh quality metrics.',
    },
    {
      num: '04',
      icon: Database,
      color: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
      titleAr: 'مكتبة المواد (38+ مادة) والحارس الفيزيائي قبل التشغيل',
      titleEn: '4. Materials Library (38+ Presets) & Pre-Flight Physics Guard',
      descAr:
        'اختر من 38 مادة صناعية وبحثية (معادن، زيوت، مبردات R134a/R410A، موائع نانوية Al₂O₃/CuO/TiO₂، مواد PCM) أو أضف محلولك الخاص يدوياً. يراجع الحارس الفيزيائي رقم رينولدز Re وكورانت Co والشبكة ويصلح أي تعارض بضغطة زر.',
      descEn:
        'Select from 38 standard industrial & research materials (alloys, oils, refrigerants, nanofluids, PCMs) or add custom materials. The Pre-Flight Guard checks Re, Co, and mesh resolution with 1-click Auto-Fix.',
    },
    {
      num: '05',
      icon: Play,
      color: 'text-amber-400 border-amber-500/30 bg-amber-500/10',
      titleAr: 'التشغيل الحي، التشخيص الذاتي، ومقارن التصاميم A/B',
      titleEn: '5. Live Solver Execution, Auto-Heal & A/B Design Comparator',
      descAr:
        'تُنفّذ المحاكاة فعلياً داخل حاويات معزولة (OpenFOAM / CalculiX / ElmerFEM) مع بث حي للسجلات والتقارب. عند الحاجة، يقترح التشخيص الذاتي الإصلاح، وتتيح الدراسة البارامترية مقارنة التصاميم (% Δ) واعتماد الفائز.',
      descEn:
        'Simulations execute live inside isolated containers (OpenFOAM / CalculiX / ElmerFEM) with real-time SSE logs. Auto-Heal diagnoses divergence, and Parametric Sweep compares A/B designs (% Δ) to apply the winner.',
    },
    {
      num: '06',
      icon: Award,
      color: 'text-violet-400 border-violet-500/30 bg-violet-500/10',
      titleAr: 'النتائج ثلاثية الأبعاد وشهادة الاعتماد الهندسي (SHA-256)',
      titleEn: '6. 3D Post-Processing & Certified Engineering Dossier (SHA-256)',
      descAr:
        'استعرض الكنتورات ثلاثية الأبعاد والمنحنيات الرقمية، ثم صدّر شهادة اعتماد هندسي رسمية (PDF) ممهورة ببصمة تشفير SHA-256 حقيقية للنتائج والمدخلات.',
      descEn:
        'Inspect 3D VTK contours and quantitative profiles, then export a print-ready Certified Engineering Dossier (PDF) sealed with a live SHA-256 cryptographic fingerprint.',
    },
  ];

  const handlePrintManual = () => {
    const win = window.open('', '_blank', 'width=960,height=780');
    if (!win) return;
    const dir = isAr ? 'rtl' : 'ltr';
    const title = isAr ? 'دليل الباحث والمهندس — منصة NASEER CAE' : 'Researcher & Engineer User Manual — NASEER CAE';
    const rowsHtml = steps
      .map(
        (s) => `
      <div style="border:1px solid #cbd5e1;border-radius:10px;padding:14px 16px;margin-bottom:12px;page-break-inside:avoid;">
        <div style="font-weight:700;font-size:14px;color:#0f172a;margin-bottom:6px;">[${s.num}] ${isAr ? s.titleAr : s.titleEn}</div>
        <div style="font-size:12.5px;line-height:1.7;color:#334155;">${isAr ? s.descAr : s.descEn}</div>
      </div>`,
      )
      .join('');

    win.document.write(`<!doctype html>
<html lang="${isAr ? 'ar' : 'en'}" dir="${dir}">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, -apple-system, 'Segoe UI', Tahoma, sans-serif; color: #0f172a; padding: 28px; max-width: 860px; margin: 0 auto; }
    h1 { font-size: 20px; margin: 0 0 6px; }
    .sub { font-size: 12px; color: #475569; margin-bottom: 18px; border-bottom: 2px solid #0284c7; padding-bottom: 10px; }
    .badge { display:inline-block; background:#e0f2fe; color:#0369a1; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:600; margin-inline-end:6px; }
    .footer { margin-top: 22px; font-size: 11px; color: #64748b; border-top: 1px solid #cbd5e1; padding-top: 10px; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <div class="sub">
    <span class="badge">OpenFOAM v2406</span>
    <span class="badge">CalculiX FEA</span>
    <span class="badge">Gmsh 3D</span>
    <span class="badge">ElmerFEM</span>
    <span class="badge">Zero-Mock Verified</span>
  </div>
  ${rowsHtml}
  <div class="footer">${
    isAr
      ? 'تم توليد هذا الدليل مباشرةً من منصة NASEER Universal CAE Studio — جميع الحسابات والنتائج تخضع لسياسة صفر بيانات وهمية (Zero-Mock) ومعايير ASME V&V 20.'
      : 'Generated directly from NASEER Universal CAE Studio — All simulations follow strict Zero-Mock empirical integrity and ASME V&V 20 standards.'
  }</div>
</body>
</html>`);
    win.document.close();
    setTimeout(() => {
      win.focus();
      win.print();
    }, 250);
  };

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
              <BookOpen className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">
                {isAr ? 'دليل الباحث ومهندس المصنع التفاعلي' : 'Interactive Researcher & Factory Engineer Manual'}
              </h2>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'خريطة العمل الكاملة خطوة بخطوة داخل منصة NASEER Universal CAE Studio'
                  : 'Complete step-by-step workflow reference for NASEER Universal CAE Studio'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrintManual}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25"
            >
              <Printer className="h-3.5 w-3.5" />
              <span>{isAr ? 'طباعة / حفظ PDF' : 'Print / Save PDF'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-2 border-b border-slate-800 bg-slate-950/60 px-6 py-2.5 text-xs">
          {[
            { id: 'workflow' as ManualTab, ar: 'تسلسل العمل (6 محطات)', en: '6-Stage Workflow' },
            { id: 'solvers' as ManualTab, ar: 'المحركات والخدمات المتاحة', en: 'Solvers & Capabilities' },
            { id: 'zeromock' as ManualTab, ar: 'سياسة الدقة والاعتماد (Zero-Mock)', en: 'Zero-Mock & ASME V&V 20' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-lg px-3 py-1.5 font-semibold transition ${
                tab === t.id
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              {isAr ? t.ar : t.en}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {tab === 'workflow' && (
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              {steps.map((s) => {
                const Icon = s.icon;
                return (
                  <div
                    key={s.num}
                    className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 transition hover:border-slate-700"
                  >
                    <div className="mb-2.5 flex items-center justify-between">
                      <div className={`flex h-9 w-9 items-center justify-center rounded-lg border ${s.color}`}>
                        <Icon className="h-4 w-4" />
                      </div>
                      <span className="font-mono text-xs font-bold text-slate-500">STEP {s.num}</span>
                    </div>
                    <h3 className="text-xs font-bold text-white">{isAr ? s.titleAr : s.titleEn}</h3>
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                      {isAr ? s.descAr : s.descEn}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {tab === 'solvers' && (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {[
                  {
                    name: 'OpenFOAM v2406',
                    roleAr: 'ميكانيكا الموائع (CFD) وانتقال الحرارة المقترن (CHT) والمناطق الدوارة (MRF) ومتعدد الأطوار (VOF)',
                    roleEn: 'Incompressible/Compressible CFD, Conjugate Heat Transfer (CHT), MRF Rotating Zones, Multiphase VOF.',
                  },
                  {
                    name: 'CalculiX (ccx)',
                    roleAr: 'التحليل الإنشائي ثلاثي الأبعاد (C3D10)، الإجهاد، اللدونة اللاخطية، الترددات الطبيعية، التبعج، والتوصيل الحراري',
                    roleEn: '3D Static/Nonlinear/Plastic FEA (C3D10), Modal Dynamics, Linear Buckling, and Steady/Transient Thermal.',
                  },
                  {
                    name: 'Gmsh + OpenCASCADE',
                    roleAr: 'استيراد وفحص مجسمات .STEP/.IGES/.STL وتوليد شبيكات ثلاثية الأبعاد مع فحص الجودة',
                    roleEn: 'Native B-Rep CAD import (.STEP/.IGES/.STL), fluid extraction, and 3D tetrahedral/hexahedral meshing.',
                  },
                  {
                    name: 'ElmerFEM',
                    roleAr: 'تحليل المجالات الكهرومغناطيسية (Electrostatics / Magnetostatics / Eddy Current) والصوتيات (Helmholtz)',
                    roleEn: 'Electromagnetics (Electrostatics, Magnetostatics, Eddy Currents) and Acoustics (Helmholtz Wave).',
                  },
                ].map((eng) => (
                  <div key={eng.name} className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                    <div className="flex items-center gap-2 font-mono text-xs font-bold text-sky-300">
                      <Cpu className="h-4 w-4" />
                      <span>{eng.name}</span>
                    </div>
                    <p className="mt-1.5 leading-relaxed text-slate-300">{isAr ? eng.roleAr : eng.roleEn}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'zeromock' && (
            <div className="space-y-3 text-xs leading-relaxed text-slate-300">
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
                <div className="flex items-center gap-2 font-bold text-emerald-300">
                  <ShieldCheck className="h-4 w-4" />
                  <span>
                    {isAr
                      ? 'الالتزام الصارم بقاعدة صفر بيانات وهمية (Strict Zero-Mock Policy)'
                      : 'Strict Zero-Mock Empirical Integrity Policy'}
                  </span>
                </div>
                <p className="mt-1.5 text-emerald-100/85">
                  {isAr
                    ? 'لا تولّد المنصة أي أرقام أو منحنيات أو شهادات افتراضية. كل قيمة ضغط أو حرارة أو إجهاد أو رقم نسلت تُستخرج حصراً من المخرجات الفعلية للمحرك الهندسي وتُوثّق ببصمة تشفير SHA-256.'
                    : 'The studio never fabricates KPIs, contours, or certificates. Every pressure, temperature, stress, or Nusselt value is parsed strictly from real solver outputs and sealed with a SHA-256 hash.'}
                </p>
              </div>
              <ul className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                {[
                  isAr
                    ? 'عزل كامل للبيانات بين الباحثين والمصانع عبر صلاحيات JWT RBAC ومساحات عمل مستقلة.'
                    : 'Strict multi-tenant isolation via JWT RBAC and workspace-scoped projects.',
                  isAr
                    ? 'تنفيذ المحركات داخل حاويات معزولة (Air-Gapped Sandboxed Workers) بحدود ذاكرة ومعالج آمنة.'
                    : 'Air-gapped sandboxed solver execution with enforced CPU, memory, and file-size guardrails.',
                  isAr
                    ? 'التحقق من استقلالية الشبكة (Roache GCI) ومقارنة المعايير القياسية وفق ASME V&V 20.'
                    : 'Grid Convergence Index (Roache GCI) and ASME V&V 20 benchmark verification support.',
                ].map((item) => (
                  <li key={item} className="flex items-start gap-2">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};