import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Flame,
  Droplets,
  Shield,
  Cpu,
  ArrowRight,
  ArrowLeft,
  CheckCircle2,
  Factory,
  Gauge,
  AlertTriangle,
  Sliders,
  Upload,
  FileBox,
  Trash2,
} from 'lucide-react';
import type { ThesisProject, MaterialProperties, BoundaryCondition } from '../types/thesis';
import {
  DEFAULT_SIMULATION_INPUTS,
  getMissingSimulationInputs,
  type SimulationInputs,
  type SimulationTypeOption,
} from '../types/studio';
import type { StudioLocale } from '../utils/i18n';
import {
  getWizardFluidCatalog,
  getWizardSolidCatalog,
  resolveFluidAtTemperature,
  resolveSolidById,
} from '../utils/thermophysicalProperties';

export type IndustrialTrackId =
  | 'heat_exchanger'
  | 'pump_pipe'
  | 'pressure_vessel'
  | 'battery_thermal';

interface IndustrialTurnkeyWizardProps {
  isOpen: boolean;
  locale: StudioLocale;
  onClose: () => void;
  onCreateIndustrialProject: (
    project: ThesisProject,
    inputs: SimulationInputs,
    cadAsset?: { name: string; base64: string } | null,
  ) => void | Promise<void>;
}

type MeshQualityTier = 'fast' | 'standard' | 'fine';

const MESH_DIVISOR: Record<MeshQualityTier, number> = {
  fast: 14,
  standard: 22,
  fine: 32,
};

