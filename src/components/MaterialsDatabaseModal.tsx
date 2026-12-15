import React, { useCallback, useEffect, useState } from 'react';
import {
  X,
  Database,
  Search,
  CheckCircle2,
  Check,
  Sparkles,
  Plus,
  Trash2,
  Thermometer,
  Activity,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import {
  MaterialProperties,
  MaterialStressStrainPoint,
  MaterialTemperaturePoint,
} from '../types/thesis';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { StudioLocale } from '../utils/i18n';
import { EXTENDED_INDUSTRIAL_MATERIALS } from '../data/extendedMaterials';

export interface MaterialLibraryItem {
  id: string;
  name: string;
  nameEn: string;
  category:
    | 'Metals & Alloys'
    | 'Fluids & Gases'
    | 'Thermal & Phase Change'
    | 'Composites & Advanced'
    | 'Company Custom';
  properties: MaterialProperties;
  description: string;
  descriptionEn: string;
  applications: string;
  applicationsEn: string;
  isCustom?: boolean;
}

export const PRESET_MATERIALS_LIBRARY: MaterialLibraryItem[] = [
  {
    id: 'mat_steel_a36',
    name: 'فولاذ إنشائي قياسي (Structural Steel ASTM A36)',
    nameEn: 'Structural Steel (ASTM A36)',
    category: 'Metals & Alloys',
    description: 'فولاذ كربوني إنشائي شائع الاستخدام في الجوائز والأبنية والهياكل الهندسية.',
    descriptionEn: 'Standard carbon structural steel widely used for beams, frames, and general mechanical structures.',
    applications: 'الجوائز الكابولية، الأسطوانات الهيكلية، الهياكل المعدنية',
    applicationsEn: 'Cantilever beams, structural frames, heavy machinery mounts',
    properties: {
      name: 'Structural Steel (ASTM A36)',
      phaseOrType: 'Solid',
      density: '7850 kg/m³',
      elasticModulus: '200 GPa (200,000 MPa)',
      poissonRatio: '0.26',
      yieldStrength: '250 MPa (36 ksi)',
      thermalConductivity: '52 W/(m·K)',
      specificHeat: '434 J/(kg·K)',
    },
  },
  {
    id: 'mat_steel_a992',
    name: 'فولاذ عالي المقاومة (ASTM A992 High-Strength Steel)',
    nameEn: 'High-Strength Structural Steel (ASTM A992)',
    category: 'Metals & Alloys',
    description: 'فولاذ سبائكي منخفض العناصر ذو خضوع مرتفع مخصص للمقاطع الإنشائية الثقيلة (I-Beams).',
    descriptionEn: 'Low-alloy high-yield structural steel designed for heavy wide-flange I-beams and high-load frames.',
    applications: 'الأطر الإنشائية، جسور الرافعات، الهياكل المجهدة',
    applicationsEn: 'Structural frames, crane girders, high-stress trusses',
    properties: {
      name: 'High-Strength Structural Steel (ASTM A992)',
      phaseOrType: 'Solid',
      density: '7850 kg/m³',
      elasticModulus: '205 GPa',
      poissonRatio: '0.30',
      yieldStrength: '345 MPa (50 ksi)',
      thermalConductivity: '48 W/(m·K)',
      specificHeat: '460 J/(kg·K)',
    },
  },
  {
    id: 'mat_aluminum_6061',
    name: 'سبائك ألمنيوم معالجة (Aluminum Alloy 6061-T6)',
    nameEn: 'Aluminum Alloy 6061-T6',
    category: 'Metals & Alloys',
    description: 'سبائك ألمنيوم حرارية خفيفة الوزن ومقاومة للتآكل عالية التوصيلية.',
    descriptionEn: 'Precipitation-hardened lightweight aluminum alloy with high thermal conductivity and corrosion resistance.',
    applications: 'هياكل الطائرات، المبددات الحرارية، العينات الطبية والفضائية',
    applicationsEn: 'Aerospace airframes, heat sinks, precision enclosures',
    properties: {
      name: 'Aluminum Alloy 6061-T6',
      phaseOrType: 'Solid',
      density: '2700 kg/m³',
      elasticModulus: '68.9 GPa',
      poissonRatio: '0.33',
      yieldStrength: '276 MPa',
      thermalConductivity: '167 W/(m·K)',
      specificHeat: '896 J/(kg·K)',
    },
  },
  {
    id: 'mat_titanium_gr5',
    name: 'سبائك تيتانيوم فضائية (Titanium Grade 5 Ti-6Al-4V)',
    nameEn: 'Titanium Grade 5 (Ti-6Al-4V)',
    category: 'Metals & Alloys',
    description: 'سبائك تيتانيوم فائقة الصلابة مع نسبة قوة إلى وزن عالية ومقاومة للحرارة.',
    descriptionEn: 'Aerospace-grade alpha-beta titanium alloy offering exceptional strength-to-weight ratio and thermal stability.',
    applications: 'شفرات المحركات التوربينية، أجزاء الطيران، الأجهزة الطبية',
    applicationsEn: 'Turbine blades, aerospace fasteners, biomedical implants',
    properties: {
      name: 'Titanium Grade 5 (Ti-6Al-4V)',
      phaseOrType: 'Solid',
      density: '4430 kg/m³',
      elasticModulus: '113.8 GPa',
      poissonRatio: '0.342',
      yieldStrength: '880 MPa',
      thermalConductivity: '6.7 W/(m·K)',
      specificHeat: '526 J/(kg·K)',
    },
  },
  {
    id: 'mat_air_standard',
    name: 'الهواء الجوي القياسي (Standard Air at 20°C)',
    nameEn: 'Air (Standard, 20 °C)',
    category: 'Fluids & Gases',
    description: 'مائع غازي نيوتوني قياسي للجريان الخارجي حول الأجنحة والقنوات الهوائية.',
    descriptionEn: 'Standard Newtonian dry air at 1 atm and 20 °C for external aerodynamics, HVAC, and convective cooling.',
    applications: 'ديناميكا الهواء الخارجية (NACA Airfoils)، الأنفاق الهوائية، التبريد بالحمل',
    applicationsEn: 'External aerodynamics (NACA airfoils), wind tunnels, forced convection',
    properties: {
      name: 'Air (Standard, 20 °C)',
      phaseOrType: 'Fluid',
      density: '1.225 kg/m³',
      viscosity: '1.789e-5 Pa·s',
      thermalConductivity: '0.0257 W/(m·K)',
      specificHeat: '1006.43 J/(kg·K)',
    },
  },
  {
    id: 'mat_water_liquid',
    name: 'الماء السائل القياسي (Liquid Water at 20°C)',
    nameEn: 'Water (Liquid, 20 °C)',
    category: 'Fluids & Gases',
    description: 'مائع غير منضغط ذو سعة حرارية عالية للجريان المائي والأنظمة الهيدروليكية.',
    descriptionEn: 'Incompressible liquid coolant with high specific heat capacity for hydraulic manifolds and heat exchangers.',
    applications: 'المبادلات الحرارية، الأنابيب المائية، المبردات الصناعية',
    applicationsEn: 'Heat exchangers, pipe networks, liquid cold plates',
    properties: {
      name: 'Water (Liquid, 20 °C)',
      phaseOrType: 'Fluid',
      density: '998.2 kg/m³',
      viscosity: '0.001003 Pa·s',
      thermalConductivity: '0.598 W/(m·K)',
      specificHeat: '4182 J/(kg·K)',
    },
  },
  {
    id: 'mat_rt50_nepcm',
    name: 'مادة تغير طور معززة بالنانو (RT50 PCM + 3 vol.% Al2O3 NePCM)',
    nameEn: 'RT50 Organic PCM + 3 vol.% Al2O3 NePCM',
    category: 'Thermal & Phase Change',
    description: 'مركب تخزين حرارة كامنة عالي الأداء مع تعزيز التوصيلية بجسيمات نانو الألومينا.',
    descriptionEn: 'Latent thermal energy storage phase-change composite enhanced with 3 vol.% alumina nanoparticles.',
    applications: 'تخزين الطاقة الحرارية، المبادل الحراري، التبريد السلبي للإلكترونيات',
    applicationsEn: 'Thermal energy storage, battery thermal management, passive electronics cooling',
    properties: {
      name: 'RT50 Organic PCM + 3 vol.% Al2O3 NePCM',
      phaseOrType: 'Composite',
      density: '866 kg/m³ (Liquid) / 940 kg/m³ (Solid)',
      viscosity: '0.0245 Pa·s',
      thermalConductivity: '0.245 W/(m·K)',
      specificHeat: '2400 J/(kg·K)',
      yieldStrength: 'Latent Heat = 144.9 kJ/kg | T_melt = 321 - 325 K',
    },
  },
  {
    id: 'mat_carbon_fiber',
    name: 'مركب ألياف الكربون (Carbon Fiber Epoxy Composite)',
    nameEn: 'Carbon Fiber Reinforced Polymer (CFRP)',
    category: 'Composites & Advanced',
    description: 'مادة مركبة فائقة الخفة ومتعددة الاتجاهات (Orthotropic) عالية المتانة الإنشائية.',
    descriptionEn: 'Ultra-lightweight orthotropic epoxy-carbon laminate delivering high tensile stiffness and fatigue resistance.',
    applications: 'أجنحة الطائرات الحديثة، سيارات السباق، أوعية الضغط الفائقة',
    applicationsEn: 'Aircraft wings, motorsport monocoques, composite pressure vessels',
    properties: {
      name: 'Carbon Fiber Reinforced Polymer (CFRP)',
      phaseOrType: 'Composite',
      density: '1550 kg/m³',
      elasticModulus: '135 GPa (Fiber Direction)',
      poissonRatio: '0.27',
      yieldStrength: '1500 MPa (Tensile Strength)',
      thermalConductivity: '5.0 W/(m·K)',
      specificHeat: '1130 J/(kg·K)',
    },
  },
  ...EXTENDED_INDUSTRIAL_MATERIALS,
];

interface MaterialsDatabaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectMaterial: (material: MaterialProperties) => void;
  currentMaterialName?: string;
  readOnly?: boolean;
  locale?: StudioLocale;
}

