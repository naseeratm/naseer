import {
  PRESET_MATERIALS_LIBRARY,
  type MaterialLibraryItem,
} from '../components/MaterialsDatabaseModal';

export interface WizardFluidOption {
  id: string;
  labelEn: string;
  labelAr: string;
  density: number;
  viscosity: number;
  k: number;
  cp: number;
  vaporPressurePa: number;
  tempDependent: boolean;
}

export interface WizardSolidOption {
  id: string;
  labelEn: string;
  labelAr: string;
  density: number;
  youngModulusPa: number;
  poissonRatio: number;
  yieldMpa: number;
  k: number;
  cp: number;
}

// [T_C, rho (kg/m3), mu (Pa.s), k (W/m.K), cp (J/kg.K), pVap (Pa)]
type ThermoRow = [number, number, number, number, number, number];

// NIST / Incropera liquid water (0 - 100 C)
const WATER_TABLE: ThermoRow[] = [
  [0, 999.8, 1.792e-3, 0.561, 4217, 611],
  [10, 999.7, 1.307e-3, 0.58, 4192, 1228],
  [20, 998.2, 1.002e-3, 0.598, 4182, 2338],
  [25, 997.0, 0.89e-3, 0.607, 4180, 3169],
  [30, 995.6, 0.798e-3, 0.615, 4178, 4246],
  [40, 992.2, 0.653e-3, 0.631, 4179, 7384],
  [50, 988.0, 0.547e-3, 0.644, 4181, 12349],
  [60, 983.2, 0.467e-3, 0.654, 4185, 19940],
  [70, 977.8, 0.404e-3, 0.663, 4190, 31190],
  [80, 971.8, 0.355e-3, 0.67, 4196, 47390],
  [90, 965.3, 0.315e-3, 0.675, 4206, 70140],
  [100, 958.4, 0.282e-3, 0.679, 4216, 101325],
];

// Standard dry air at 1 atm (-20 - 300 C)
const AIR_TABLE: ThermoRow[] = [
  [-20, 1.394, 1.63e-5, 0.0228, 1005, 0],
  [0, 1.292, 1.729e-5, 0.0243, 1006, 0],
  [20, 1.204, 1.825e-5, 0.0259, 1007, 0],
  [25, 1.184, 1.849e-5, 0.0262, 1007, 0],
  [40, 1.127, 1.918e-5, 0.0274, 1007, 0],
  [60, 1.06, 2.008e-5, 0.0288, 1008, 0],
  [80, 0.999, 2.096e-5, 0.0302, 1009, 0],
  [100, 0.946, 2.181e-5, 0.0316, 1011, 0],
  [150, 0.834, 2.387e-5, 0.0351, 1017, 0],
  [200, 0.746, 2.582e-5, 0.0386, 1026, 0],
  [300, 0.616, 2.946e-5, 0.0454, 1045, 0],
];

// ASHRAE Water-Ethylene Glycol 50/50 (-20 - 100 C)
const GLYCOL50_TABLE: ThermoRow[] = [
  [-20, 1092, 16.5e-3, 0.365, 3150, 100],
  [0, 1082, 7.2e-3, 0.388, 3240, 450],
  [20, 1068, 3.4e-3, 0.415, 3320, 1850],
  [40, 1055, 1.95e-3, 0.432, 3410, 5800],
  [60, 1040, 1.22e-3, 0.445, 3500, 15800],
  [80, 1024, 0.82e-3, 0.453, 3590, 37500],
  [100, 1006, 0.59e-3, 0.458, 3680, 81000],
];

function interpTable(table: ThermoRow[], tempC: number) {
  const t = Number.isFinite(tempC) ? tempC : 20;
  if (t <= table[0][0]) {
    const [, density, viscosity, k, cp, vaporPressurePa] = table[0];
    return { density, viscosity, k, cp, vaporPressurePa };
  }
  const last = table[table.length - 1];
  if (t >= last[0]) {
    const [, density, viscosity, k, cp, vaporPressurePa] = last;
    return { density, viscosity, k, cp, vaporPressurePa };
  }
  for (let i = 0; i < table.length - 1; i++) {
    const a = table[i];
    const b = table[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = (t - a[0]) / (b[0] - a[0]);
      const lerp = (x: number, y: number) => x + f * (y - x);
      return {
        density: Number(lerp(a[1], b[1]).toPrecision(4)),
        viscosity: Number(lerp(a[2], b[2]).toPrecision(4)),
        k: Number(lerp(a[3], b[3]).toPrecision(4)),
        cp: Math.round(lerp(a[4], b[4])),
        vaporPressurePa: Math.round(lerp(a[5], b[5])),
      };
    }
  }
  const [, density, viscosity, k, cp, vaporPressurePa] = table[2];
  return { density, viscosity, k, cp, vaporPressurePa };
}

