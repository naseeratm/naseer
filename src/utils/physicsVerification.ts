import type { ThesisProject } from '../types/thesis';

export interface YPlusVerification {
  min: number | null;
  avg: number;
  max: number | null;
  regime: 'viscous' | 'buffer' | 'log_law' | 'coarse';
}

export interface StructuralVerification {
  maxVonMisesMpa: number | null;
  yieldStrengthMpa: number | null;
  safetyFactor: number | null;
  safetyStatus: 'safe' | 'marginal' | 'yielding' | null;
  maxReactionN: number | null;
  totalReactionX: number | null;
  totalReactionY: number | null;
  totalReactionZ: number | null;
}

export interface MassBalanceVerification {
  inletKgS: number;
  outletKgS: number;
  errorPct: number;
  status: 'conserved' | 'marginal' | 'unbalanced';
}

export interface PhysicsVerificationSummary {
  hasAnyEvidence: boolean;
  converged: boolean | null;
  yPlus: YPlusVerification | null;
  structural: StructuralVerification | null;
  massBalance: MassBalanceVerification | null;
  sealedKpis: Array<{ label: string; value: string }>;
}

function asFinite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function pickNum(bag: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const n = asFinite(bag[k]);
    if (n !== null) return n;
  }
  return null;
}

function parseYieldMpa(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = raw.match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/);
  if (!m) return null;
  const val = Number(m[0]);
  if (!Number.isFinite(val) || val <= 0) return null;
  if (/\bGPa\b/i.test(raw)) return val * 1000;
  if (/\bPa\b/i.test(raw) && !/\bMPa\b/i.test(raw) && !/\bkPa\b/i.test(raw)) return val / 1e6;
  if (/\bkPa\b/i.test(raw)) return val / 1000;
  return val;
}

export function extractPhysicsVerification(project: ThesisProject | null): PhysicsVerificationSummary {
  const empty: PhysicsVerificationSummary = {
    hasAnyEvidence: false,
    converged: null,
    yPlus: null,
    structural: null,
    massBalance: null,
    sealedKpis: [],
  };
  if (!project?.normalizedSolverResult) return empty;

  const norm = project.normalizedSolverResult;
  const bag: Record<string, unknown> = {
    ...(norm.values || {}),
    ...(norm.integrals || {}),
  };

  // 1. Mass Balance (CFD/CHT)
  let massBalance: MassBalanceVerification | null = null;
  const mIn = pickNum(bag, ['inlet_mass_flow_kg_s']);
  const mOut = pickNum(bag, ['outlet_mass_flow_kg_s']);
  if (mIn !== null && mOut !== null) {
    const refFlow = Math.max(Math.abs(mIn), Math.abs(mOut));
    const errPct =
      pickNum(bag, ['mass_balance_error_percent']) ??
      (refFlow > 1e-12 ? (Math.abs(mIn - mOut) / refFlow) * 100 : 0);
    massBalance = {
      inletKgS: mIn,
      outletKgS: mOut,
      errorPct: errPct,
      status: errPct < 1.0 ? 'conserved' : errPct < 5.0 ? 'marginal' : 'unbalanced',
    };
  }

  // 2. Wall y+ (OpenFOAM postProcessing)
  let yPlus: YPlusVerification | null = null;
  const ypAvg = pickNum(bag, ['y_plus_avg', 'yPlusAvg', 'y_plus_mean']);
  const ypMax = pickNum(bag, ['y_plus_max', 'yPlusMax']);
  const ypMin = pickNum(bag, ['y_plus_min', 'yPlusMin']);
  const ypRef = ypAvg ?? ypMax;
  if (ypRef !== null && ypRef >= 0) {
    const regime: YPlusVerification['regime'] =
      ypRef <= 5 ? 'viscous' : ypRef < 30 ? 'buffer' : ypRef <= 300 ? 'log_law' : 'coarse';
    yPlus = { min: ypMin, avg: ypRef, max: ypMax, regime };
  }

  // 3. Structural Safety Factor & Reaction Forces (CalculiX FEA)
  let maxVonMisesMpa = pickNum(bag, ['max_von_mises_mpa', 'von_mises_max_mpa', 'max_stress_mpa']);
  if (maxVonMisesMpa === null) {
    const stressPa = pickNum(bag, ['max_von_mises_pa', 'max_von_mises', 'von_mises_max', 'max_stress_pa', 'max_stress']);
    if (stressPa !== null) {
      maxVonMisesMpa = Math.abs(stressPa) > 1e4 ? stressPa / 1e6 : stressPa;
    }
  }
  const yieldStrengthMpa = parseYieldMpa(project.material?.yieldStrength);
  const safetyFactor =
    maxVonMisesMpa !== null && maxVonMisesMpa > 1e-9 && yieldStrengthMpa !== null
      ? yieldStrengthMpa / maxVonMisesMpa
      : null;
  const safetyStatus: StructuralVerification['safetyStatus'] =
    safetyFactor === null ? null : safetyFactor >= 1.5 ? 'safe' : safetyFactor >= 1.0 ? 'marginal' : 'yielding';

  const maxReactionN = pickNum(bag, ['max_reaction_n']);
  const totalReactionX = pickNum(bag, ['total_reaction_x_n']);
  const totalReactionY = pickNum(bag, ['total_reaction_y_n']);
  const totalReactionZ = pickNum(bag, ['total_reaction_z_n']);

  const structural: StructuralVerification | null =
    maxVonMisesMpa !== null || maxReactionN !== null
      ? {
          maxVonMisesMpa,
          yieldStrengthMpa,
          safetyFactor,
          safetyStatus,
          maxReactionN,
          totalReactionX,
          totalReactionY,
          totalReactionZ,
        }
      : null;

  // 4. Flat empirical KPIs list for SHA-256 sealing & certificate table
  const sealedKpis: Array<{ label: string; value: string }> = [];
  if (massBalance) {
    sealedKpis.push({ label: 'mass_balance_error_percent', value: `${massBalance.errorPct.toFixed(4)} %` });
  }
  if (yPlus) {
    sealedKpis.push({ label: 'y_plus_avg', value: yPlus.avg.toFixed(2) });
    if (yPlus.max !== null) sealedKpis.push({ label: 'y_plus_max', value: yPlus.max.toFixed(2) });
  }
  if (structural?.maxVonMisesMpa !== null && structural?.maxVonMisesMpa !== undefined) {
    sealedKpis.push({ label: 'max_von_mises_mpa', value: `${structural.maxVonMisesMpa.toFixed(3)} MPa` });
  }
  if (structural?.safetyFactor !== null && structural?.safetyFactor !== undefined) {
    sealedKpis.push({ label: 'factor_of_safety', value: `${structural.safetyFactor.toFixed(2)}x` });
  }
  if (structural?.maxReactionN !== null && structural?.maxReactionN !== undefined) {
    sealedKpis.push({ label: 'max_reaction_force', value: `${structural.maxReactionN.toFixed(2)} N` });
  }

  const seen = new Set(sealedKpis.map((k) => k.label));
  for (const [k, v] of Object.entries(bag)) {
    if (seen.has(k) || sealedKpis.length >= 12) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      sealedKpis.push({ label: k, value: Number(v.toPrecision(5)).toString() });
      seen.add(k);
    }
  }

  return {
    hasAnyEvidence: Boolean(yPlus || structural || massBalance),
    converged: typeof norm.converged === 'boolean' ? norm.converged : null,
    yPlus,
    structural,
    massBalance,
    sealedKpis,
  };
}