export const MaterialsDatabaseModal: React.FC<MaterialsDatabaseModalProps> = ({
  isOpen,
  onClose,
  onSelectMaterial,
  currentMaterialName,
  readOnly = false,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [appliedToast, setAppliedToast] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [customMaterials, setCustomMaterials] = useState<MaterialLibraryItem[]>([]);
  const [loadingCustom, setLoadingCustom] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [savingCustom, setSavingCustom] = useState(false);

  // Custom material form state
  const [matName, setMatName] = useState('');
  const [matPhase, setMatPhase] = useState<'Solid' | 'Fluid' | 'Gas' | 'Composite'>('Solid');
  const [matDensity, setMatDensity] = useState('7850 kg/m³');
  const [matViscosity, setMatViscosity] = useState('');
  const [matConductivity, setMatConductivity] = useState('45 W/(m·K)');
  const [matSpecificHeat, setMatSpecificHeat] = useState('460 J/(kg·K)');
  const [matModulus, setMatModulus] = useState('200 GPa');
  const [matPoisson, setMatPoisson] = useState('0.29');
  const [matYield, setMatYield] = useState('320 MPa');
  const [matDescription, setMatDescription] = useState('');
  const [matApplications, setMatApplications] = useState('');
  const [tempRows, setTempRows] = useState<Array<{ tempK: string; k: string; cp: string; mu: string }>>([
    { tempK: '300', k: '45', cp: '460', mu: '' },
    { tempK: '600', k: '38', cp: '520', mu: '' },
  ]);
  const [plasticRows, setPlasticRows] = useState<Array<{ strain: string; stressMpa: string }>>([
    { strain: '0.002', stressMpa: '320' },
    { strain: '0.05', stressMpa: '440' },
  ]);

  const fetchCustomMaterials = useCallback(async () => {
    setLoadingCustom(true);
    try {
      const res = await fetch('/api/materials', {
        headers: withEnterpriseAuthHeaders(),
      });
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
      const list = Array.isArray(body?.materials) ? body.materials : [];
      const mapped: MaterialLibraryItem[] = list.map((m: any) => ({
        id: m.id,
        name: m.name,
        nameEn: m.name,
        category: 'Company Custom',
        description: m.notes || `Custom workspace ${m.phaseOrType || 'engineering'} material`,
        descriptionEn: m.notes || `Custom workspace ${m.phaseOrType || 'engineering'} material`,
        applications: m.category || 'Workspace custom engineering alloy/fluid',
        applicationsEn: m.category || 'Workspace custom engineering alloy/fluid',
        isCustom: true,
        properties: {
          id: m.id,
          isCustom: true,
          name: m.name,
          phaseOrType: m.phaseOrType || 'Solid',
          density: m.density || '1000 kg/m³',
          viscosity: m.viscosity || undefined,
          thermalConductivity: m.thermalConductivity || undefined,
          specificHeat: m.specificHeat || undefined,
          elasticModulus: m.elasticModulus || undefined,
          poissonRatio: m.poissonRatio || undefined,
          yieldStrength: m.yieldStrength || undefined,
          temperatureCurve: Array.isArray(m.temperatureCurve) ? m.temperatureCurve : undefined,
          stressStrainCurve: Array.isArray(m.stressStrainCurve) ? m.stressStrainCurve : undefined,
        },
      }));
      setCustomMaterials(mapped);
    } catch {
      // Offline mode keeps built-in verified library accessible
    } finally {
      setLoadingCustom(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      fetchCustomMaterials();
    }
  }, [isOpen, fetchCustomMaterials]);

  if (!isOpen) return null;

  const categories = [
    { id: 'all', label: isAr ? 'الكل' : 'All Materials' },
    { id: 'Company Custom', label: isAr ? `مواد الشركة (${customMaterials.length})` : `Company Custom (${customMaterials.length})` },
    { id: 'Metals & Alloys', label: isAr ? 'المعادن والسبائك' : 'Metals & Alloys' },
    { id: 'Fluids & Gases', label: isAr ? 'الموائع والغازات (CFD)' : 'Fluids & Gases (CFD)' },
    { id: 'Thermal & Phase Change', label: isAr ? 'الحرارية وتغير الطور' : 'Thermal & PCM' },
    { id: 'Composites & Advanced', label: isAr ? 'المركبات المتقدمة' : 'Composites' },
  ];

  const allMaterials = [...customMaterials, ...PRESET_MATERIALS_LIBRARY];

  const filteredMaterials = allMaterials.filter((mat) => {
    const q = searchQuery.toLowerCase();
    const matchesSearch =
      mat.name.toLowerCase().includes(q) ||
      mat.nameEn.toLowerCase().includes(q) ||
      mat.applications.toLowerCase().includes(q) ||
      mat.applicationsEn.toLowerCase().includes(q);
    const matchesCat = activeCategory === 'all' || mat.category === activeCategory;
    return matchesSearch && matchesCat;
  });

  const handleApply = (mat: MaterialLibraryItem) => {
    if (readOnly) return;
    const displayName = isAr ? mat.name : mat.nameEn;
    onSelectMaterial({
      ...mat.properties,
      name: isAr ? mat.name : mat.nameEn,
    });
    setAppliedToast(
      isAr
        ? `تم تطبيق المادة (${displayName}) على المشروع النشط.`
        : `Applied material (${displayName}) to active project.`,
    );
    setTimeout(() => {
      setAppliedToast(null);
      onClose();
    }, 900);
  };

  const handleSaveCustomMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setErrorMsg(null);
    setSavingCustom(true);
    try {
      const parsedTemp: MaterialTemperaturePoint[] = tempRows
        .map((r) => ({
          tempK: Number(r.tempK),
          ...(r.k.trim() ? { k: Number(r.k) } : {}),
          ...(r.cp.trim() ? { cp: Number(r.cp) } : {}),
          ...(r.mu.trim() ? { mu: Number(r.mu) } : {}),
        }))
        .filter((r) => Number.isFinite(r.tempK));

      const parsedPlastic: MaterialStressStrainPoint[] =
        matPhase === 'Solid' || matPhase === 'Composite'
          ? plasticRows
              .map((r) => ({ strain: Number(r.strain), stressMpa: Number(r.stressMpa) }))
              .filter((r) => Number.isFinite(r.strain) && Number.isFinite(r.stressMpa))
          : [];

      const res = await fetch('/api/materials', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: matName.trim(),
          category: 'Company Custom',
          phaseOrType: matPhase,
          density: matDensity.trim(),
          viscosity: matViscosity.trim(),
          thermalConductivity: matConductivity.trim(),
          specificHeat: matSpecificHeat.trim(),
          elasticModulus: matPhase !== 'Fluid' && matPhase !== 'Gas' ? matModulus.trim() : '',
          poissonRatio: matPhase !== 'Fluid' && matPhase !== 'Gas' ? matPoisson.trim() : '',
          yieldStrength: matPhase !== 'Fluid' && matPhase !== 'Gas' ? matYield.trim() : '',
          temperatureCurve: parsedTemp,
          stressStrainCurve: parsedPlastic,
          notes: [matDescription.trim(), matApplications.trim()].filter(Boolean).join(' · '),
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        throw new Error(body?.detail || body?.error || `Failed to save material (${res.status})`);
      }
      setMatName('');
      setMatDescription('');
      setMatApplications('');
      setShowCreateForm(false);
      setActiveCategory('Company Custom');
      setAppliedToast(
        isAr
          ? `تم حفظ المادة المخصصة "${body.material?.name}" في قاعدة بيانات مساحة العمل.`
          : `Saved custom material "${body.material?.name}" to workspace database.`,
      );
      await fetchCustomMaterials();
    } catch (err: any) {
      setErrorMsg(err?.message || (isAr ? 'فشل حفظ المادة المخصصة' : 'Failed to save custom material'));
    } finally {
      setSavingCustom(false);
    }
  };

  const handleDeleteCustom = async (mat: MaterialLibraryItem) => {
    if (readOnly || !mat.isCustom) return;
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/materials/${encodeURIComponent(mat.id)}`, {
        method: 'DELETE',
        headers: withEnterpriseAuthHeaders(),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.detail || body?.error || `Delete failed (${res.status})`);
      }
      setAppliedToast(
        isAr ? `تم حذف المادة المخصصة "${mat.name}".` : `Deleted custom material "${mat.nameEn}".`,
      );
      await fetchCustomMaterials();
    } catch (err: any) {
      setErrorMsg(err?.message || (isAr ? 'فشل حذف المادة' : 'Failed to delete material'));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-200">
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className="bg-slate-900 border border-slate-800 rounded-3xl max-w-5xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/90 gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center">
              <Database className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-bold text-slate-100">
                  {isAr ? 'مكتبة المواد الهندسية' : 'Engineering Materials Database'}
                </h2>
                <span className="px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-amber-500/20 text-amber-300 border border-amber-500/30">
                  ASME / Custom f(T) &amp; σ-ε
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {isAr
                  ? 'مواد قياسية معتمدة مع مواد مخصصة محفوظة لمساحة العمل ومنحنيات f(T) واللدونة'
                  : 'Standard certified materials + workspace-persisted custom alloys & fluids with tabular f(T) and plasticity curves'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!readOnly && (
              <button
                type="button"
                onClick={() => setShowCreateForm((v) => !v)}
                className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-colors ${
                  showCreateForm
                    ? 'bg-slate-800 text-slate-200 border border-slate-700'
                    : 'bg-sky-600 hover:bg-sky-500 text-white'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>
                  {showCreateForm
                    ? isAr
                      ? 'إغلاق المحرر'
                      : 'Close Editor'
                    : isAr
                      ? 'إضافة مادة مخصصة'
                      : 'Add Custom Material'}
                </span>
              </button>
            )}
            <button type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center transition-colors shrink-0"
              title={isAr ? 'إغلاق' : 'Close'}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Toolbar */}
        <div className="px-6 py-3 bg-slate-950/70 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="relative flex-1 min-w-[200px]">
            <Search className={`w-4 h-4 text-slate-500 absolute ${isAr ? 'right-3' : 'left-3'} top-1/2 -translate-y-1/2`} />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                isAr
                  ? 'ابحث باسم المادة أو السبيكة أو التطبيق الهندسي...'
                  : 'Search material name, alloy code, or engineering application...'
              }
              className={`w-full ${isAr ? 'pr-9 pl-4' : 'pl-9 pr-4'} py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-200 placeholder-slate-500 text-xs focus:outline-none focus:border-amber-500 transition-colors`}
            />
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {categories.map((cat) => (
              <button type="button"
                key={cat.id}
                onClick={() => setActiveCategory(cat.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                  activeCategory === cat.id
                    ? 'bg-amber-500 text-slate-950 font-bold shadow-sm'
                    : 'bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-slate-200 border border-slate-700'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-4 flex-1">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-200 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {appliedToast && (
            <div className="p-3 rounded-xl bg-emerald-950 border border-emerald-500/40 text-emerald-300 text-xs font-bold flex items-center gap-2">
              <Check className="w-4 h-4 text-emerald-400" />
              <span>{appliedToast}</span>
            </div>
          )}

          {/* Create Custom Material Form */}
          {showCreateForm && !readOnly && (
            <form
              onSubmit={handleSaveCustomMaterial}
              className="rounded-2xl border border-sky-500/40 bg-slate-950/90 p-4 space-y-4 text-xs"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="font-bold text-sky-300">
                  {isAr
                    ? 'إنشاء مادة هندسية مخصصة لمساحة العمل (محفوظة في قاعدة البيانات)'
                    : 'Create Workspace Custom Engineering Material (Persisted to Database)'}
                </div>
                <span className="font-mono text-[10px] text-slate-400">Tenant-Isolated · POST /api/materials</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <input
                  type="text"
                  required
                  value={matName}
                  onChange={(e) => setMatName(e.target.value)}
                  placeholder={isAr ? 'اسم المادة (مثل: Inconel 718)' : 'Material Name (e.g., Inconel 718 / Custom Oil)'}
                  className="sm:col-span-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-slate-100"
                />
                <select
                  value={matPhase}
                  onChange={(e) => setMatPhase(e.target.value as 'Solid' | 'Fluid' | 'Gas' | 'Composite')}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-slate-100"
                >
                  <option value="Solid">Solid (FEA / CHT)</option>
                  <option value="Fluid">Fluid (CFD / Thermal)</option>
                  <option value="Gas">Gas (Compressible CFD)</option>
                  <option value="Composite">Composite / PCM</option>
                </select>
                <input
                  type="text"
                  required
                  value={matDensity}
                  onChange={(e) => setMatDensity(e.target.value)}
                  placeholder="Density ρ (e.g. 8190 kg/m³)"
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                />
                <input
                  type="text"
                  value={matConductivity}
                  onChange={(e) => setMatConductivity(e.target.value)}
                  placeholder="Thermal Conductivity k (W/m·K)"
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                />
                <input
                  type="text"
                  value={matSpecificHeat}
                  onChange={(e) => setMatSpecificHeat(e.target.value)}
                  placeholder="Specific Heat Cp (J/kg·K)"
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                />
                {(matPhase === 'Fluid' || matPhase === 'Gas' || matPhase === 'Composite') && (
                  <input
                    type="text"
                    value={matViscosity}
                    onChange={(e) => setMatViscosity(e.target.value)}
                    placeholder="Dynamic Viscosity μ (Pa·s)"
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                  />
                )}
                {(matPhase === 'Solid' || matPhase === 'Composite') && (
                  <>
                    <input
                      type="text"
                      value={matModulus}
                      onChange={(e) => setMatModulus(e.target.value)}
                      placeholder="Young's Modulus E (e.g. 205 GPa)"
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                    />
                    <input
                      type="text"
                      value={matPoisson}
                      onChange={(e) => setMatPoisson(e.target.value)}
                      placeholder="Poisson Ratio ν (e.g. 0.29)"
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                    />
                    <input
                      type="text"
                      value={matYield}
                      onChange={(e) => setMatYield(e.target.value)}
                      placeholder="Yield Strength σy (e.g. 1035 MPa)"
                      className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-slate-100"
                    />
                  </>
                )}
                <input
                  type="text"
                  value={matDescription}
                  onChange={(e) => setMatDescription(e.target.value)}
                  placeholder={isAr ? 'الوصف / المواصفة القياسية' : 'Description / Specification Standard'}
                  className="sm:col-span-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-slate-100"
                />
                <input
                  type="text"
                  value={matApplications}
                  onChange={(e) => setMatApplications(e.target.value)}
                  placeholder={isAr ? 'التطبيقات الصناعية' : 'Industrial Applications'}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-slate-100"
                />
              </div>

              {/* Tabular f(T) & Stress-Strain Curves */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-semibold text-amber-300 text-[11px]">
                      <Thermometer className="w-3.5 h-3.5" />
                      {isAr ? 'منحنى الخصائص بدلالة الحرارة f(T)' : 'Temperature-Dependent Curve f(T)'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setTempRows((r) => [...r, { tempK: '', k: '', cp: '', mu: '' }])}
                      className="text-[10px] font-mono text-sky-400 hover:underline"
                    >
                      + Row
                    </button>
                  </div>
                  {tempRows.map((row, idx) => (
                    <div key={idx} className="grid grid-cols-4 gap-1.5">
                      <input
                        type="number"
                        step="any"
                        value={row.tempK}
                        onChange={(e) =>
                          setTempRows((rows) =>
                            rows.map((item, i) => (i === idx ? { ...item, tempK: e.target.value } : item)),
                          )
                        }
                        placeholder="T (K)"
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                      />
                      <input
                        type="number"
                        step="any"
                        value={row.k}
                        onChange={(e) =>
                          setTempRows((rows) =>
                            rows.map((item, i) => (i === idx ? { ...item, k: e.target.value } : item)),
                          )
                        }
                        placeholder="k(T)"
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                      />
                      <input
                        type="number"
                        step="any"
                        value={row.cp}
                        onChange={(e) =>
                          setTempRows((rows) =>
                            rows.map((item, i) => (i === idx ? { ...item, cp: e.target.value } : item)),
                          )
                        }
                        placeholder="Cp(T)"
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                      />
                      <input
                        type="number"
                        step="any"
                        value={row.mu}
                        onChange={(e) =>
                          setTempRows((rows) =>
                            rows.map((item, i) => (i === idx ? { ...item, mu: e.target.value } : item)),
                          )
                        }
                        placeholder="μ(T)"
                        className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                      />
                    </div>
                  ))}
                </div>

                {(matPhase === 'Solid' || matPhase === 'Composite') && (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1.5 font-semibold text-rose-300 text-[11px]">
                        <Activity className="w-3.5 h-3.5" />
                        {isAr ? 'منحنى اللدونة اللاخطي (ε vs σ MPa)' : 'Nonlinear Plasticity Curve (ε vs σ MPa)'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPlasticRows((r) => [...r, { strain: '', stressMpa: '' }])}
                        className="text-[10px] font-mono text-sky-400 hover:underline"
                      >
                        + Row
                      </button>
                    </div>
                    {plasticRows.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-2 gap-1.5">
                        <input
                          type="number"
                          step="any"
                          value={row.strain}
                          onChange={(e) =>
                            setPlasticRows((rows) =>
                              rows.map((item, i) => (i === idx ? { ...item, strain: e.target.value } : item)),
                            )
                          }
                          placeholder="Plastic Strain ε"
                          className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                        />
                        <input
                          type="number"
                          step="any"
                          value={row.stressMpa}
                          onChange={(e) =>
                            setPlasticRows((rows) =>
                              rows.map((item, i) => (i === idx ? { ...item, stressMpa: e.target.value } : item)),
                            )
                          }
                          placeholder="True Stress σ (MPa)"
                          className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreateForm(false)}
                  className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-300 hover:bg-slate-800"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={savingCustom}
                  className="flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-4 py-1.5 font-semibold text-white disabled:opacity-50"
                >
                  {savingCustom && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isAr ? 'حفظ في مكتبة مساحة العمل' : 'Save to Workspace Library'}</span>
                </button>
              </div>
            </form>
          )}

          {loadingCustom && (
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>{isAr ? 'جارٍ مزامنة المواد المخصصة...' : 'Syncing workspace custom materials…'}</span>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {filteredMaterials.map((item) => {
              const isCurrent =
                currentMaterialName === item.properties.name ||
                currentMaterialName === item.name ||
                currentMaterialName === item.nameEn;
              const tempCount = item.properties.temperatureCurve?.length ?? 0;
              const plasticCount = item.properties.stressStrainCurve?.length ?? 0;
              return (
                <div
                  key={item.id}
                  className={`p-4 rounded-2xl border transition-all flex flex-col justify-between space-y-3 relative overflow-hidden ${
                    isCurrent
                      ? 'bg-amber-950/30 border-amber-500/60 shadow-lg shadow-amber-950/20'
                      : 'bg-slate-950/70 hover:bg-slate-950 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold font-mono border ${
                            item.isCustom
                              ? 'bg-sky-500/15 text-sky-300 border-sky-500/40'
                              : 'bg-slate-800 text-amber-400 border-slate-700'
                          }`}
                        >
                          {item.category}
                        </span>
                        {tempCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded font-mono text-[9.5px] bg-amber-500/10 text-amber-300 border border-amber-500/30">
                            f(T): {tempCount} pts
                          </span>
                        )}
                        {plasticCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded font-mono text-[9.5px] bg-rose-500/10 text-rose-300 border border-rose-500/30">
                            σ-ε: {plasticCount} pts
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {isCurrent && (
                          <span className="flex items-center gap-1 text-emerald-400 font-bold text-[10px] bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                            <CheckCircle2 className="w-3 h-3" />
                            <span>{isAr ? 'نشطة' : 'Active'}</span>
                          </span>
                        )}
                        {item.isCustom && !readOnly && (
                          <button
                            type="button"
                            onClick={() => handleDeleteCustom(item)}
                            title={isAr ? 'حذف المادة المخصصة' : 'Delete custom workspace material'}
                            className="p-1 rounded text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      <h3 className="font-bold text-sm text-slate-100">
                        {isAr ? item.name : item.nameEn}
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                        {isAr ? item.description : item.descriptionEn}
                      </p>
                    </div>

                    {/* Properties Matrix */}
                    <div className="grid grid-cols-2 gap-1.5 p-2.5 rounded-xl bg-slate-900/90 border border-slate-800/80 text-[11px] font-mono">
                      <div>
                        <span className="text-slate-500 block">Density (ρ):</span>
                        <span className="text-slate-200 font-bold">{item.properties.density}</span>
                      </div>
                      {item.properties.viscosity && (
                        <div>
                          <span className="text-slate-500 block">Viscosity (μ):</span>
                          <span className="text-sky-400 font-bold">{item.properties.viscosity}</span>
                        </div>
                      )}
                      {item.properties.elasticModulus && (
                        <div>
                          <span className="text-slate-500 block">Young&apos;s Modulus (E):</span>
                          <span className="text-emerald-400 font-bold">{item.properties.elasticModulus}</span>
                        </div>
                      )}
                      {item.properties.yieldStrength && (
                        <div>
                          <span className="text-slate-500 block">Yield Strength (σy):</span>
                          <span className="text-rose-400 font-bold">{item.properties.yieldStrength}</span>
                        </div>
                      )}
                      {item.properties.thermalConductivity && (
                        <div>
                          <span className="text-slate-500 block">Conductivity (k):</span>
                          <span className="text-amber-400 font-bold">{item.properties.thermalConductivity}</span>
                        </div>
                      )}
                      {item.properties.specificHeat && (
                        <div>
                          <span className="text-slate-500 block">Specific Heat (Cp):</span>
                          <span className="text-indigo-400 font-bold">{item.properties.specificHeat}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between gap-2">
                    <span className="text-[10px] text-slate-400 truncate max-w-[220px]">
                      {isAr ? item.applications : item.applicationsEn}
                    </span>
                    <button
                      type="button"
                      disabled={readOnly}
                      onClick={() => handleApply(item)}
                      className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md shadow-amber-950/40 flex items-center gap-1.5 transition-all active:scale-95 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>
                        {readOnly
                          ? isAr
                            ? 'قراءة فقط'
                            : 'Read-Only'
                          : isAr
                            ? 'تطبيق المادة'
                            : 'Apply Material'}
                      </span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