function parseFirstNum(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const m = raw.match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/);
  const v = m ? Number(m[0]) : NaN;
  return Number.isFinite(v) ? v : fallback;
}

function parseModulusPa(raw: string | undefined): number {
  const val = parseFirstNum(raw, 200);
  if (!raw) return 200e9;
  if (/\bGPa\b/i.test(raw)) return val * 1e9;
  if (/\bMPa\b/i.test(raw)) return val * 1e6;
  return val;
}

function parseViscosityPaS(raw: string | undefined): number {
  const val = parseFirstNum(raw, 0.001);
  if (!raw) return 0.001;
  if (/\bmPa|\bcP\b/i.test(raw)) return val * 1e-3;
  return val;
}

const TEMP_CORRELATIONS: Record<string, ThermoRow[]> = {
  water_auto: WATER_TABLE,
  water_20c: WATER_TABLE,
  mat_water_liquid: WATER_TABLE,
  air_auto: AIR_TABLE,
  air_20c: AIR_TABLE,
  mat_air_standard: AIR_TABLE,
  water_glycol_50: GLYCOL50_TABLE,
  mat_water_glycol_50: GLYCOL50_TABLE,
};

export function getWizardFluidCatalog(): WizardFluidOption[] {
  const list: WizardFluidOption[] = [
    {
      id: 'water_auto',
      labelEn: 'Pure Water — Auto Properties ρ(T), μ(T)',
      labelAr: 'ماء نقي — خواص تلقائية حسب درجة الحرارة ρ(T), μ(T)',
      ...interpTable(WATER_TABLE, 25),
      tempDependent: true,
    },
    {
      id: 'air_auto',
      labelEn: 'Dry Air (1 atm) — Auto Properties ρ(T), μ(T)',
      labelAr: 'هواء قياسي — خواص تلقائية حسب درجة الحرارة ρ(T), μ(T)',
      ...interpTable(AIR_TABLE, 25),
      tempDependent: true,
    },
    {
      id: 'water_glycol_50',
      labelEn: 'Water-Glycol 50/50 Coolant — Auto ρ(T), μ(T)',
      labelAr: 'سائل تبريد ماء-غلايكول 50/50 — خواص تلقائية حسب T',
      ...interpTable(GLYCOL50_TABLE, 25),
      tempDependent: true,
    },
  ];

  const skipIds = new Set(['mat_water_liquid', 'mat_air_standard', 'mat_water_glycol_50']);
  for (const item of PRESET_MATERIALS_LIBRARY) {
    if (skipIds.has(item.id)) continue;
    const phase = item.properties.phaseOrType;
    if (phase !== 'Fluid' && phase !== 'Gas') continue;
    list.push({
      id: item.id,
      labelEn: item.nameEn,
      labelAr: item.name,
      density: parseFirstNum(item.properties.density, 998),
      viscosity: parseViscosityPaS(item.properties.viscosity),
      k: parseFirstNum(item.properties.thermalConductivity, 0.5),
      cp: parseFirstNum(item.properties.specificHeat, 2000),
      vaporPressurePa: phase === 'Gas' ? 0 : 1200,
      tempDependent: false,
    });
  }
  return list;
}

export function getWizardSolidCatalog(): WizardSolidOption[] {
  const list: WizardSolidOption[] = [];
  for (const item of PRESET_MATERIALS_LIBRARY) {
    const phase = item.properties.phaseOrType;
    if (phase !== 'Solid' && phase !== 'Composite') continue;
    list.push({
      id: item.id,
      labelEn: item.nameEn,
      labelAr: item.name,
      density: parseFirstNum(item.properties.density, 7850),
      youngModulusPa: parseModulusPa(item.properties.elasticModulus),
      poissonRatio: parseFirstNum(item.properties.poissonRatio, 0.3),
      yieldMpa: parseFirstNum(item.properties.yieldStrength, 250),
      k: parseFirstNum(item.properties.thermalConductivity, 45),
      cp: parseFirstNum(item.properties.specificHeat, 480),
    });
  }
  return list;
}

export function resolveFluidAtTemperature(
  fluidId: string,
  tempC: number,
  catalog: WizardFluidOption[],
): WizardFluidOption {
  const base = catalog.find((f) => f.id === fluidId) || catalog[0];
  const table = TEMP_CORRELATIONS[fluidId];
  if (!table) return base;
  return {
    ...base,
    ...interpTable(table, tempC),
    tempDependent: true,
  };
}

export function resolveSolidById(
  solidId: string,
  catalog: WizardSolidOption[],
  fallbackId = 'mat_aluminum_6061',
): WizardSolidOption {
  return (
    catalog.find((s) => s.id === solidId) ||
    catalog.find((s) => s.id === fallbackId) ||
    catalog[0]
  );
}

export type { MaterialLibraryItem };