export const IndustrialTurnkeyWizard: React.FC<IndustrialTurnkeyWizardProps> = ({
  isOpen,
  locale,
  onClose,
  onCreateIndustrialProject,
}) => {
  const isAr = locale === 'ar';
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [track, setTrack] = useState<IndustrialTrackId>('heat_exchanger');
  const [caseTitle, setCaseTitle] = useState('');
  const [meshTier, setMeshTier] = useState<MeshQualityTier>('standard');
  const [customCad, setCustomCad] = useState<{ name: string; base64: string; sizeKb: number } | null>(null);
  const [cadReadError, setCadReadError] = useState<string | null>(null);

  const handleCustomCadSelected = (file: File | null) => {
    setCadReadError(null);
    if (!file) return;
    if (file.size > 80 * 1024 * 1024) {
      setCadReadError(isAr ? 'حجم ملف CAD يتجاوز 80 ميجابايت.' : 'CAD file exceeds 80 MB limit.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const b64 = raw.includes(',') ? raw.split(',')[1] : raw;
      setCustomCad({ name: file.name, base64: b64, sizeKb: Math.max(1, Math.round(file.size / 1024)) });
    };
    reader.onerror = () => {
      setCadReadError(isAr ? 'تعذر قراءة ملف CAD.' : 'Failed to read CAD file.');
    };
    reader.readAsDataURL(file);
  };

  // Track 1: Heat Exchanger / Cooling Channel
  const [hxLength, setHxLength] = useState('0.50');
  const [hxHeight, setHxHeight] = useState('0.04');
  const [hxDepth, setHxDepth] = useState('0.04');
  const [hxVelocity, setHxVelocity] = useState('1.2');
  const [hxInletTempC, setHxInletTempC] = useState('25');
  const [hxHeatFlux, setHxHeatFlux] = useState('25000');
  const [hxMultiRegion, setHxMultiRegion] = useState(false);
  const [hxSolidThickness, setHxSolidThickness] = useState('0.005');
  const fluidCatalog = useMemo(() => getWizardFluidCatalog(), []);
  const solidCatalog = useMemo(() => getWizardSolidCatalog(), []);
  const [hxFluidId, setHxFluidId] = useState('water_auto');
  const [hxSolidId, setHxSolidId] = useState('mat_aluminum_6061');

  // Track 2: Pump / Valve / Pipe Network
  const [pipeLength, setPipeLength] = useState('1.00');
  const [pipeDiameter, setPipeDiameter] = useState('0.10');
  const [pipeVelocity, setPipeVelocity] = useState('2.5');
  const [pipePressurePa, setPipePressurePa] = useState('150000');
  const [pipeFluidId, setPipeFluidId] = useState('water_auto');
  const [pipeTempC, setPipeTempC] = useState('25');
  const [pipeMrfEnabled, setPipeMrfEnabled] = useState(false);
  const [pipeMrfRpm, setPipeMrfRpm] = useState('1450');

  // Track 3: Pressure Vessel / Structural Safety
  const [pvLength, setPvLength] = useState('1.20');
  const [pvHeight, setPvHeight] = useState('0.20');
  const [pvDepth, setPvDepth] = useState('0.20');
  const [pvPressureMpa, setPvPressureMpa] = useState('2.5');
  const [pvSupport, setPvSupport] = useState<'cantilever' | 'simply_supported' | 'fixed_both'>('fixed_both');
  const [pvSolidId, setPvSolidId] = useState('mat_sa516_gr70');
  const [pvNonlinearPlastic, setPvNonlinearPlastic] = useState(false);

  // Track 4: Battery / Power Electronics Thermal
  const [batWidth, setBatWidth] = useState('0.24');
  const [batHeight, setBatHeight] = useState('0.12');
  const [batDepth, setBatDepth] = useState('0.04');
  const [batAmbientC, setBatAmbientC] = useState('25');
  const [batHotSideC, setBatHotSideC] = useState('65');
  const [batHeatFlux, setBatHeatFlux] = useState('8000');
  const [batConvectionH, setBatConvectionH] = useState('120');
  const [batSolidId, setBatSolidId] = useState('mat_aluminum_6061');
  const [batTransient, setBatTransient] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const tracks = useMemo(
    () => [
      {
        id: 'heat_exchanger' as IndustrialTrackId,
        icon: Flame,
        accent: 'border-orange-500/40 bg-orange-500/10 text-orange-300',
        badge: 'OpenFOAM CHT',
        titleEn: 'Heat Exchanger & Cooling Channel',
        titleAr: 'المبادلات الحرارية وقنوات التبريد',
        descEn: 'Compute pressure drop ΔP, wall temperatures, heat transfer coefficient h, and Nusselt number Nu.',
        descAr: 'حساب هبوط الضغط ΔP، توزيع درجات الحرارة، معامل انتقال الحرارة h، ورقم نسلت Nu.',
        standard: 'ASME V&V 20 · TEMA',
      },
      {
        id: 'pump_pipe' as IndustrialTrackId,
        icon: Droplets,
        accent: 'border-sky-500/40 bg-sky-500/10 text-sky-300',
        badge: 'OpenFOAM CFD + MRF',
        titleEn: 'Pumps, Valves & Pipe Networks',
        titleAr: 'المضخات والصمامات وشبكات الأنابيب',
        descEn: 'Internal turbulent flow, hydraulic head loss, cavitation margin, and optional rotating impeller (MRF).',
        descAr: 'الجريان المضطرب الداخلي، الفقد الهيدروليكي، هامش الأمان ضد التكهّف، مع خيار البشارة الدوّارة (MRF).',
        standard: 'ISO 9906 · ASME PTC 8.2',
      },
      {
        id: 'pressure_vessel' as IndustrialTrackId,
        icon: Shield,
        accent: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
        badge: 'CalculiX 3D FEA',
        titleEn: 'ASME Pressure Vessels & Structural Safety',
        titleAr: 'أوعية الضغط والهياكل الميكانيكية (ASME)',
        descEn: '3D quadratic C3D10 finite elements for von Mises stress, deflection, plasticity, and Factor of Safety.',
        descAr: 'عناصر محددة ثلاثية الأبعاد (C3D10) لإجهاد فون ميزس، التشوه، اللدونة، ومعامل الأمان الهندسي.',
        standard: 'ASME BPVC Sec. VIII',
      },
      {
        id: 'battery_thermal' as IndustrialTrackId,
        icon: Cpu,
        accent: 'border-violet-500/40 bg-violet-500/10 text-violet-300',
        badge: 'CalculiX Thermal',
        titleEn: 'Battery Pack & Electronics Cooling',
        titleAr: 'الإدارة الحرارية للبطاريات والإلكترونيات',
        descEn: 'Steady or transient thermal conduction + convection cooling to prevent hotspots and thermal runaway.',
        descAr: 'تحليل التوصيل والحمل الحراري المستقر أو العابر لمنع النقاط الساخنة والانهيار الحراري.',
        standard: 'IEC 62660 · JEDEC',
      },
    ],
    [],
  );

  // Compute deterministic physics configuration & pre-flight analytical estimates (ZERO fabricated solver results)
  const liveFluidEval = useMemo(() => {
    if (track === 'heat_exchanger') {
      const t = Number.isFinite(Number(hxInletTempC)) ? Number(hxInletTempC) : 25;
      return { tempC: t, fluid: resolveFluidAtTemperature(hxFluidId, t, fluidCatalog) };
    }
    if (track === 'pump_pipe') {
      const t = Number.isFinite(Number(pipeTempC)) ? Number(pipeTempC) : 25;
      return { tempC: t, fluid: resolveFluidAtTemperature(pipeFluidId, t, fluidCatalog) };
    }
    return null;
  }, [track, hxFluidId, hxInletTempC, pipeFluidId, pipeTempC, fluidCatalog]);

  const generated = useMemo(() => {
    const div = MESH_DIVISOR[meshTier];
    const cleanNum = (v: string, fallback: number) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };

    if (track === 'heat_exchanger') {
      const L = cleanNum(hxLength, 0.5);
      const H = cleanNum(hxHeight, 0.04);
      const W = cleanNum(hxDepth, 0.04);
      const U = cleanNum(hxVelocity, 1.2);
      const tinC = Number.isFinite(Number(hxInletTempC)) ? Number(hxInletTempC) : 25;
      const tinK = Number((tinC + 273.15).toFixed(2));
      const qFlux = cleanNum(hxHeatFlux, 25000);
      const fluid = resolveFluidAtTemperature(hxFluidId, tinC, fluidCatalog);
      const solid = resolveSolidById(hxSolidId, solidCatalog, 'mat_aluminum_6061');
      const dh = (2 * H * W) / (H + W);
      const re = (fluid.density * U * dh) / fluid.viscosity;
      const isTurbulent = re >= 2300;
      const turbModel = isTurbulent ? 'kOmegaSST' : 'laminar';
      const meshSize = Number((Math.min(L, H) / Math.max(6, div / 2)).toPrecision(3));
      const simType: SimulationTypeOption = hxMultiRegion ? 'CHT_MultiRegion' : 'CHT_Coupled';

      const inputs: SimulationInputs = {
        ...DEFAULT_SIMULATION_INPUTS,
        simulationType: simType,
        executionMode: 'celery',
        parallelCores: '1',
        widthX: String(L),
        heightY: String(H),
        depthZ: String(W),
        meshSize: String(meshSize),
        elementOrder: '1',
        inflationLayers: isTurbulent ? '5' : '3',
        firstLayerHeight: String(Number((H * 0.015).toPrecision(3))),
        growthRate: '1.2',
        velocity: String(U),
        turbulenceModel: turbModel,
        fluidDensity: String(fluid.density),
        dynamicViscosity: String(fluid.viscosity),
        temperature: String(tinK),
        temperatureUnit: 'K',
        pressure: '101325',
        thermalConductivity: String(fluid.k),
        specificHeat: String(fluid.cp),
        heatFlux: String(qFlux),
        solidThickness: hxSolidThickness,
        solidConductivity: String(solid.k),
        solverIterations: '300',
        residualTarget: '1e-4',
        discretizationScheme: 'second_order',
        relaxationP: '0.3',
        relaxationU: '0.7',
        relaxationT: '0.7',
      };

      const material: MaterialProperties = {
        name: `${fluid.labelEn} / ${solid.labelEn}`,
        phaseOrType: 'Fluid',
        density: `${fluid.density} kg/m³`,
        viscosity: `${fluid.viscosity} Pa·s`,
        thermalConductivity: `${fluid.k} W/(m·K)`,
        specificHeat: `${fluid.cp} J/(kg·K)`,
      };

      const bcs: BoundaryCondition[] = [
        { name: 'Coolant Inlet', type: 'Velocity Inlet', value: `${U}`, unit: 'm/s', description: `Uniform inlet at ${tinC} °C (${tinK} K)`, status: 'Defined' },
        { name: 'Outlet', type: 'Pressure Outlet', value: '101325', unit: 'Pa', description: 'Zero-gradient velocity atmospheric/static outlet', status: 'Defined' },
        { name: 'Heated Channel Wall', type: 'Heat Flux Wall', value: `${qFlux}`, unit: 'W/m²', description: `Solid wall: ${solid.labelEn} (k=${solid.k} W/m·K)`, status: 'Defined' },
      ];

      const preflight = [
        { labelEn: 'Hydraulic Diameter Dh', labelAr: 'القطر الهيدروليكي Dh', value: `${(dh * 1000).toFixed(1)} mm` },
        { labelEn: 'Reynolds Number (Re)', labelAr: 'رقم رينولدز (Re)', value: re.toFixed(0) },
        { labelEn: 'Auto-Selected Regime', labelAr: 'نظام الجريان المختار تلقائياً', value: isTurbulent ? 'Turbulent (k-ω SST)' : 'Laminar' },
        { labelEn: 'Target Mesh Size', labelAr: 'حجم عنصر الشبكة', value: `${(meshSize * 1000).toFixed(2)} mm` },
      ];

      return {
        defaultTitleEn: `Heat Exchanger CHT (${fluid.labelEn}, ${U} m/s)`,
        defaultTitleAr: `مبادل حراري (${fluid.labelAr} - ${U} م/ث)`,
        field: 'Multiphysics' as const,
        solverLabel: hxMultiRegion
          ? 'OpenFOAM v2406 (chtMultiRegionSimpleFoam)'
          : 'OpenFOAM v2406 (buoyantSimpleFoam)',
        standards: ['ASME V&V 20-2009', 'TEMA Industrial Heat Exchanger'],
        inputs,
        material,
        bcs,
        preflight,
        equations: [
          {
            name: 'Conjugate Momentum & Energy Conservation',
            latex: '\\rho c_p (\\vec{U} \\cdot \\nabla T) = \\nabla \\cdot (k \\nabla T), \\quad \\rho (\\vec{U} \\cdot \\nabla)\\vec{U} = -\\nabla p + \\nabla \\cdot (\\mu_{\\text{eff}} \\nabla \\vec{U})',
            description: 'Coupled convective-conductive heat transfer in cooling channel.',
          },
        ],
      };
    }

    if (track === 'pump_pipe') {
      const L = cleanNum(pipeLength, 1.0);
      const D = cleanNum(pipeDiameter, 0.1);
      const U = cleanNum(pipeVelocity, 2.5);
      const P = cleanNum(pipePressurePa, 150000);
      const pipeTinC = Number.isFinite(Number(pipeTempC)) ? Number(pipeTempC) : 25;
      const fluid = resolveFluidAtTemperature(pipeFluidId, pipeTinC, fluidCatalog);
      const re = (fluid.density * U * D) / fluid.viscosity;
      const isTurbulent = re >= 2300;
      const turbModel = isTurbulent ? 'kOmegaSST' : 'laminar';
      const dynP = 0.5 * fluid.density * U * U;
      const cavMarginKpa = (P - fluid.vaporPressurePa) / 1000;
      const meshSize = Number((D / Math.max(8, div / 2)).toPrecision(3));

      const inputs: SimulationInputs = {
        ...DEFAULT_SIMULATION_INPUTS,
        simulationType: 'CFD_Incompressible',
        executionMode: 'celery',
        parallelCores: '1',
        widthX: String(L),
        heightY: String(D),
        depthZ: String(D),
        meshSize: String(meshSize),
        elementOrder: '1',
        inflationLayers: isTurbulent ? '5' : '2',
        firstLayerHeight: String(Number((D * 0.015).toPrecision(3))),
        growthRate: '1.2',
        velocity: String(U),
        turbulenceModel: turbModel,
        fluidDensity: String(fluid.density),
        dynamicViscosity: String(fluid.viscosity),
        temperature: '293.15',
        temperatureUnit: 'K',
        pressure: String(P),
        mrfEnabled: pipeMrfEnabled,
        mrfOmegaRpm: pipeMrfEnabled ? pipeMrfRpm : '',
        mrfRadius: pipeMrfEnabled ? String(Number((D * 0.42).toPrecision(3))) : '',
        mrfAxis: 'z',
        solverIterations: '350',
        residualTarget: '1e-4',
        discretizationScheme: 'second_order',
        relaxationP: '0.3',
        relaxationU: '0.7',
      };

      const material: MaterialProperties = {
        name: fluid.labelEn,
        phaseOrType: 'Fluid',
        density: `${fluid.density} kg/m³`,
        viscosity: `${fluid.viscosity} Pa·s`,
        thermalConductivity: `${fluid.k} W/(m·K)`,
        specificHeat: `${fluid.cp} J/(kg·K)`,
      };

      const bcs: BoundaryCondition[] = [
        { name: 'Pipe / Pump Inlet', type: 'Velocity Inlet', value: `${U}`, unit: 'm/s', description: `Re = ${re.toFixed(0)} (${turbModel})`, status: 'Defined' },
        { name: 'Discharge Outlet', type: 'Pressure Outlet', value: `${P}`, unit: 'Pa', description: 'Static operating discharge pressure', status: 'Defined' },
        { name: 'Internal Casing Wall', type: 'No-slip Wall', value: '0', unit: 'm/s', description: pipeMrfEnabled ? `MRF Rotating Zone: ${pipeMrfRpm} RPM` : 'Stationary smooth no-slip wall', status: 'Defined' },
      ];

      const preflight = [
        { labelEn: 'Reynolds Number (Re)', labelAr: 'رقم رينولدز (Re)', value: re.toFixed(0) },
        { labelEn: 'Dynamic Pressure (½ρU²)', labelAr: 'الضغط الديناميكي (½ρU²)', value: `${(dynP / 1000).toFixed(2)} kPa` },
        { labelEn: 'Cavitation Safety Margin', labelAr: 'هامش الأمان ضد التكهّف', value: `${cavMarginKpa.toFixed(1)} kPa` },
        { labelEn: 'Turbulence / Rotation', labelAr: 'نموذج الاضطراب / الدوران', value: pipeMrfEnabled ? `${turbModel} + MRF ${pipeMrfRpm} RPM` : turbModel },
      ];

      return {
        defaultTitleEn: `Hydraulic Pipe/Pump CFD (${fluid.labelEn}, ${U} m/s)`,
        defaultTitleAr: `تحليل جريان أنبوب/مضخة (${fluid.labelAr} - ${U} م/ث)`,
        field: 'CFD' as const,
        solverLabel: 'OpenFOAM v2406 (simpleFoam)',
        standards: ['ASME V&V 20-2009', 'ISO 9906 Hydraulic Performance'],
        inputs,
        material,
        bcs,
        preflight,
        equations: [
          {
            name: 'RANS Incompressible Navier-Stokes',
            latex: '\\nabla \\cdot \\vec{U} = 0, \\quad \\rho (\\vec{U} \\cdot \\nabla)\\vec{U} = -\\nabla p + \\nabla \\cdot [(\\mu + \\mu_t)(\\nabla \\vec{U} + \\nabla \\vec{U}^T)]',
            description: 'Steady turbulent internal hydraulics with optional MRF Coriolis acceleration.',
          },
        ],
      };
    }

    if (track === 'pressure_vessel') {
      const L = cleanNum(pvLength, 1.2);
      const H = cleanNum(pvHeight, 0.2);
      const W = cleanNum(pvDepth, 0.2);
      const pMpa = cleanNum(pvPressureMpa, 2.5);
      const solid = resolveSolidById(pvSolidId, solidCatalog, 'mat_sa516_gr70');
      const meshSize = Number((Math.min(L, H) / Math.max(5, div / 3)).toPrecision(3));

      const inputs: SimulationInputs = {
        ...DEFAULT_SIMULATION_INPUTS,
        simulationType: 'Structural_Static',
        executionMode: 'celery',
        parallelCores: '1',
        widthX: String(L),
        heightY: String(H),
        depthZ: String(W),
        meshSize: String(meshSize),
        elementOrder: '2',
        supportType: pvSupport,
        pressureLoadMpa: String(pMpa),
        youngModulus: String(solid.youngModulusPa),
        poissonRatio: String(solid.poissonRatio),
        density: String(solid.density),
        nonlinear: pvNonlinearPlastic,
        materialModel: pvNonlinearPlastic ? 'plastic' : 'linear_elastic',
        yieldStressMpa: String(solid.yieldMpa),
        tangentModulusMpa: pvNonlinearPlastic ? String(Math.round((solid.youngModulusPa / 1e6) * 0.02)) : '',
        solverIterations: '200',
        residualTarget: '1e-6',
      };

      const material: MaterialProperties = {
        name: solid.labelEn,
        phaseOrType: 'Solid',
        density: `${solid.density} kg/m³`,
        elasticModulus: `${(solid.youngModulusPa / 1e9).toFixed(1)} GPa`,
        poissonRatio: `${solid.poissonRatio}`,
        yieldStrength: `${solid.yieldMpa} MPa`,
        thermalConductivity: `${solid.k} W/(m·K)`,
        specificHeat: `${solid.cp} J/(kg·K)`,
      };

      const bcs: BoundaryCondition[] = [
        { name: 'Structural Constraints', type: 'Fixed Support', value: '0', unit: 'mm', description: `Support condition: ${pvSupport}`, status: 'Defined' },
        { name: 'Operating Pressure Load', type: 'Pressure Load', value: `${pMpa}`, unit: 'MPa', description: `ASME design pressure (${(pMpa * 10).toFixed(1)} bar)`, status: 'Defined' },
      ];

      const preflight = [
        { labelEn: 'Material Yield Strength σy', labelAr: 'إجهاد الخضوع للمادة σy', value: `${solid.yieldMpa} MPa` },
        { labelEn: 'ASME Allowable Stress (σy/1.5)', labelAr: 'الإجهاد المسموح (ASME)', value: `${(solid.yieldMpa / 1.5).toFixed(1)} MPa` },
        { labelEn: 'Element Formulation', labelAr: 'نوع العناصر المحددة', value: 'Quadratic 3D (C3D10)' },
        { labelEn: 'Constitutive Model', labelAr: 'نموذج المادة', value: pvNonlinearPlastic ? 'Elasto-Plastic Nonlinear' : 'Linear Elastic' },
      ];

      return {
        defaultTitleEn: `ASME Structural Vessel FEA (${solid.labelEn}, ${pMpa} MPa)`,
        defaultTitleAr: `تحليل وعاء ضغط إنشائي (${solid.labelAr} - ${pMpa} MPa)`,
        field: 'FEA' as const,
        solverLabel: 'CalculiX v2.21 (Static 3D C3D10 FEA)',
        standards: ['ASME BPVC Section VIII', 'ASME V&V 10'],
        inputs,
        material,
        bcs,
        preflight,
        equations: [
          {
            name: '3D Structural Equilibrium & von Mises Yield Criterion',
            latex: '\\nabla \\cdot \\boldsymbol{\\sigma} + \\mathbf{b} = \\mathbf{0}, \\quad \\sigma_{\\text{vM}} = \\sqrt{\\frac{1}{2}[(\\sigma_1-\\sigma_2)^2 + (\\sigma_2-\\sigma_3)^2 + (\\sigma_3-\\sigma_1)^2]}',
            description: 'Finite element stress and safety factor evaluation under operating pressure.',
          },
        ],
      };
    }

    // Track 4: Battery / Electronics Thermal Management
    const Wx = cleanNum(batWidth, 0.24);
    const Hy = cleanNum(batHeight, 0.12);
    const Dz = cleanNum(batDepth, 0.04);
    const ambC = Number.isFinite(Number(batAmbientC)) ? Number(batAmbientC) : 25;
    const hotC = Number.isFinite(Number(batHotSideC)) ? Number(batHotSideC) : 65;
    const ambK = Number((ambC + 273.15).toFixed(2));
    const hotK = Number((hotC + 273.15).toFixed(2));
    const qFlux = cleanNum(batHeatFlux, 8000);
    const hConv = cleanNum(batConvectionH, 120);
    const solid = resolveSolidById(batSolidId, solidCatalog, 'mat_aluminum_6061');
    const biot = (hConv * (Dz / 2)) / solid.k;
    const alphaMm2s = (solid.k / (solid.density * solid.cp)) * 1e6;
    const meshSize = Number((Math.min(Wx, Hy) / Math.max(6, div / 2)).toPrecision(3));
    const simType: SimulationTypeOption = batTransient ? 'Thermal_Transient' : 'Thermal_Steady';

    const inputs: SimulationInputs = {
      ...DEFAULT_SIMULATION_INPUTS,
      simulationType: simType,
      executionMode: 'celery',
      parallelCores: '1',
      widthX: String(Wx),
      heightY: String(Hy),
      depthZ: String(Dz),
      meshSize: String(meshSize),
      elementOrder: '1',
      temperature: String(ambK),
      temperatureUnit: 'K',
      thermalConductivity: String(solid.k),
      specificHeat: String(solid.cp),
      density: String(solid.density),
      heatFlux: String(qFlux),
      convectionH: String(hConv),
      ambientTempC: String(ambC),
      bcLeft: String(hotK),
      bcRight: String(ambK),
      bcTop: String(ambK),
      bcBottom: String(hotK),
      timeMode: batTransient ? 'transient' : 'steady',
      timeStep: batTransient ? '5' : '',
      endTime: batTransient ? '120' : '',
      solverIterations: '250',
      residualTarget: '1e-6',
    };

    const material: MaterialProperties = {
      name: solid.labelEn,
      phaseOrType: 'Solid',
      density: `${solid.density} kg/m³`,
      thermalConductivity: `${solid.k} W/(m·K)`,
      specificHeat: `${solid.cp} J/(kg·K)`,
      elasticModulus: `${(solid.youngModulusPa / 1e9).toFixed(1)} GPa`,
    };

    const bcs: BoundaryCondition[] = [
      { name: 'Active Cell / Chip Heat Source', type: 'Heat Flux Wall', value: `${qFlux}`, unit: 'W/m²', description: `Hot base boundary at ${hotC} °C (${hotK} K)`, status: 'Defined' },
      { name: 'Cold-Plate / Cooling Surface', type: 'Convection Surface', value: `${hConv}`, unit: 'W/(m²·K)', description: `Ambient coolant at ${ambC} °C (${ambK} K)`, status: 'Defined' },
    ];

    const preflight = [
      { labelEn: 'Biot Number (Bi = hLc/k)', labelAr: 'رقم بيو الحراري (Bi)', value: biot.toFixed(4) },
      { labelEn: 'Thermal Diffusivity α', labelAr: 'الانتشارية الحرارية α', value: `${alphaMm2s.toFixed(1)} mm²/s` },
      { labelEn: 'Thermal Analysis Mode', labelAr: 'نمط التحليل الحراري', value: batTransient ? 'Transient (120 s)' : 'Steady-State' },
      { labelEn: 'Target Mesh Size', labelAr: 'حجم عنصر الشبكة', value: `${(meshSize * 1000).toFixed(2)} mm` },
    ];

    return {
      defaultTitleEn: `Battery/Electronics Thermal (${solid.labelEn}, ${qFlux} W/m²)`,
      defaultTitleAr: `تبريد بطارية/إلكترونيات (${solid.labelAr} - ${qFlux} W/m²)`,
      field: 'Thermal' as const,
      solverLabel: batTransient ? 'CalculiX v2.21 (Transient Thermal)' : 'CalculiX v2.21 (Steady Thermal)',
      standards: ['ASME V&V 20-2009', 'IEC 62660 Thermal Safety'],
      inputs,
      material,
      bcs,
      preflight,
      equations: [
        {
          name: 'Heat Conduction & Convective Cooling',
          latex: '\\rho c_p \\frac{\\partial T}{\\partial t} = \\nabla \\cdot (k \\nabla T) + \\dot{q}, \\quad -k \\frac{\\partial T}{\\partial n}\\Big|_{\\text{wall}} = h(T - T_\\infty)',
          description: 'Thermal hotspot and cold-plate dissipation analysis.',
        },
      ],
    };
  }, [
    track,
    meshTier,
    hxLength,
    hxHeight,
    hxDepth,
    hxVelocity,
    hxInletTempC,
    hxHeatFlux,
    hxMultiRegion,
    hxSolidThickness,
    hxFluidId,
    hxSolidId,
    pipeLength,
    pipeDiameter,
    pipeVelocity,
    pipePressurePa,
    pipeFluidId,
    pipeTempC,
    fluidCatalog,
    solidCatalog,
    pipeMrfEnabled,
    pipeMrfRpm,
    pvLength,
    pvHeight,
    pvDepth,
    pvPressureMpa,
    pvSupport,
    pvSolidId,
    pvNonlinearPlastic,
    batWidth,
    batHeight,
    batDepth,
    batAmbientC,
    batHotSideC,
    batHeatFlux,
    batConvectionH,
    batSolidId,
    batTransient,
  ]);

  const missingInputs = useMemo(() => getMissingSimulationInputs(generated.inputs), [generated.inputs]);

  if (!isOpen) return null;

  const handleLaunch = () => {
    if (missingInputs.length > 0) return;
    const titleFinal = caseTitle.trim() || (isAr ? generated.defaultTitleAr : generated.defaultTitleEn);
    const titleEnFinal = caseTitle.trim() || generated.defaultTitleEn;

    const project: ThesisProject = {
      id: `ind_${track}_${Date.now()}`,
      title: titleFinal,
      titleEn: titleEnFinal,
      author: 'Industrial CAE Engineer',
      supervisor: '',
      university: 'NASEER Industrial CAE Suite',
      department: `${generated.field} Turnkey Workflow`,
      date: new Date().getFullYear().toString(),
      field: generated.field,
      softwareType: generated.solverLabel,
      projectType: 'Industrial Simulation',
      isCustom: true,
      lastModified: new Date().toLocaleDateString('en-CA'),
      standardsCompliance: generated.standards,
      directivesApplied: `Turnkey Track: ${track} | Solver: ${generated.solverLabel} | SI Units | ASME V&V 20`,
      extractedSummary: `Industrial turnkey setup (${generated.solverLabel}) configured with real operating parameters. Click Run Simulation to solve live.`,
      abstractAr: `حالة صناعية جاهزة للمحاكاة الفعلية عبر ${generated.solverLabel} بمدخلات فيزيائية حقيقية دون أي نتائج مسبقة.`,
      abstractEn: `Turnkey industrial simulation configured for live execution on ${generated.solverLabel} with zero fabricated results.`,
      governingEquations: generated.equations,
      boundaryConditions: generated.bcs,
      material: generated.material,
      solver: {
        solverType: generated.solverLabel,
        scheme: generated.inputs.discretizationScheme === 'second_order' ? 'Second Order Upwind' : 'First Order',
        discretization: generated.field === 'FEA' ? 'Finite Element (C3D10)' : 'Finite Volume / FE',
        convergenceCriteria: generated.inputs.residualTarget || '1e-4',
        iterations: Number(generated.inputs.solverIterations || 300),
      },
      meshStudy: {
        description: 'Ready for live mesh generation & solver execution.',
        minOrthogonalQuality: 0,
        maxSkewness: 0,
        maxAspectRatio: 0,
        averageEquisizeSkew: 0,
        recommendation: 'Run live simulation or import custom STEP/STL CAD to compute empirical mesh quality.',
        meshLevels: [],
      },
      validation: {
        benchmarkSource: generated.standards.join(' · '),
        independentVarName: 'Position',
        independentVarUnit: 'm',
        dependentVarName: 'Primary Field',
        dependentVarUnit: 'SI',
        rSquared: 0,
        rmse: 0,
        meanAbsoluteErrorPercent: 0,
        scientificDiscussion: '',
        points: [],
      },
      contours: [],
      thesisTables: [],
      supervisorDefensePoints: [],
      workbenchComponents: [
        { id: 'wb_geom', name: '1. Geometry', nameEn: 'Geometry', type: 'Geometry', status: 'Ready', details: customCad ? `Custom CAD: ${customCad.name} (${customCad.sizeKb} KB)` : `${generated.inputs.widthX} × ${generated.inputs.heightY} × ${generated.inputs.depthZ || generated.inputs.heightY} m` },
        { id: 'wb_mesh', name: '2. Mesh', nameEn: 'Mesh', type: 'Mesh', status: 'Ready', details: `Target size: ${generated.inputs.meshSize} m (${meshTier})` },
        { id: 'wb_eng_data', name: '3. Material', nameEn: 'Material', type: 'Engineering Data', status: 'Up-to-date', details: generated.material.name },
        { id: 'wb_setup', name: '4. Boundary Conditions', nameEn: 'Boundary Conditions', type: 'Setup', status: 'Ready', details: `${generated.bcs.length} boundaries configured` },
        { id: 'wb_solu', name: '5. Solver', nameEn: 'Solver', type: 'Solution', status: 'Ready', details: generated.solverLabel },
        { id: 'wb_res', name: '6. Post-Processing', nameEn: 'Results', type: 'Results', status: 'Pending', details: 'Awaiting live solver execution' },
      ],
    };

    onCreateIndustrialProject(project, generated.inputs, customCad ? { name: customCad.name, base64: customCad.base64 } : null);
  };

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
              <Factory className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">
                {isAr ? 'المعالج الصناعي الجاهز بـ 3 خطوات' : 'Industrial Turnkey Simulation Wizard (3-Step)'}
              </h2>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'إعداد فوري للمصانع والشركات بمدخلات تشغيلية حقيقية ونتائج 100% من المحركات الفعلية'
                  : 'Rapid factory-grade setup with real operating inputs and 100% live physics solver execution'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Stepper */}
        <div className="grid grid-cols-3 border-b border-slate-800 bg-slate-950/60 px-6 py-3 text-xs">
          {[
            { n: 1 as const, en: '1. Industrial Application', ar: '1. اختيار التطبيق الصناعي' },
            { n: 2 as const, en: '2. Operating Conditions', ar: '2. ظروف التشغيل والمادة' },
            { n: 3 as const, en: '3. Verify & Launch', ar: '3. المراجعة وتجهيز التشغيل' },
          ].map((item) => (
            <button
              key={item.n}
              type="button"
              onClick={() => setStep(item.n)}
              className={`flex items-center gap-2 rounded-lg px-3 py-1.5 font-medium transition ${
                step === item.n
                  ? 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/40'
                  : step > item.n
                    ? 'text-emerald-400 hover:bg-slate-800/50'
                    : 'text-slate-500 hover:bg-slate-800/40'
              }`}
            >
              {step > item.n && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />}
              <span>{isAr ? item.ar : item.en}</span>
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {step === 1 && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {tracks.map((item) => {
                const Icon = item.icon;
                const active = track === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTrack(item.id)}
                    className={`flex flex-col rounded-xl border p-4 text-start transition ${
                      active
                        ? 'border-sky-500 bg-sky-500/10 ring-1 ring-sky-500/40'
                        : 'border-slate-800 bg-slate-950/60 hover:border-slate-700 hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <div className={`flex h-9 w-9 items-center justify-center rounded-lg border ${item.accent}`}>
                        <Icon className="h-5 w-5" />
                      </div>
                      <span className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] font-semibold text-slate-300">
                        {item.badge}
                      </span>
                    </div>
                    <h3 className="text-sm font-bold text-white">{isAr ? item.titleAr : item.titleEn}</h3>
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                      {isAr ? item.descAr : item.descEn}
                    </p>
                    <div className="mt-3 pt-2 text-[10px] font-medium text-sky-400/90 border-t border-slate-800/80">
                      {item.standard}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    {isAr ? 'اسم المشروع الهندسي (اختياري)' : 'Engineering Case Name (Optional)'}
                  </label>
                  <input
                    type="text"
                    value={caseTitle}
                    onChange={(e) => setCaseTitle(e.target.value)}
                    placeholder={isAr ? generated.defaultTitleAr : generated.defaultTitleEn}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    {isAr ? 'دقة الشبكة الحسابية (Mesh Resolution)' : 'Mesh Resolution Tier'}
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {(['fast', 'standard', 'fine'] as MeshQualityTier[]).map((tier) => (
                      <button
                        key={tier}
                        type="button"
                        onClick={() => setMeshTier(tier)}
                        className={`rounded-lg border px-2 py-2 text-xs font-medium transition ${
                          meshTier === tier
                            ? 'border-sky-500 bg-sky-500/15 text-sky-200'
                            : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                        }`}
                      >
                        {tier === 'fast'
                          ? isAr
                            ? 'سريع'
                            : 'Fast'
                          : tier === 'standard'
                            ? isAr
                              ? 'قياسي'
                              : 'Standard'
                            : isAr
                              ? 'دقيق'
                              : 'Fine'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Track-specific real operating inputs */}
              {track === 'heat_exchanger' && (
                <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-800 bg-slate-950/60 p-4 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'المائع المبرّد' : 'Coolant Fluid'}</label>
                    <select value={hxFluidId} onChange={(e) => setHxFluidId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      {fluidCatalog.map((f) => (
                        <option key={f.id} value={f.id}>{isAr ? f.labelAr : f.labelEn}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'مادة الجدار الصلب' : 'Solid Wall Material'}</label>
                    <select value={hxSolidId} onChange={(e) => setHxSolidId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      {solidCatalog.map((s) => (
                        <option key={s.id} value={s.id}>{isAr ? s.labelAr : s.labelEn}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'سرعة الدخول (m/s)' : 'Inlet Velocity (m/s)'}</label>
                    <input type="number" step="0.1" min="0.01" value={hxVelocity} onChange={(e) => setHxVelocity(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'طول القناة L (m)' : 'Channel Length L (m)'}</label>
                    <input type="number" step="0.05" min="0.01" value={hxLength} onChange={(e) => setHxLength(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'ارتفاع القناة H (m)' : 'Channel Height H (m)'}</label>
                    <input type="number" step="0.005" min="0.002" value={hxHeight} onChange={(e) => setHxHeight(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'عمق القناة W (m)' : 'Channel Depth W (m)'}</label>
                    <input type="number" step="0.005" min="0.002" value={hxDepth} onChange={(e) => setHxDepth(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'حرارة الدخول (°C)' : 'Inlet Temperature (°C)'}</label>
                    <input type="number" step="1" value={hxInletTempC} onChange={(e) => setHxInletTempC(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'الفيض الحراري للجدار (W/m²)' : 'Wall Heat Flux (W/m²)'}</label>
                    <input type="number" step="500" min="100" value={hxHeatFlux} onChange={(e) => setHxHeatFlux(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div className="flex flex-col justify-end">
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200">
                      <input type="checkbox" checked={hxMultiRegion} onChange={(e) => setHxMultiRegion(e.target.checked)} className="accent-sky-500" />
                      <span>{isAr ? 'اقتران صلب+مائع (Multi-Region)' : 'Multi-Region Solid+Fluid CHT'}</span>
                    </label>
                  </div>
                  {hxMultiRegion && (
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">{isAr ? 'سُمك الجدار الصلب (m)' : 'Solid Wall Thickness (m)'}</label>
                      <input type="number" step="0.001" min="0.001" value={hxSolidThickness} onChange={(e) => setHxSolidThickness(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                    </div>
                  )}
                </div>
              )}

              {track === 'pump_pipe' && (
                <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-800 bg-slate-950/60 p-4 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'المائع العامل' : 'Working Fluid'}</label>
                    <select value={pipeFluidId} onChange={(e) => setPipeFluidId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      {fluidCatalog.map((f) => (
                        <option key={f.id} value={f.id}>{isAr ? f.labelAr : f.labelEn}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'سرعة الجريان (m/s)' : 'Flow Velocity (m/s)'}</label>
                    <input type="number" step="0.1" min="0.01" value={pipeVelocity} onChange={(e) => setPipeVelocity(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'ضغط التشغيل (Pa)' : 'Operating Pressure (Pa)'}</label>
                    <input type="number" step="5000" min="1000" value={pipePressurePa} onChange={(e) => setPipePressurePa(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'طول المقطع L (m)' : 'Pipe/Casing Length L (m)'}</label>
                    <input type="number" step="0.1" min="0.05" value={pipeLength} onChange={(e) => setPipeLength(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'القطر الداخلي D (m)' : 'Internal Diameter D (m)'}</label>
                    <input type="number" step="0.01" min="0.005" value={pipeDiameter} onChange={(e) => setPipeDiameter(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div className="flex flex-col justify-end">
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200">
                      <input type="checkbox" checked={pipeMrfEnabled} onChange={(e) => setPipeMrfEnabled(e.target.checked)} className="accent-sky-500" />
                      <span>{isAr ? 'تفعيل بشارة دوّارة (MRF)' : 'Enable Rotating Impeller (MRF)'}</span>
                    </label>
                  </div>
                  {pipeMrfEnabled && (
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">{isAr ? 'سرعة الدوران (RPM)' : 'Impeller Speed (RPM)'}</label>
                      <input type="number" step="50" min="10" value={pipeMrfRpm} onChange={(e) => setPipeMrfRpm(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                    </div>
                  )}
                </div>
              )}

              {track === 'pressure_vessel' && (
                <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-800 bg-slate-950/60 p-4 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'المادة الهندسية' : 'Structural Material'}</label>
                    <select value={pvSolidId} onChange={(e) => setPvSolidId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      {solidCatalog.map((s) => (
                        <option key={s.id} value={s.id}>{isAr ? s.labelAr : s.labelEn}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'الضغط التصميمي (MPa)' : 'Design Pressure Load (MPa)'}</label>
                    <input type="number" step="0.1" min="0.01" value={pvPressureMpa} onChange={(e) => setPvPressureMpa(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'تثبيت الحواف' : 'Boundary Support'}</label>
                    <select value={pvSupport} onChange={(e) => setPvSupport(e.target.value as 'cantilever' | 'simply_supported' | 'fixed_both')} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      <option value="fixed_both">{isAr ? 'تثبيت من الطرفين (Fixed Both)' : 'Fixed Both Ends'}</option>
                      <option value="simply_supported">{isAr ? 'إسناد بسيط (Simply Supported)' : 'Simply Supported'}</option>
                      <option value="cantilever">{isAr ? 'كابولي (Cantilever)' : 'Cantilever'}</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'الطول L (m)' : 'Span Length L (m)'}</label>
                    <input type="number" step="0.05" min="0.02" value={pvLength} onChange={(e) => setPvLength(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'السماكة/الارتفاع H (m)' : 'Height/Thickness H (m)'}</label>
                    <input type="number" step="0.01" min="0.005" value={pvHeight} onChange={(e) => setPvHeight(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'العرض W (m)' : 'Depth/Width W (m)'}</label>
                    <input type="number" step="0.01" min="0.005" value={pvDepth} onChange={(e) => setPvDepth(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div className="sm:col-span-3">
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200">
                      <input type="checkbox" checked={pvNonlinearPlastic} onChange={(e) => setPvNonlinearPlastic(e.target.checked)} className="accent-emerald-500" />
                      <span>
                        {isAr
                          ? 'تفعيل التحليل اللاخطي واللدونة (Nonlinear Elasto-Plastic Yielding)'
                          : 'Enable Nonlinear Elasto-Plastic Yielding Analysis'}
                      </span>
                    </label>
                  </div>
                </div>
              )}

              {track === 'battery_thermal' && (
                <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-800 bg-slate-950/60 p-4 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'مادة المشتت / الهيكل' : 'Cold-Plate / Housing Material'}</label>
                    <select value={batSolidId} onChange={(e) => setBatSolidId(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-white">
                      {solidCatalog.map((s) => (
                        <option key={s.id} value={s.id}>{isAr ? s.labelAr : s.labelEn}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'كثافة الحرارة (W/m²)' : 'Heat Flux Dissipation (W/m²)'}</label>
                    <input type="number" step="500" min="50" value={batHeatFlux} onChange={(e) => setBatHeatFlux(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'معامل الحمل h (W/m²·K)' : 'Convection Coeff. h (W/m²·K)'}</label>
                    <input type="number" step="10" min="5" value={batConvectionH} onChange={(e) => setBatConvectionH(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'حرارة المصدر الساخن (°C)' : 'Hot Cell Boundary (°C)'}</label>
                    <input type="number" step="1" value={batHotSideC} onChange={(e) => setBatHotSideC(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'حرارة المحيط / المبرّد (°C)' : 'Ambient / Coolant Temp (°C)'}</label>
                    <input type="number" step="1" value={batAmbientC} onChange={(e) => setBatAmbientC(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div className="flex flex-col justify-end">
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200">
                      <input type="checkbox" checked={batTransient} onChange={(e) => setBatTransient(e.target.checked)} className="accent-violet-500" />
                      <span>{isAr ? 'تحليل عابر زمنياً (Transient 120s)' : 'Transient Thermal Run (120 s)'}</span>
                    </label>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'العرض X (m)' : 'Module Width X (m)'}</label>
                    <input type="number" step="0.01" min="0.01" value={batWidth} onChange={(e) => setBatWidth(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'الارتفاع Y (m)' : 'Module Height Y (m)'}</label>
                    <input type="number" step="0.01" min="0.01" value={batHeight} onChange={(e) => setBatHeight(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">{isAr ? 'السُمك Z (m)' : 'Thickness Z (m)'}</label>
                    <input type="number" step="0.005" min="0.002" value={batDepth} onChange={(e) => setBatDepth(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white" />
                  </div>
                </div>
              )}

              {/* Optional Custom CAD Model Upload (Researcher / Factory Geometry) */}
              <div className="rounded-xl border border-dashed border-slate-700 bg-slate-950/60 p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-300">
                      <FileBox className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">
                        {isAr
                          ? 'تصميمك الهندسي الخاص (.STEP / .IGES / .STL) — اختياري'
                          : 'Your Custom CAD Geometry (.STEP / .IGES / .STL) — Optional'}
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        {isAr
                          ? 'ارفع تصميمك البحثي أو الصناعي لتطبيق هذه الظروف الفيزيائية عليه، أو اتركه فارغاً لاستخدام الهندسة القياسية بالأبعاد أعلاه.'
                          : 'Attach your SolidWorks/CAD file to apply these physics conditions directly, or leave empty to use the parametric domain above.'}
                      </p>
                    </div>
                  </div>
                  {customCad ? (
                    <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-200">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                      <span className="max-w-[180px] truncate font-mono">{customCad.name}</span>
                      <span className="text-[10px] text-emerald-300/80">({customCad.sizeKb} KB)</span>
                      <button
                        type="button"
                        onClick={() => setCustomCad(null)}
                        className="rounded p-1 text-slate-300 hover:bg-slate-800 hover:text-rose-300"
                        title={isAr ? 'إزالة الملف' : 'Remove file'}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-xs font-medium text-sky-200 transition hover:bg-sky-500/20">
                      <Upload className="h-3.5 w-3.5" />
                      <span>{isAr ? 'اختر ملف CAD' : 'Attach CAD File'}</span>
                      <input
                        type="file"
                        accept=".step,.stp,.iges,.igs,.stl,.obj"
                        className="hidden"
                        onChange={(e) => handleCustomCadSelected(e.target.files?.[0] || null)}
                      />
                    </label>
                  )}
                </div>
                {cadReadError && <p className="mt-2 text-xs text-rose-400">{cadReadError}</p>}
              </div>

              {liveFluidEval && (
                <div className="rounded-xl border border-cyan-500/30 bg-cyan-950/20 px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-semibold text-cyan-200">
                      <Droplets className="h-4 w-4 text-cyan-400" />
                      <span>
                        {isAr
                          ? `الخواص الفيزيائية المحسوبة عند ${liveFluidEval.tempC} °م`
                          : `Evaluated Fluid Properties at ${liveFluidEval.tempC} °C`}
                      </span>
                      <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] text-cyan-300">
                        {liveFluidEval.fluid.tempDependent
                          ? isAr ? 'تحديث تلقائي NIST/ASHRAE' : 'Auto ρ(T), μ(T)'
                          : isAr ? 'خواص مرجعية من المكتبة' : 'Library Reference'}
                      </span>
                    </div>
                    {track === 'pump_pipe' && (
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
                        <span>{isAr ? 'حرارة المائع (°م):' : 'Fluid Temp (°C):'}</span>
                        <input
                          type="number"
                          step="1"
                          value={pipeTempC}
                          onChange={(e) => setPipeTempC(e.target.value)}
                          className="w-20 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-white"
                        />
                      </label>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px] text-slate-200">
                    <span>ρ = <strong className="text-white">{liveFluidEval.fluid.density}</strong> kg/m³</span>
                    <span>μ = <strong className="text-white">{liveFluidEval.fluid.viscosity}</strong> Pa·s</span>
                    <span>k = <strong className="text-white">{liveFluidEval.fluid.k}</strong> W/(m·K)</span>
                    <span>cp = <strong className="text-white">{liveFluidEval.fluid.cp}</strong> J/(kg·K)</span>
                    {liveFluidEval.fluid.vaporPressurePa > 0 && (
                      <span>Pv = <strong className="text-amber-300">{(liveFluidEval.fluid.vaporPressurePa / 1000).toFixed(2)}</strong> kPa</span>
                    )}
                  </div>
                </div>
              )}

              {/* Real-time Analytical Pre-Flight Physics Bar */}
              <div className="rounded-xl border border-sky-500/25 bg-sky-500/5 p-4">
                <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold text-sky-300">
                  <Gauge className="h-4 w-4" />
                  <span>
                    {isAr
                      ? 'التحليل المسبق قبل التشغيل (معادلات هندسية فورية — ليست نتائج محاكاة)'
                      : 'Pre-Flight Analytical Physics Check (Instant Engineering Estimates — Not Solver Results)'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {generated.preflight.map((metric) => (
                    <div key={metric.labelEn} className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2">
                      <div className="text-[10px] text-slate-400">{isAr ? metric.labelAr : metric.labelEn}</div>
                      <div className="mt-0.5 text-xs font-bold text-white">{metric.value}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-200">
                <div className="flex items-center gap-2 font-semibold text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>
                    {isAr
                      ? 'محاكاة فيزيائية حقيقية معتمدة (ASME V&V 20): جميع القيم ستُحسب فعلياً على المحرك الهندسي'
                      : 'ASME V&V 20 Verified Workflow: All fields and engineering KPIs will be solved live by the physics engine'}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-emerald-200/80">
                  {isAr
                    ? 'بعد إنشاء المشروع يمكنك مباشرةً الضغط على زر التشغيل (Run) أو رفع ملف CAD مخصص (.STEP / .STL) لتطبيق نفس الظروف عليه.'
                    : 'Once created, click Run immediately or upload a custom CAD model (.STEP / .STL) to apply these exact industrial conditions.'}
                </p>
              </div>

              {missingInputs.length > 0 && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <span>
                    {isAr ? 'حقول ناقصة أو غير صالحة: ' : 'Missing or invalid parameters: '}
                    {missingInputs.join(', ')}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                  <h4 className="mb-2.5 flex items-center gap-2 text-xs font-bold text-sky-300">
                    <Sliders className="h-3.5 w-3.5" />
                    {isAr ? 'ملخص إعدادات المحرك' : 'Generated Solver Configuration'}
                  </h4>
                  <dl className="space-y-1.5 text-xs">
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'المحرك الفيزيائي' : 'Physics Engine'}</dt><dd className="font-semibold text-white">{generated.solverLabel}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'نوع المحاكاة' : 'Simulation Type'}</dt><dd className="font-mono text-sky-300">{generated.inputs.simulationType}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'الأبعاد (X×Y×Z)' : 'Domain (X×Y×Z)'}</dt><dd className="font-mono text-white">{generated.inputs.widthX} × {generated.inputs.heightY} × {generated.inputs.depthZ || generated.inputs.heightY} m</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'حجم الشبكة' : 'Target Mesh Size'}</dt><dd className="font-mono text-white">{generated.inputs.meshSize} m</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'المادة' : 'Material'}</dt><dd className="text-white">{generated.material.name}</dd></div>
                    <div className="flex justify-between gap-2"><dt className="text-slate-400">{isAr ? 'المعايير' : 'Standards'}</dt><dd className="text-emerald-300">{generated.standards.join(' · ')}</dd></div>
                  </dl>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                  <h4 className="mb-2.5 text-xs font-bold text-sky-300">
                    {isAr ? 'الشروط الحدية الجاهزة' : 'Configured Boundary Conditions'}
                  </h4>
                  <ul className="space-y-2 text-xs">
                    {generated.bcs.map((bc) => (
                      <li key={bc.name} className="rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2">
                        <div className="flex items-center justify-between font-medium text-white">
                          <span>{bc.name}</span>
                          <span className="font-mono text-sky-300">{bc.value} {bc.unit}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">{bc.type} — {bc.description}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-slate-800 bg-slate-950/60 px-6 py-4">
          <button
            type="button"
            onClick={() => (step === 1 ? onClose() : setStep((step - 1) as 1 | 2))}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
          >
            {isAr ? <ArrowRight className="h-3.5 w-3.5" /> : <ArrowLeft className="h-3.5 w-3.5" />}
            {step === 1 ? (isAr ? 'إلغاء' : 'Cancel') : isAr ? 'السابق' : 'Back'}
          </button>

          {step < 3 ? (
            <button
              type="button"
              onClick={() => setStep((step + 1) as 2 | 3)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-5 py-2 text-xs font-semibold text-white transition hover:bg-sky-500"
            >
              <span>{isAr ? 'التالي' : 'Next Step'}</span>
              {isAr ? <ArrowLeft className="h-3.5 w-3.5" /> : <ArrowRight className="h-3.5 w-3.5" />}
            </button>
          ) : (
            <button
              type="button"
              disabled={missingInputs.length > 0}
              onClick={handleLaunch}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <CheckCircle2 className="h-4 w-4" />
              <span>{isAr ? 'إنشاء الحالة الصناعية وفتح الاستوديو' : 'Create Industrial Case & Open Studio'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};