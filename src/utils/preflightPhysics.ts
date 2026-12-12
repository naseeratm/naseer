import {
  isCfdFamily,
  isFiniteNumberString,
  isStructuralFamily,
  isThermalFamily,
  type SimulationInputs,
} from '../types/studio';

export type PreFlightSeverity = 'critical' | 'warning' | 'info';

export interface PreFlightIssue {
  id: string;
  severity: PreFlightSeverity;
  titleEn: string;
  titleAr: string;
  detailEn: string;
  detailAr: string;
  fixLabelEn?: string;
  fixLabelAr?: string;
  patch?: Partial<SimulationInputs>;
}

export interface PreFlightReport {
  status: 'ready' | 'warning' | 'critical';
  issues: PreFlightIssue[];
  metrics: {
    reynolds?: number;
    courant?: number;
    estimatedCells?: number;
    minDim?: number;
  };
}

export function evaluatePreFlightPhysics(inputs: SimulationInputs): PreFlightReport {
  const issues: PreFlightIssue[] = [];
  const metrics: PreFlightReport['metrics'] = {};

  const num = (v: string): number | null => (isFiniteNumberString(v) ? Number(v) : null);

  const lx = num(inputs.widthX);
  const ly = num(inputs.heightY);
  const lz = num(inputs.depthZ);
  const dx = num(inputs.meshSize);

  const dims = [lx, ly, lz].filter((d): d is number => d !== null && d > 0);
  const minDim = dims.length > 0 ? Math.min(...dims) : null;
  if (minDim !== null) metrics.minDim = minDim;

  // 1. Mesh resolution vs geometry dimensions + cell budget check
  if (dx !== null && dx > 0 && minDim !== null && !inputs.externalAero) {
    if (dx > minDim / 3) {
      const targetDx = Number((minDim / 10).toPrecision(3));
      issues.push({
        id: 'mesh_too_coarse',
        severity: 'critical',
        titleEn: 'Mesh element size is too coarse for domain thickness',
        titleAr: 'حجم عنصر الشبكة كبير جداً مقارنةً بأصغر بُعد هندسي',
        detailEn: `Mesh size (${dx} m) gives fewer than 3 cells across the smallest dimension (${minDim} m), causing severe discretization error or solver failure.`,
        detailAr: `حجم الشبكة (${dx} م) يولّد أقل من 3 خلايا عبر أصغر بُعد (${minDim} م)، مما يسبب خطأً عددياً كبيراً أو فشل الحل.`,
        fixLabelEn: `Refine to ${targetDx} m`,
        fixLabelAr: `تنعيم إلى ${targetDx} م`,
        patch: { meshSize: String(targetDx) },
      });
    } else if (lx && ly) {
      const estCells =
        lz && lz > 0
          ? Math.round((lx / dx) * (ly / dx) * (lz / dx))
          : Math.round((lx / dx) * (ly / dx));
      metrics.estimatedCells = estCells;
      if (estCells > 600000) {
        const vol = lz && lz > 0 ? lx * ly * lz : lx * ly;
        const safeDx =
          lz && lz > 0
            ? Number(Math.cbrt(vol / 60000).toPrecision(3))
            : Number(Math.sqrt(vol / 60000).toPrecision(3));
        issues.push({
          id: 'mesh_too_dense',
          severity: 'warning',
          titleEn: `Very high estimated cell count (~${(estCells / 1000).toFixed(0)}k cells)`,
          titleAr: `عدد خلايا تقديري مرتفع جداً (~${(estCells / 1000).toFixed(0)} ألف خلية)`,
          detailEn: `Fine mesh (${dx} m) may require heavy RAM and long solve time on a single worker.`,
          detailAr: `الشبكة الدقيقة (${dx} م) قد تستهلك ذاكرة عالية ووقت حل طويل على عامل واحد.`,
          fixLabelEn: `Balance to ${safeDx} m (~60k cells)`,
          fixLabelAr: `موازنة إلى ${safeDx} م`,
          patch: { meshSize: String(safeDx) },
        });
      }
    }
  }

  // 2. CFD Reynolds number vs Turbulence model + Transient Courant (CFL) check
  if (isCfdFamily(inputs.simulationType)) {
    const u = num(inputs.velocity);
    const rho = num(inputs.fluidDensity);
    const mu = num(inputs.dynamicViscosity);

    if (u !== null && rho !== null && rho > 0 && mu !== null && mu > 0 && ly !== null && ly > 0) {
      const dh = lz && lz > 0 ? (2 * ly * lz) / (ly + lz) : ly;
      const re = (rho * Math.abs(u) * dh) / mu;
      metrics.reynolds = re;

      if (re > 4000 && inputs.turbulenceModel === 'laminar') {
        issues.push({
          id: 're_turbulent_laminar_mismatch',
          severity: 'warning',
          titleEn: `Turbulent flow detected (Re ≈ ${Math.round(re).toLocaleString()}) with Laminar solver`,
          titleAr: `الجريان مضطرب (Re ≈ ${Math.round(re).toLocaleString()}) بينما النموذج المختار صفحي (Laminar)`,
          detailEn: 'Running a laminar model above Re = 4,000 underpredicts wall shear/heat transfer and can oscillate or diverge.',
          detailAr: 'تشغيل نموذج صفحي عند Re > 4000 يعطي نتائج غير دقيقة للضغط والحرارة وقد يسبب تباعد الحل.',
          fixLabelEn: 'Switch to k-ω SST + 5 boundary layers',
          fixLabelAr: 'تفعيل k-ω SST مع 5 طبقات حدية',
          patch: {
            turbulenceModel: 'kOmegaSST',
            inflationLayers: inputs.inflationLayers || '5',
          },
        });
      } else if (re > 0 && re < 1800 && inputs.turbulenceModel && inputs.turbulenceModel !== 'laminar') {
        issues.push({
          id: 're_laminar_turbulent_mismatch',
          severity: 'info',
          titleEn: `Laminar regime (Re ≈ ${Math.round(re)}) using ${inputs.turbulenceModel}`,
          titleAr: `نظام الجريان صفحي (Re ≈ ${Math.round(re)}) مع نموذج اضطراب (${inputs.turbulenceModel})`,
          detailEn: 'For Re < 1,800, switching to laminar avoids artificial turbulent viscosity and solves faster.',
          detailAr: 'عند Re < 1800 يفضَّل النموذج الصفحي لتجنب اللزوجة الاضطرابية الاصطناعية وتسريع الحل.',
          fixLabelEn: 'Switch to Laminar',
          fixLabelAr: 'التحويل إلى Laminar',
          patch: { turbulenceModel: 'laminar' },
        });
      }
    }

    // Transient CFL Check
    if (inputs.timeMode === 'transient' && u !== null && Math.abs(u) > 0 && dx !== null && dx > 0) {
      const dt = num(inputs.timeStep);
      if (dt !== null && dt > 0) {
        const co = (Math.abs(u) * dt) / dx;
        metrics.courant = co;
        if (co > 1.0 && !inputs.adaptiveTimeStepping) {
          const safeDt = Number(((0.6 * dx) / Math.abs(u)).toPrecision(3));
          issues.push({
            id: 'cfl_exceeds_one',
            severity: 'warning',
            titleEn: `Courant number Co ≈ ${co.toFixed(2)} exceeds stability limit (1.0)`,
            titleAr: `رقم كورانت (Co ≈ ${co.toFixed(2)}) يتجاوز حد الاستقرار العددي (1.0)`,
            detailEn: 'A fixed time step with Co > 1.0 can cause transient OpenFOAM divergence. Enable adaptive time stepping or reduce Δt.',
            detailAr: 'خطوة زمنية ثابتة عند Co > 1.0 قد تسبب انفجار الحل العابر. يُنصح بتفعيل الخطوة الزمنية التكيفية أو تصغير Δt.',
            fixLabelEn: `Enable Adaptive Δt (${safeDt} s, maxCo=0.8)`,
            fixLabelAr: `تفعيل Δt التكيفي (${safeDt} ث)`,
            patch: {
              adaptiveTimeStepping: true,
              maxCo: '0.8',
              timeStep: String(safeDt),
            },
          });
        }
      }
    }

    // Under-relaxation stability check for steady CFD
    const relP = num(inputs.relaxationP);
    const relU = num(inputs.relaxationU);
    if (inputs.timeMode === 'steady' && ((relP !== null && relP > 0.7) || (relU !== null && relU > 0.9))) {
      issues.push({
        id: 'high_relaxation',
        severity: 'warning',
        titleEn: 'Aggressive under-relaxation factors may destabilize SIMPLE solver',
        titleAr: 'معاملات الاسترخاء مرتفعة وقد تسبب تذبذب محلل SIMPLE',
        detailEn: 'Recommended industrial defaults for stable steady convergence are α_p = 0.3 and α_U = 0.7.',
        detailAr: 'القيم الصناعية المستقرة للتقارب هي α_p = 0.3 و α_U = 0.7.',
        fixLabelEn: 'Apply stable α_p=0.3, α_U=0.7',
        fixLabelAr: 'ضبط α_p=0.3 و α_U=0.7',
        patch: { relaxationP: '0.3', relaxationU: '0.7', relaxationT: '0.7' },
      });
    }
  }

  // 3. Structural FEA checks (Element order & Nonlinear plasticity)
  if (isStructuralFamily(inputs.simulationType)) {
    if (inputs.elementOrder === '1') {
      issues.push({
        id: 'fea_linear_tet_locking',
        severity: 'info',
        titleEn: 'Linear 1st-order elements selected (shear locking risk in bending)',
        titleAr: 'تم اختيار عناصر خطية من الدرجة الأولى (أقل دقة في الانحناء)',
        detailEn: 'Quadratic 2nd-order elements (C3D10) significantly improve von Mises stress accuracy for structural & pressure-vessel studies.',
        detailAr: 'العناصر التربيعية من الدرجة الثانية (C3D10) ترفع دقة إجهاد فون ميزس بشكل كبير في التحليل الإنشائي وأوعية الضغط.',
        fixLabelEn: 'Upgrade to 2nd-Order (C3D10)',
        fixLabelAr: 'الترقية للدرجة الثانية (C3D10)',
        patch: { elementOrder: '2' },
      });
    }
    if (inputs.materialModel === 'plastic' && !inputs.nonlinear) {
      issues.push({
        id: 'fea_plastic_requires_nonlinear',
        severity: 'warning',
        titleEn: 'Elasto-plastic material selected without Nonlinear solver mode',
        titleAr: 'تم اختيار سلوك لدن (Plastic) دون تفعيل الحل اللاخطي (Nonlinear)',
        detailEn: 'CalculiX requires nonlinear iterative stepping (*STEP, NLGEOM / plastic increments) for accurate yielding.',
        detailAr: 'يتطلب CalculiX تفعيل الحل اللاخطي لحساب منطقة الخضوع واللدونة بدقة.',
        fixLabelEn: 'Enable Nonlinear Mode',
        fixLabelAr: 'تفعيل الحل اللاخطي',
        patch: { nonlinear: true },
      });
    }
  }

  // 4. Temperature physical validity check
  if (isThermalFamily(inputs.simulationType) || isCfdFamily(inputs.simulationType)) {
    const tVal = num(inputs.temperature);
    if (tVal !== null) {
      if (inputs.temperatureUnit === 'K' && tVal <= 0) {
        issues.push({
          id: 'invalid_kelvin',
          severity: 'critical',
          titleEn: 'Absolute temperature in Kelvin must be strictly positive (> 0 K)',
          titleAr: 'درجة الحرارة بالكلفن يجب أن تكون موجبة تماماً (> 0 K)',
          detailEn: `Entered temperature (${tVal} K) is physically impossible. Did you mean ${tVal} °C (${(tVal + 273.15).toFixed(2)} K)?`,
          detailAr: `القيمة المدخلة (${tVal} K) غير ممكنة فيزيائياً. هل تقصد 293.15 K (20 °C)؟`,
          fixLabelEn: 'Set 293.15 K (20 °C)',
          fixLabelAr: 'ضبط إلى 293.15 K',
          patch: { temperature: '293.15', temperatureUnit: 'K' },
        });
      }
    }
  }

  const hasCritical = issues.some((i) => i.severity === 'critical');
  const hasWarning = issues.some((i) => i.severity === 'warning');
  const status: PreFlightReport['status'] = hasCritical ? 'critical' : hasWarning ? 'warning' : 'ready';

  return { status, issues, metrics };
}