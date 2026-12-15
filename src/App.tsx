import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { HeatmapCanvas } from './HeatmapCanvas';
import {
  Layers,
  Grid3X3,
  Palette,
  ShieldCheck,
  Table as TableIcon,
  FileText,
  Cpu,
  Upload,
  RotateCcw,
  FolderOpen,
  Save,
  Check,
  X,
  PlusCircle,
  Database,
  Sliders,
  Cloud,
  Printer,
  FileSpreadsheet,
  FileCode,
  Globe,
  FlaskConical,
  Download,
  Sparkles,
  Target,
  Shield,
} from 'lucide-react';
import {
  ThesisProject,
  BoundaryCondition,
  CloudServerConfig,
} from './types/thesis';
import { StudioHeader, HeaderMenuGroup } from './components/StudioHeader';
import { SimulationTree, TreeAction } from './components/SimulationTree';
import type { BoundaryMarker } from './components/Interactive3DViewport';
import { PropertiesPanel, PanelDocument } from './components/PropertiesPanel';
import { SolverConsole } from './components/SolverConsole';
import { CleanWorkspaceHome } from './components/CleanWorkspaceHome';
import { ErrorBoundary, PanelLoadingFallback } from './components/ErrorBoundary';
import {
  DEFAULT_SIMULATION_INPUTS,
  SimulationInputs,
  WorkflowStep,
  defaultSimulationTypeForField,
  getMissingSimulationInputs,
} from './types/studio';
import {
  exportToWordDocument,
  exportToCSV,
  exportToLatex,
  exportToJournalHTML,
  hasRealSimulationRun,
} from './utils/exporter';
import { withEnterpriseAuthHeaders } from './utils/enterpriseAuth';
import { extractApiError, readJson } from './utils/apiError';
import type { VVBenchmarkTemplate } from './data/vvBenchmarks';
import type { SweepCaseRow } from './components/PhysicsSetupStudio';
import { useEnterpriseSession } from './hooks/useEnterpriseSession';
import { EnterpriseLoginGate } from './components/EnterpriseLoginGate';
import { IndustrialTurnkeyWizard } from './components/IndustrialTurnkeyWizard';
import { PreFlightPhysicsBanner } from './components/PreFlightPhysicsBanner';
import { InteractiveUserManualModal } from './components/InteractiveUserManualModal';
import { CertifiedDossierModal } from './components/CertifiedDossierModal';
import { useProjectWorkspace } from './hooks/useProjectWorkspace';
import { useCadPreparation } from './hooks/useCadPreparation';
import { useSolverExecution } from './hooks/useSolverExecution';
import { STUDIO_I18N, StudioLocale } from './utils/i18n';

// Lazy-loaded heavy 3D viewport, analytics/document tabs, and workbench modals
const ViewportCanvas = React.lazy(() =>
  import('./components/ViewportCanvas').then((m) => ({ default: m.ViewportCanvas })),
);
const OverviewTab = React.lazy(() =>
  import('./components/OverviewTab').then((m) => ({ default: m.OverviewTab })),
);
const MeshStudyTab = React.lazy(() =>
  import('./components/MeshStudyTab').then((m) => ({ default: m.MeshStudyTab })),
);
const ContoursTab = React.lazy(() =>
  import('./components/ContoursTab').then((m) => ({ default: m.ContoursTab })),
);
const ValidationTab = React.lazy(() =>
  import('./components/ValidationTab').then((m) => ({ default: m.ValidationTab })),
);
const TablesTab = React.lazy(() =>
  import('./components/TablesTab').then((m) => ({ default: m.TablesTab })),
);
const ThesisReportTab = React.lazy(() =>
  import('./components/ThesisReportTab').then((m) => ({ default: m.ThesisReportTab })),
);
const PhysicsSetupStudio = React.lazy(() =>
  import('./components/PhysicsSetupStudio').then((m) => ({ default: m.PhysicsSetupStudio })),
);
const ScriptUploaderModal = React.lazy(() =>
  import('./components/ScriptUploaderModal').then((m) => ({ default: m.ScriptUploaderModal })),
);
const ProjectsLibraryModal = React.lazy(() =>
  import('./components/ProjectsLibraryModal').then((m) => ({ default: m.ProjectsLibraryModal })),
);
const CloudServerSettingsModal = React.lazy(() =>
  import('./components/CloudServerSettingsModal').then((m) => ({
    default: m.CloudServerSettingsModal,
  })),
);
const EnterpriseAdminModal = React.lazy(() =>
  import('./components/EnterpriseAdminModal').then((m) => ({ default: m.EnterpriseAdminModal })),
);
const AuditReportModal = React.lazy(() =>
  import('./components/AuditReportModal').then((m) => ({ default: m.AuditReportModal })),
);
const MeshGenerativeTool = React.lazy(() =>
  import('./components/MeshGenerativeTool').then((m) => ({ default: m.MeshGenerativeTool })),
);
const NewProjectModal = React.lazy(() =>
  import('./components/NewProjectModal').then((m) => ({ default: m.NewProjectModal })),
);
const MaterialsDatabaseModal = React.lazy(() =>
  import('./components/MaterialsDatabaseModal').then((m) => ({
    default: m.MaterialsDatabaseModal,
  })),
);
const ParametricSweepTool = React.lazy(() =>
  import('./components/ParametricSweepTool').then((m) => ({ default: m.ParametricSweepTool })),
);
const PhysicsAiTab = React.lazy(() => import('./components/PhysicsAiTab').then((m) => ({ default: m.PhysicsAiTab })));
const OptimizationTab = React.lazy(() => import('./components/OptimizationTab').then((m) => ({ default: m.OptimizationTab })));

export type TabType = 'report' | 'contours' | 'mesh' | 'validation' | 'tables' | 'overview' | 'wizard' | 'physics_ai' | 'optimization';

const parseNumericProperty = (raw: unknown): number | null => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '');
  const match = cleaned.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
  if (!match) return null;
  const val = Number(match[0]);
  return Number.isFinite(val) ? val : null;
};

export default function App() {
  // Top-level workbench UI state
  const [locale, setLocale] = useState<StudioLocale>('en');
  const t = STUDIO_I18N[locale];
  const [activeTab, setActiveTab] = useState<TabType>('overview');
  const [activeStep, setActiveStep] = useState<WorkflowStep>('geometry');
  const [documentOpen, setDocumentOpen] = useState<boolean>(false);
  const [selectedBoundaryIndex, setSelectedBoundaryIndex] = useState<number | null>(null);
  const [viewportBoundaryMarkers, setViewportBoundaryMarkers] = useState<BoundaryMarker[]>([]);
  const [viewportRegionBox, setViewportRegionBox] = useState<{
    min: [number, number, number];
    max: [number, number, number];
  } | null>(null);
  const [simulationInputs, setSimulationInputs] = useState<SimulationInputs>(
    DEFAULT_SIMULATION_INPUTS,
  );
  const [appliedPhysicsOverrides, setAppliedPhysicsOverrides] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Modal visibility flags
  const [isNewProjectModalOpen, setIsNewProjectModalOpen] = useState<boolean>(false);
  const [isIndustrialWizardOpen, setIsIndustrialWizardOpen] = useState<boolean>(false);
  const pendingWizardInputsRef = useRef<SimulationInputs | null>(null);
  const [isMaterialsModalOpen, setIsMaterialsModalOpen] = useState<boolean>(false);
  const [isParametricSweepOpen, setIsParametricSweepOpen] = useState<boolean>(false);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState<boolean>(false);
  const [isProjectsLibraryOpen, setIsProjectsLibraryOpen] = useState<boolean>(false);
  const [isCloudModalOpen, setIsCloudModalOpen] = useState<boolean>(false);
  const [isAuditModalOpen, setIsAuditModalOpen] = useState<boolean>(false);
  const [isUserManualOpen, setIsUserManualOpen] = useState<boolean>(false);
  const [isCertifiedDossierOpen, setIsCertifiedDossierOpen] = useState<boolean>(false);
  const [isMeshGeneratorOpen, setIsMeshGeneratorOpen] = useState<boolean>(false);
  const [isEnterpriseModalOpen, setIsEnterpriseModalOpen] = useState<boolean>(false);

  const [cloudConfig, setCloudConfig] = useState<CloudServerConfig>(() => {
    const defaultCfg: CloudServerConfig = {
      backendUrl: 'http://127.0.0.1:8000',
      workingDirectory: '/app/jobs',
      parallelCores: 8,
      storageCapacityGb: 400,
      solverBackend: 'openfoam',
      licenseServerHost: '127.0.0.1',
      licenseFlexNetPort: 1055,
      licenseAnsysLiPort: 2325,
      licenseType: 'open_source_unlicensed',
      autoFallbackToOpenSource: false,
      status: 'unconfigured',
    };
    try {
      const saved = localStorage.getItem('workbench_cloud_config');
      if (!saved) return defaultCfg;
      const parsed = JSON.parse(saved);
      if (
        parsed.backendUrl === 'http://127.0.0.1:8001' ||
        parsed.backendUrl === 'http://localhost:8001'
      ) {
        parsed.backendUrl = 'http://127.0.0.1:8000';
      }
      if (parsed.solverBackend === 'scipy_deterministic') {
        parsed.solverBackend = 'openfoam';
      }
      if (parsed.workingDirectory === '/data/ansys_workspace') {
        parsed.workingDirectory = '/app/jobs';
      }
      return { ...defaultCfg, ...parsed };
    } catch {
      return defaultCfg;
    }
  });

  const notify = useCallback((message: string, durationMs = 3500) => {
    setSaveToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    if (durationMs > 0) {
      toastTimerRef.current = window.setTimeout(() => {
        setSaveToast(null);
        toastTimerRef.current = null;
      }, durationMs);
    }
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    [],
  );

  // 1. Enterprise RBAC session + live Docker/Celery cluster health + Core-Hours metering
  const session = useEnterpriseSession();
  const isAdmin =
    session.authMode === 'local_open' ||
    Boolean(session.currentUser?.authenticated && session.currentUser.role === 'admin');

  // Load workspace-scoped HPC configuration from server (fallback to browser cache if offline)
  useEffect(() => {
    let cancelled = false;
    fetch('/api/enterprise/workspace-config', {
      headers: withEnterpriseAuthHeaders(),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (cancelled || !body?.config || typeof body.config !== 'object') return;
        if (Object.keys(body.config).length > 0) {
          setCloudConfig((prev) => ({ ...prev, ...body.config }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.workspaceId, session.workspaceVersion]);

  useEffect(() => {
    try {
      localStorage.setItem('workbench_cloud_config', JSON.stringify(cloudConfig));
    } catch (e) {
      console.error('Error saving cloud config:', e);
    }
  }, [cloudConfig]);

  // 2. Server-backed multi-tenant projects, revisions, collaborator ACLs & storage quota
  const handleProjectOpened = useCallback(() => {
    setActiveTab('overview');
  }, []);

  const workspace = useProjectWorkspace({
    enterpriseAuthToken: session.enterpriseAuthToken,
    workspaceId: session.workspaceId,
    workspaceVersion: session.workspaceVersion,
    onNotify: notify,
    onProjectOpened: handleProjectOpened,
  });

  const { currentProject, setCurrentProject } = workspace;

  // Bridge ref so CAD preparation can log into SolverConsole without circular hook dependencies
  const solverBridgeRef = useRef<{
    appendLog: (line: string) => void;
    recordIssue: (message: string, severity?: 'error' | 'warning') => void;
    showErrors: () => void;
    showLogs: () => void;
  }>({
    appendLog: () => {},
    recordIssue: () => {},
    showErrors: () => {},
    showLogs: () => {},
  });

  // 3. CAD upload, OpenCASCADE B-Rep inspection, fluid extraction, assembly prep & Gmsh preview
  const cad = useCadPreparation({
    currentProject,
    setCurrentProject,
    simulationInputs,
    setSimulationInputs,
    onNotify: notify,
    onAppendLog: useCallback((line: string) => solverBridgeRef.current.appendLog(line), []),
    onRecordIssue: useCallback(
      (message: string, severity?: 'error' | 'warning') =>
        solverBridgeRef.current.recordIssue(message, severity),
      [],
    ),
    onShowErrorsTab: useCallback(() => solverBridgeRef.current.showErrors(), []),
    onShowLogsTab: useCallback(() => solverBridgeRef.current.showLogs(), []),
  });

  // 4. Simulation dispatch, SSE streaming, cancellation, checkpoint resume & mesh study
  const solver = useSolverExecution({
    currentProject,
    setCurrentProject,
    simulationInputs,
    appliedPhysicsOverrides,
    viewportBoundaryMarkers,
    viewportRegionBox,
    uploadedCadStl: cad.uploadedCadStl,
    preparedCadPath: cad.preparedCadPath,
    cadUnitOverride: cad.cadUnitOverride,
    cadAssembly: cad.cadAssembly,
    onNotify: notify,
  });

  solverBridgeRef.current = {
    appendLog: solver.appendSolverLog,
    recordIssue: solver.recordIssue,
    showErrors: () => solver.setConsoleTab('errors'),
    showLogs: () => solver.setConsoleTab('logs'),
  };

  // Reset transient per-project state when switching active project
  const { resetSolverState } = solver;
  const { resetCadState } = cad;
  useEffect(() => {
    resetSolverState();
    resetCadState();
    setDocumentOpen(false);
    setActiveStep('geometry');
    setSelectedBoundaryIndex(null);
    setSimulationInputs((previous) => ({
      ...previous,
      simulationType: defaultSimulationTypeForField(currentProject?.field),
    }));
  }, [currentProject?.id, resetCadState, resetSolverState]);

  // Refresh real Core-Hours compute metering automatically after a job completes
  const { refreshMetering } = session;
  useEffect(() => {
    if (solver.solverJobStatus === 'completed') {
      refreshMetering().catch(() => {});
    }
  }, [solver.solverJobStatus, refreshMetering]);

  // Apply wizard nanofluid / flow regime case to active project & solver inputs
  const handleApplyWizardCaseToProject = (row: SweepCaseRow) => {
    const isFea = row.geometryMode === 'structural_fea';
    const isCht = row.heatFlux > 0 || (row.wallTempK ?? 0) > row.inletTempK + 0.1;
    const simType = isFea ? 'Structural_Static' : isCht ? 'CHT_Coupled' : 'CFD_Incompressible';
    setAppliedPhysicsOverrides(
      isFea
        ? {
            simulation_type: 'Structural_Static',
            geometry_mode: row.geometryMode,
            domain_length: row.domainLengthM,
            domain_height: row.dhMeters,
            pressure_load_mpa: row.velocity,
            elastic_modulus_gpa: row.elasticModulusGpa,
            ...(Number.isFinite(row.elasticModulusGpa) ? { young_modulus: Number(row.elasticModulusGpa) * 1e9 } : {}),
            poisson_ratio: row.poissonRatio,
            yield_strength_mpa: row.yieldStrengthMpa,
            support_type: row.supportType,
          }
        : {
            simulation_type: simType,
            geometry_mode: row.geometryMode,
            domain_length: row.domainLengthM,
            domain_height: row.dhMeters,
            hydraulic_diameter: row.dhMeters,
            velocity: row.velocity,
            inlet_temperature: row.inletTempK,
            heat_flux: row.heatFlux,
            wall_temperature: row.wallTempK,
            density: row.rhoEff,
            viscosity: row.muEff,
            fluid_density: row.rhoEff,
            dynamic_viscosity: row.muEff,
            thermal_conductivity: row.kEff,
            specific_heat: row.cpEff,
            turbulence_model: row.regime,
            wave_count: row.waveCount,
            wave_amplitude_ratio: row.waveAmplitudeRatio,
          },
    );
    if (!currentProject) return;
    setSimulationInputs((prev) => ({
      ...prev,
      simulationType: simType,
      widthX: String(row.domainLengthM),
      heightY: String(row.dhMeters),
      velocity: String(row.velocity),
      temperature: String(row.inletTempK),
      pressure: prev.pressure || '101325',
      meshSize: prev.meshSize || String(Number((row.dhMeters / 10).toFixed(4))),
      thermalConductivity: String(row.kEff),
      ...(isFea ? {} : { fluidDensity: String(row.rhoEff), dynamicViscosity: String(row.muEff) }),
    }));
    setCurrentProject((prev) =>
      prev
        ? {
            ...prev,
            material: {
              name: row.fluidLabel,
              phaseOrType: isFea ? 'Solid' : 'Fluid',
              density: `${row.rhoEff} kg/m³`,
              viscosity: `${row.muEff} Pa·s`,
              thermalConductivity: `${row.kEff} W/(m·K)`,
              specificHeat: `${row.cpEff} J/(kg·K)`,
            },
            solver: {
              ...prev.solver,
              scheme: `Second Order Upwind (${row.regime}, Re=${row.reynolds})`,
            },
            workbenchComponents: prev.workbenchComponents?.map((wb) =>
              wb.type === 'Engineering Data'
                ? { ...wb, status: 'Up-to-date', details: `${row.fluidLabel} (k=${row.kEff} W/m·K)` }
                : wb,
            ),
          }
        : prev,
    );
    notify(
      locale === 'ar'
        ? `تم تطبيق خواص (${row.fluidLabel}) وسرعة (${row.velocity} m/s) ونموذج (${row.regime}) على المشروع.`
        : `Applied ${row.fluidLabel} properties (v=${row.velocity} m/s, ${row.regime}) to project.`,
      4000,
    );
  };

  const handleSelectMaterialFromDatabase = (mat: any) => {
    if (!currentProject) return;
    setCurrentProject({
      ...currentProject,
      material: mat,
      workbenchComponents: currentProject.workbenchComponents?.map((wb) =>
        wb.type === 'Engineering Data'
          ? { ...wb, details: `${mat.name} (${locale === 'ar' ? 'كثافة' : 'ρ'} = ${mat.density})` }
          : wb,
      ),
    });

    const densityVal = parseNumericProperty(mat.density);
    const kVal = parseNumericProperty(mat.thermalConductivity);
    const cpVal = parseNumericProperty(mat.specificHeat);
    const poissonVal = parseNumericProperty(mat.poissonRatio);
    const viscVal = parseNumericProperty(mat.viscosity);
    const rawModulus = typeof mat.elasticModulus === 'string' ? mat.elasticModulus : '';
    const modulusBase = parseNumericProperty(rawModulus);
    let youngPa: number | null = null;
    if (modulusBase !== null) {
      if (/gpa/i.test(rawModulus)) youngPa = modulusBase * 1e9;
      else if (/mpa/i.test(rawModulus)) youngPa = modulusBase * 1e6;
      else youngPa = modulusBase;
    }

    const isFluidMat = String(mat.phaseOrType || '').toLowerCase() === 'fluid';
    setSimulationInputs((prev) => ({
      ...prev,
      ...(densityVal !== null
        ? isFluidMat
          ? { fluidDensity: String(densityVal) }
          : { density: String(densityVal) }
        : {}),
      ...(viscVal !== null ? { dynamicViscosity: String(viscVal) } : {}),
      ...(youngPa !== null ? { youngModulus: String(youngPa) } : {}),
      ...(poissonVal !== null ? { poissonRatio: String(poissonVal) } : {}),
      ...(kVal !== null ? { thermalConductivity: String(kVal) } : {}),
      ...(cpVal !== null ? { specificHeat: String(cpVal) } : {}),
    }));

    notify(
      locale === 'ar'
        ? `تم تطبيق مادة (${mat.name}) ومزامنة خصائصها الفيزيائية مع المحلل بنجاح.`
        : `Applied material "${mat.name}" and synced physical properties with solver.`,
      3500,
    );
  };

  // Boundary condition management tied to viewport markers
  const handleBoundaryAdded = (marker: BoundaryMarker) => {
    if (!currentProject) return;
    const bcType =
      marker.type === 'Inlet'
        ? 'Velocity Inlet'
        : marker.type === 'Outlet'
          ? 'Pressure Outlet'
          : marker.type === 'HeatSource'
            ? 'Heat Flux Wall'
            : marker.type === 'Load'
              ? 'Force Load'
              : marker.type === 'Fixed'
                ? 'Fixed Support'
                : 'No-slip Wall';
    const bcValue =
      marker.value !== undefined
        ? String(marker.value)
        : marker.type === 'Inlet'
          ? simulationInputs.velocity
          : '0.0';
    const bcUnit =
      marker.unit ||
      (marker.type === 'Inlet' ? 'm/s' : marker.type === 'HeatSource' ? 'W/m²' : 'Pa');
    const newBc: BoundaryCondition = {
      id: `bc_${Date.now()}`,
      markerId: marker.id,
      patchName: marker.patchName,
      name: marker.patchName
        ? `${marker.type} (${marker.patchName})`
        : `${marker.type} [${marker.point.map((p) => p.toFixed(1)).join(', ')}]`,
      type: bcType,
      value: bcValue,
      unit: bcUnit,
      description: marker.patchName
        ? `CAD Patch ${marker.patchName} · Normal n=(${marker.normal.map((n) => n.toFixed(2)).join(', ')})`
        : `Normal n=(${marker.normal.map((n) => n.toFixed(2)).join(', ')})`,
      location: marker.patchName ? `CAD Patch: ${marker.patchName}` : undefined,
      status: 'Defined',
    };
    const nextBcs = [...(currentProject.boundaryConditions || []), newBc];
    setCurrentProject({ ...currentProject, boundaryConditions: nextBcs });
    setSelectedBoundaryIndex(nextBcs.length - 1);
    notify(`Assigned ${bcType} (${newBc.name}) to Simulation Tree.`, 3000);
  };

  const handleUpdateBoundaryCondition = (idx: number, patch: Partial<BoundaryCondition>) => {
    if (!currentProject) return;
    const list = [...(currentProject.boundaryConditions || [])];
    if (!list[idx]) return;
    const updatedBc = { ...list[idx], ...patch };
    list[idx] = updatedBc;
    setCurrentProject({ ...currentProject, boundaryConditions: list });
    if (updatedBc.markerId && patch.value !== undefined) {
      const numericVal = parseFloat(patch.value);
      if (Number.isFinite(numericVal)) {
        setViewportBoundaryMarkers((prev) =>
          prev.map((m) =>
            m.id === updatedBc.markerId
              ? { ...m, value: numericVal, unit: updatedBc.unit }
              : m,
          ),
        );
      }
    }
  };

  const handleDeleteBoundaryCondition = (idx: number) => {
    if (!currentProject) return;
    const list = [...(currentProject.boundaryConditions || [])];
    const removed = list[idx];
    list.splice(idx, 1);
    setCurrentProject({ ...currentProject, boundaryConditions: list });
    if (removed?.markerId) {
      setViewportBoundaryMarkers((prev) => prev.filter((m) => m.id !== removed.markerId));
    }
    setSelectedBoundaryIndex((curr) =>
      curr === idx ? null : curr !== null && curr > idx ? curr - 1 : curr,
    );
  };

  const handleAddBoundaryCondition = (bc: BoundaryCondition) => {
    if (!currentProject) return;
    setCurrentProject({
      ...currentProject,
      boundaryConditions: [...(currentProject.boundaryConditions || []), bc],
    });
  };

  const openDocument = (doc: PanelDocument | 'wizard') => {
    setActiveTab(doc);
    setDocumentOpen(true);
  };

  const handlePrint = () => {
    if (!documentOpen || activeTab !== 'report') {
      openDocument('report');
      setTimeout(() => window.print(), 350);
    } else {
      window.print();
    }
  };

  const selectStep = (step: WorkflowStep) => {
    setActiveStep(step);
    setDocumentOpen(false);
  };

  const hasProject = currentProject !== null;
  const hasCompletedRun = hasRealSimulationRun(currentProject);
  const activeSolverTaskId = currentProject?.simulationRun?.taskId ?? null;

  const handleDownloadSolverCase = async (taskId: string) => {
    try {
      notify(`Packaging solver deck & VTK archive (${taskId.slice(0, 8)})…`, 10_000);
      const res = await fetch(`/api/jobs/${encodeURIComponent(taskId)}/export-case`, {
        headers: withEnterpriseAuthHeaders(),
      });
      if (!res.ok) {
        const errBody = await readJson(res);
        throw new Error(extractApiError(errBody, `Case export failed (${res.status})`));
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `naseer-case-${taskId.slice(0, 12)}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify(`Downloaded solver case archive (naseer-case-${taskId.slice(0, 8)}.zip)`, 3500);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Failed to export solver case archive';
      solver.recordIssue(msg, 'warning');
      solver.setConsoleTab('errors');
      solver.appendSolverLog(`[${new Date().toISOString()}] ERROR: ${msg}`);
    }
  };

  const runExport = async (kind: 'word' | 'html' | 'latex' | 'csv') => {
    if (!currentProject) return;
    try {
      if (kind === 'word') await exportToWordDocument(currentProject);
      else if (kind === 'html') await exportToJournalHTML(currentProject);
      else if (kind === 'latex') await exportToLatex(currentProject);
      else if (kind === 'csv') await exportToCSV(currentProject);
    } catch (error) {
      solver.recordIssue(error instanceof Error ? error.message : 'Report export failed', 'warning');
      solver.setConsoleTab('errors');
    }
  };

  const isViewer = session.isReadOnlyViewer;

  const stepActions: Record<WorkflowStep, TreeAction[]> = {
    geometry: [
      {
        id: 'import',
        label: locale === 'ar' ? 'استيراد نموذج CAD' : 'Import Model',
        icon: <Upload className="h-3.5 w-3.5" />,
        onClick: () => setIsUploadModalOpen(true),
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
    ],
    mesh: [
      {
        id: 'generator',
        label: locale === 'ar' ? 'مولّد الشبكة (Gmsh)' : 'Mesh Generator',
        icon: <Grid3X3 className="h-3.5 w-3.5" />,
        onClick: () => setIsMeshGeneratorOpen(true),
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
      {
        id: 'study',
        label: locale === 'ar' ? 'دراسة استقلالية الشبكة (GCI)' : 'Mesh Study (GCI)',
        icon: <Layers className="h-3.5 w-3.5" />,
        onClick: () => openDocument('mesh'),
      },
    ],
    physics: [
      {
        id: 'wizard',
        label: locale === 'ar' ? 'معالج القنوات والموائع النانوية' : 'Duct & Nanofluid Wizard',
        icon: <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />,
        onClick: () => openDocument('wizard'),
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
      {
        id: 'materials',
        label: locale === 'ar' ? 'مكتبة المواد (38 مادة)' : 'Materials Database',
        icon: <Database className="h-3.5 w-3.5" />,
        onClick: () => setIsMaterialsModalOpen(true),
      },
      {
        id: 'sweep',
        label: locale === 'ar' ? 'المسح البارامتري' : 'Parametric Sweep',
        icon: <Sliders className="h-3.5 w-3.5" />,
        onClick: () => setIsParametricSweepOpen(true),
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
    ],
    boundaries: [],
    contacts: [
      {
        id: 'setup',
        label: locale === 'ar' ? 'ملخص الأسطح المتلامسة' : 'Interface Overview',
        icon: <Cpu className="h-3.5 w-3.5" />,
        onClick: () => openDocument('overview'),
      },
    ],
    solution: [
      {
        id: 'setup',
        label: locale === 'ar' ? 'إعداد وتشغيل المحرك' : 'Solver Setup',
        icon: <Cpu className="h-3.5 w-3.5" />,
        onClick: () => openDocument('overview'),
      },
    ],
    post: [
      {
        id: 'contours',
        label: locale === 'ar' ? 'الكنتور والمتجهات (3D)' : 'Contours & Vectors',
        icon: <Palette className="h-3.5 w-3.5" />,
        onClick: () => openDocument('contours'),
      },
      {
        id: 'validation',
        label: locale === 'ar' ? 'التحقق والمطابقة' : 'Validation',
        icon: <ShieldCheck className="h-3.5 w-3.5" />,
        onClick: () => openDocument('validation'),
      },
      {
        id: 'tables',
        label: locale === 'ar' ? 'جداول البيانات' : 'Data Tables',
        icon: <TableIcon className="h-3.5 w-3.5" />,
        onClick: () => openDocument('tables'),
      },
      {
        id: 'report',
        label: locale === 'ar' ? 'التقرير الهندسي المعتمد' : 'Certified Report',
        icon: <FileText className="h-3.5 w-3.5" />,
        onClick: () => openDocument('report'),
      },
    ],
  };

  const menuGroups: HeaderMenuGroup[] = [
    {
      id: 'project',
      label: t.menuProject,
      items: [
        {
          id: 'new',
          label: t.newProject,
          icon: <PlusCircle className="h-3.5 w-3.5" />,
          onClick: () => setIsNewProjectModalOpen(true),
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: isViewer ? 'Read-Only Viewer role cannot create projects' : 'Create a new engineering CAE simulation project',
        },
        {
          id: 'industrial-wizard',
          label: locale === 'ar' ? 'المعالج الصناعي (3 خطوات)' : 'Industrial Wizard (3-Step)',
          icon: <Cpu className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => setIsIndustrialWizardOpen(true),
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: 'Launch 3-step industrial turnkey wizard for Heat Exchangers, Pumps, ASME Vessels & Battery Thermal',
        },
        {
          id: 'library',
          label: t.projectsLibrary,
          icon: <FolderOpen className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => setIsProjectsLibraryOpen(true),
          title: 'Open multi-tenant workspace projects, revisions & collaborator access',
        },
        {
          id: 'import',
          label: t.importFiles,
          icon: <Upload className="h-3.5 w-3.5" />,
          onClick: () => setIsUploadModalOpen(true),
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: isViewer ? 'Read-Only Viewer role cannot import files' : 'Import CAD geometry (.step/.stl/.iges), mesh, or solver deck',
        },
        {
          id: 'save',
          label: t.saveToLibrary,
          icon: <Save className="h-3.5 w-3.5" />,
          onClick: workspace.handleSaveCurrentProject,
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: isViewer
            ? 'Read-Only Viewer role cannot save revisions'
            : hasProject
              ? 'Save immutable snapshot revision to workspace server'
              : 'Open or create a project first',
        },
        {
          id: 'workflow',
          label: t.workflowGuide,
          icon: <Layers className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => setCurrentProject(null),
          title: 'Return to workspace dashboard & guided CAE workflow',
        },
        {
          id: 'close',
          label: t.closeProject,
          icon: <RotateCcw className="h-3.5 w-3.5" />,
          onClick: () => setCurrentProject(null),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject ? 'Close active project and return home' : 'No active project open',
        },
      ],
    },
    {
      id: 'tools',
      label: t.menuTools,
      items: [
        {
          id: 'user-manual',
          label: locale === 'ar' ? 'دليل الباحث والمهندس (PDF)' : 'Researcher & Engineer Manual (PDF)',
          icon: <FileText className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => setIsUserManualOpen(true),
          title: 'Open interactive step-by-step platform manual with PDF export',
        },
        {
          id: 'wizard',
          label: t.ductWizard,
          icon: <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: () => openDocument('wizard'),
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Internal duct, heat-exchanger & nanofluid parametric setup wizard',
        },
        {
          id: 'mesh',
          label: t.meshGenerator,
          icon: <Grid3X3 className="h-3.5 w-3.5" />,
          onClick: () => setIsMeshGeneratorOpen(true),
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: 'Gmsh tetrahedral/hexahedral mesh generator & checkMesh quality verifier',
        },
        {
          id: 'materials',
          label: t.materialsDb,
          icon: <Database className="h-3.5 w-3.5" />,
          onClick: () => setIsMaterialsModalOpen(true),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject
            ? 'Open ASME standard & workspace custom materials database'
            : 'Open a project to inspect or assign materials',
        },
        {
          id: 'sweep',
          label: t.parametricSweep,
          icon: <Sliders className="h-3.5 w-3.5" />,
          onClick: () => setIsParametricSweepOpen(true),
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject
            ? 'Design of Experiments (DOE) multi-case parametric sweep'
            : 'Open a project to run a parametric sweep',
        },
        {
          id: 'physics-ai',
          label: locale === 'ar' ? 'النموذج البديل الذكي (Physics-AI)' : 'Physics-AI Surrogate (GP + UQ)',
          icon: <Sparkles className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => openDocument('physics_ai'),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Train exact Gaussian Process / Kriging surrogates from real workspace runs with UQ & Docker verification',
        },
        {
          id: 'optimization',
          label: locale === 'ar' ? 'التحسين التصميمي (Pareto + Adjoint)' : 'Design Optimization (Pareto + Adjoint)',
          icon: <Target className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: () => openDocument('optimization'),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Bayesian GP-EI/ParEGO multi-objective Pareto optimization & OpenFOAM adjointOptimisationFoam',
        },
      ],
    },
    {
      id: 'export',
      label: t.menuExport,
      items: [
        {
          id: 'certified-dossier',
          label: locale === 'ar' ? 'شهادة الاعتماد الهندسي (SHA-256)' : 'Certified Engineering Dossier (SHA-256)',
          icon: <Shield className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: () => setIsCertifiedDossierOpen(true),
          disabled: !hasProject,
          title: 'Issue tamper-evident SHA-256 certified engineering report for a completed live solve',
        },
        {
          id: 'solver-zip',
          label: t.solverZip,
          icon: <Download className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => activeSolverTaskId && handleDownloadSolverCase(activeSolverTaskId),
          disabled: !activeSolverTaskId,
          disabledBadge: !activeSolverTaskId ? t.badgeRunRequired : undefined,
          title: activeSolverTaskId
            ? 'Download real solver case deck (OpenFOAM / CalculiX / Elmer / VTK / solver.log) as ZIP'
            : 'Run a solver job first to export its real case archive',
        },
        {
          id: 'word',
          label: t.exportWord,
          icon: <FileText className="h-3.5 w-3.5" />,
          onClick: () => runExport('word'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export certified B2B engineering simulation report (.doc) with tables & contours'
            : 'Requires a completed simulation run',
        },
        {
          id: 'html',
          label: t.exportHtml,
          icon: <Globe className="h-3.5 w-3.5" />,
          onClick: () => runExport('html'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export standalone ASME V&V 20 design verification report (HTML)'
            : 'Requires a completed simulation run',
        },
        {
          id: 'latex',
          label: t.exportLatex,
          icon: <FileCode className="h-3.5 w-3.5" />,
          onClick: () => runExport('latex'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export structured technical LaTeX report (.tex)'
            : 'Requires a completed simulation run',
        },
        {
          id: 'csv',
          label: t.exportCsv,
          icon: <FileSpreadsheet className="h-3.5 w-3.5" />,
          onClick: () => runExport('csv'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export raw simulation matrices & validation tables (.csv)'
            : 'Requires completed simulation results',
        },
        {
          id: 'print',
          label: t.printReport,
          icon: <Printer className="h-3.5 w-3.5" />,
          onClick: handlePrint,
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Print certified engineering verification report'
            : 'Requires completed simulation results',
        },
      ],
    },
    ...(isAdmin
      ? [
          {
            id: 'settings',
            label: t.menuInfrastructure,
            items: [
              {
                id: 'cloud',
                label: t.hpcCluster,
                icon: <Cloud className="h-3.5 w-3.5" />,
                onClick: () => setIsCloudModalOpen(true),
                title: 'Configure workspace MPI/OpenMP cluster, workers & server-synced HPC settings',
              },
              {
                id: 'enterprise',
                label: t.enterpriseConsole,
                icon: <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />,
                onClick: () => setIsEnterpriseModalOpen(true),
                title: 'Multi-tenant RBAC, Core-Hours metering, storage quotas, global job queue, S3 & K8s',
              },
            ],
          },
        ]
      : []),
  ];

  useEffect(() => {
    if (currentProject && pendingWizardInputsRef.current) {
      const nextInputs = pendingWizardInputsRef.current;
      pendingWizardInputsRef.current = null;
      setSimulationInputs(nextInputs);
    }
  }, [currentProject?.id]);

  const handleCreateIndustrialProject = useCallback(
    async (
      project: ThesisProject,
      inputs: SimulationInputs,
      cadAsset?: { name: string; base64: string } | null,
    ) => {
      pendingWizardInputsRef.current = inputs;
      setIsIndustrialWizardOpen(false);
      await workspace.handleCreateNewProject(project);
      setSimulationInputs(inputs);
      if (cadAsset) {
        cad.setUploadedCadStl(cadAsset);
        selectStep('geometry');
      } else {
        selectStep('physics');
      }
      notify(
        locale === 'ar'
          ? cadAsset
            ? `تم تجهيز الحالة الصناعية مع تصميمك (${cadAsset.name}) — افحص الهندسة ثم اضغط تشغيل.`
            : `تم تجهيز الحالة الصناعية "${project.title}" بمدخلات فيزيائية حقيقية — اضغط تشغيل لبدء المحاكاة.`
          : cadAsset
            ? `Industrial case ready with your CAD (${cadAsset.name}) — inspect geometry & click Run.`
            : `Industrial case "${project.title}" configured with real physics inputs — click Run to solve.`,
        5000,
      );
    },
    [workspace, cad, selectStep, locale, notify],
  );

  const missingInputs = getMissingSimulationInputs(simulationInputs);

  if (session.authMode === 'unknown') {
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center bg-slate-950 font-['Inter','Cairo',sans-serif] text-slate-200">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-sky-500 border-t-transparent" />
        <p className="mt-4 text-sm text-slate-400">
          {locale === 'ar' ? 'جاري التحقق من جلسة الأمان...' : 'Verifying enterprise security session…'}
        </p>
      </div>
    );
  }

  if (session.authMode === 'enforced' && !session.currentUser?.authenticated) {
    return (
      <EnterpriseLoginGate
        locale={locale}
        onToggleLocale={() => setLocale((prev) => (prev === 'en' ? 'ar' : 'en'))}
        hasUsers={session.hasUsers}
        adminPasscodeRequired={session.adminPasscodeRequired}
        onSignIn={session.signIn}
        onBootstrapSuccess={async (token: string) => {
          session.setEnterpriseAuthToken(token);
          await session.refreshSession();
        }}
      />
    );
  }

  return (
    <div
      dir="ltr"
      className="studio-root flex h-screen w-screen flex-col overflow-hidden bg-slate-950 font-['Inter','Cairo',sans-serif] text-slate-100 selection:bg-sky-500/30 selection:text-sky-100"
    >
      <StudioHeader
        projectTitle={currentProject?.title}
        hasProject={hasProject}
        onSaveProject={workspace.handleSaveCurrentProject}
        status={solver.solverJobStatus}
        progress={solver.solverProgress}
        canRun={hasProject && missingInputs.length === 0 && !isViewer}
        runDisabledReason={
          isViewer
            ? 'Viewer role is read-only. Ask a workspace admin for Engineer access to run simulations.'
            : !hasProject
              ? 'Open or create a project to run a simulation'
              : missingInputs.length > 0
                ? `Missing required inputs: ${missingInputs.join(', ')}`
                : undefined
        }
        engineLabel={
          session.clusterHealth.dockerOnline
            ? `Solvers: OpenFOAM · CalculiX · Gmsh · ElmerFEM (${session.clusterHealth.mpiCores} Cores)`
            : 'Solvers: OpenFOAM · CalculiX · Gmsh · ElmerFEM'
        }
        menuGroups={menuGroups}
        onRun={() => {
          solver.runSimulation().catch(() => {});
        }}
        onCancel={solver.cancelSimulation}
        onHome={() => setCurrentProject(null)}
        onOpenClusterMonitor={isAdmin ? () => setIsCloudModalOpen(true) : undefined}
        currentUser={session.currentUser}
        workspaceId={session.workspaceId}
        isReadOnlyViewer={isViewer}
        computeMetering={session.computeMetering}
        onOpenEnterprise={isAdmin ? () => setIsEnterpriseModalOpen(true) : undefined}
        onSignOut={() => {
          session.signOut();
          notify('Signed out of enterprise RBAC session.', 2500);
        }}
        locale={locale}
        onToggleLocale={() => setLocale((prev) => (prev === 'en' ? 'ar' : 'en'))}
      />

      <div className="print-reset flex min-h-0 flex-1">
        <SimulationTree
          activeStep={activeStep}
          hasProject={hasProject}
          jobStatus={solver.solverJobStatus}
          inputs={simulationInputs}
          materialName={currentProject?.material?.name}
          cadName={cad.uploadedCadStl?.name}
          meshElementCount={
            cad.meshPreviewStats?.elements_count ??
            currentProject?.meshStudy?.meshLevels?.[2]?.elements
          }
          boundaryConditions={currentProject?.boundaryConditions}
          selectedBoundaryIndex={selectedBoundaryIndex}
          onSelectBoundary={setSelectedBoundaryIndex}
          actions={stepActions}
          onSelectStep={selectStep}
          activeDocumentTab={activeTab}
          documentOpen={documentOpen}
          onOpenDocument={(doc) => openDocument(doc)}
          locale={locale}
        />

        <main className="print-reset flex min-w-0 flex-1 flex-col">
          {!currentProject ? (
            <div dir={locale === 'ar' ? 'rtl' : 'ltr'} className="min-h-0 flex-1 overflow-y-auto bg-slate-950 px-6 py-6">
              <CleanWorkspaceHome
                locale={locale}
                onStartProject={workspace.handleStartProject}
                onOpenNewProjectWizard={() => setIsNewProjectModalOpen(true)}
                onOpenIndustrialWizard={isViewer ? undefined : () => setIsIndustrialWizardOpen(true)}
                onOpenProjectsLibrary={() => setIsProjectsLibraryOpen(true)}
                onOpenUploadModal={() => setIsUploadModalOpen(true)}
                onOpenCloudSettings={isAdmin ? () => setIsCloudModalOpen(true) : undefined}
                onOpenAuditModal={() => setIsAuditModalOpen(true)}
                onOpenUserManual={() => setIsUserManualOpen(true)}
                onOpenMeshGenerator={() => setIsMeshGeneratorOpen(true)}
                onOpenMaterialsModal={() => setIsMaterialsModalOpen(true)}
                onOpenParametricSweep={() => setIsParametricSweepOpen(true)}
                savedProjectsCount={workspace.allAvailableProjects.length}
                onResetWorkspace={() => {
                  setCurrentProject(null);
                  notify(
                    locale === 'ar'
                      ? 'تمت تهيئة مساحة العمل بنجاح.'
                      : 'Workspace reset successfully.',
                    3000,
                  );
                }}
              />
            </div>
          ) : (
            <>
              <PreFlightPhysicsBanner
                inputs={simulationInputs}
                locale={locale}
                readOnly={isViewer || solver.isSolverRunning}
                onApplyPatch={(patch, msg) => {
                  setSimulationInputs((prev) => ({ ...prev, ...patch }));
                  if (msg) notify(msg, 3500);
                }}
              />
              <ErrorBoundary
                title={locale === 'ar' ? 'استعادة نافذة العرض ثلاثي الأبعاد' : '3D WebGL Viewport Recovery'}
                fallbackMessage="The Three.js WebGL 3D viewport encountered a rendering or GPU context error. Click Reset Panel to reinitialize the viewport without losing your project."
                resetKey={currentProject.id}
                onReset={() => setDocumentOpen(false)}
              >
                <Suspense fallback={<PanelLoadingFallback label="Initializing 3D WebGL Viewport…" />}>
                  <ViewportCanvas
                    title={t.viewportTitles[activeStep]}
                    subtitle={`${currentProject.title} · ${currentProject.field}`}
                    field={currentProject.field}
                    readOnly={isViewer || solver.isSolverRunning}
                    locale={locale}
                    showMeshOverlay={activeStep === 'mesh'}
                    vtkData={currentProject.normalizedSolverResult?.vtkData ?? null}
                    meshPreviewVtk={cad.meshPreviewVtk}
                    integrals={currentProject.normalizedSolverResult?.integrals ?? null}
                    cadLoading={cad.cadPreviewLoading}
                    selectedMarkerId={
                      selectedBoundaryIndex !== null
                        ? currentProject.boundaryConditions?.[selectedBoundaryIndex]?.markerId ??
                          null
                        : null
                    }
                    highlightedPatchName={
                      selectedBoundaryIndex !== null
                        ? currentProject.boundaryConditions?.[selectedBoundaryIndex]?.patchName ??
                          null
                        : null
                    }
                    highlightedBodyIndex={cad.highlightedBodyIndex}
                    hasSolvedResults={hasCompletedRun}
                    solvedTaskId={activeSolverTaskId}
                    meshQuality={currentProject.normalizedSolverResult?.meshQuality ?? null}
                    jobStatus={solver.solverJobStatus}
                    activeTaskId={solver.activeTaskId}
                    solverProgress={solver.solverProgress}
                    currentIteration={solver.solverCurrentIteration}
                    liveJobTelemetry={solver.liveJobTelemetry}
                    jobWallClockSec={solver.jobWallClockSec}
                    lastCompletedDurationSec={solver.lastCompletedDurationSec}
                    solverLabel={simulationInputs.simulationType}
                    onCadLoaded={cad.handleCadLoaded}
                    onCadStlUploaded={({ name, base64 }) => cad.setUploadedCadStl({ name, base64 })}
                    onCadFileUploaded={cad.handleCadFileUploaded}
                    onBoundaryAdded={handleBoundaryAdded}
                    onBoundaryMarkersChange={setViewportBoundaryMarkers}
                    onRegionChange={setViewportRegionBox}
                    overlay={
                      <>
                        {activeStep === 'post' &&
                          solver.solverJobStatus === 'completed' &&
                          !solver.realTemperatureMatrix && (
                            <div className="pointer-events-none absolute bottom-9 left-1/2 z-10 -translate-x-1/2 rounded border border-emerald-500/30 bg-slate-900/90 px-3 py-1.5 text-[11px] text-emerald-200 shadow-lg">
                              Solve completed — no 2D scalar field was returned. See the Results
                              Summary and Result Views.
                            </div>
                          )}
                        {documentOpen && (
                          <div className="print-reset absolute inset-0 z-20 flex flex-col bg-slate-950">
                            <div className="flex h-9 shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900 px-3 print:hidden">
                              <span className="text-[12px] font-semibold text-slate-200">
                                {t.documentTitles[activeTab]}
                              </span>
                              <button type="button"
                                onClick={() => setDocumentOpen(false)}
                                className="flex h-6 items-center gap-1 rounded border border-slate-700 px-2 text-[11px] text-slate-300 hover:bg-slate-800 hover:text-white"
                              >
                                <X className="h-3.5 w-3.5" />
                                {t.backToViewport}
                              </button>
                            </div>
                            <div dir={locale === 'ar' ? 'rtl' : 'ltr'} className="print-reset min-h-0 flex-1 overflow-y-auto p-5">
                              <ErrorBoundary
                                title={`${t.documentTitles[activeTab]} Recovery`}
                                fallbackMessage="An error occurred while rendering this analytics view. Click Reset Panel to retry."
                                resetKey={`${currentProject.id}:${activeTab}`}
                              >
                                <Suspense
                                  fallback={
                                    <PanelLoadingFallback
                                      label={`Loading ${t.documentTitles[activeTab]}…`}
                                    />
                                  }
                                >
                                  {activeTab === 'wizard' && (
                                    <PhysicsSetupStudio
                                      projectName={currentProject.title}
                                      boundaryConditions={currentProject.boundaryConditions}
                                      onAutoFixBoundaries={() => {
                                        setCurrentProject((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                boundaryConditions: [
                                                  ...(prev.boundaryConditions || []),
                                                  {
                                                    name: 'Duct Inlet',
                                                    type: 'Velocity Inlet',
                                                    value: simulationInputs.velocity || '0.25',
                                                    unit: 'm/s',
                                                    description:
                                                      'Uniform / Parabolic velocity inlet',
                                                  },
                                                  {
                                                    name: 'Duct Outlet',
                                                    type: 'Pressure Outlet',
                                                    value: '0',
                                                    unit: 'Pa (gauge)',
                                                    description: 'Zero gauge pressure outlet',
                                                  },
                                                ],
                                              }
                                            : prev,
                                        );
                                      }}
                                      onApplyToProject={isViewer ? undefined : handleApplyWizardCaseToProject}
                                      onRunRealBatch={isViewer ? undefined : solver.handleRunRealWizardBatch}
                                      readOnly={isViewer}
                                    />
                                  )}

                                  {activeTab === 'report' && (
                                    <ThesisReportTab project={currentProject} onPrint={handlePrint} locale={locale} />
                                  )}

                                  {activeTab === 'contours' && (
                                    <ContoursTab project={currentProject} locale={locale} />
                                  )}

                                  {activeTab === 'mesh' && (
                                    <MeshStudyTab
                                      project={currentProject}
                                      simulationType={simulationInputs.simulationType}
                                      onRunMeshStudy={isViewer ? undefined : solver.runMeshStudy}
                                      meshStudyRunning={solver.meshStudyRunning}
                                      meshStudyError={solver.meshStudyError}
                                      readOnly={isViewer}
                                    />
                                  )}

                                  {activeTab === 'validation' && (
                                    <ValidationTab
                                      project={currentProject}
                                      onSetReferenceData={isViewer ? undefined : workspace.setReferenceData}
                                      onSetProfile={isViewer ? undefined : workspace.setValidationProfile}
                                      readOnly={isViewer}
                                    />
                                  )}

                                  {activeTab === 'tables' && <TablesTab project={currentProject} readOnly={isViewer} locale={locale} />}

                                  {activeTab === 'overview' && (
                                    <OverviewTab
                                      project={currentProject}
                                      onRunSolver={isViewer ? undefined : solver.runSimulation}
                                      solverJobStatus={solver.solverJobStatus}
                                      solverLogs={solver.solverLogs}
                                      readOnly={isViewer}
                                      locale={locale}
                                      onSolverFailed={() =>
                                        solver.setSolverJobStatus((status) =>
                                          status === 'cancelled' ? status : 'failed',
                                        )
                                      }
                                    />
                                  )}

                                  {activeTab === 'physics_ai' && (
                                    <div dir="ltr"><PhysicsAiTab project={currentProject} readOnly={isViewer} onOpenParametricSweep={() => setIsParametricSweepOpen(true)} onNotify={notify} /></div>
                                  )}
                                  {activeTab === 'optimization' && (
                                    <div dir="ltr">
                                      <OptimizationTab
                                        project={currentProject}
                                        readOnly={isViewer}
                                        onNotify={notify}
                                        onApplyDesignParameters={(params) => {
                                          setSimulationInputs((prev) => ({
                                            ...prev,
                                            ...(params.inlet_velocity !== undefined ? { velocity: String(params.inlet_velocity) } : {}),
                                            ...(params.heat_flux !== undefined ? { heatFlux: String(params.heat_flux) } : {}),
                                            ...(params.ambient_temp !== undefined ? { temperature: String(params.ambient_temp) } : {}),
                                            ...(params.domain_length !== undefined ? { widthX: String(params.domain_length) } : {}),
                                            ...(params.domain_height !== undefined ? { heightY: String(params.domain_height) } : {}),
                                            ...(params.applied_force !== undefined ? { forceN: String(params.applied_force) } : {}),
                                          }));
                                          setDocumentOpen(false);
                                          notify('Applied optimal design parameters to active project inputs.', 3200);
                                        }}
                                      />
                                    </div>
                                  )}
                                </Suspense>
                              </ErrorBoundary>
                            </div>
                          </div>
                        )}
                      </>
                    }
                  >
                    {activeStep === 'post' && solver.realTemperatureMatrix ? (
                      <HeatmapCanvas matrix={solver.realTemperatureMatrix} />
                    ) : undefined}
                  </ViewportCanvas>
                </Suspense>
              </ErrorBoundary>

              <SolverConsole
                tab={solver.consoleTab}
                onTabChange={solver.setConsoleTab}
                logs={solver.solverLogs}
                status={solver.solverJobStatus}
                progress={solver.solverProgress}
                currentIteration={solver.solverCurrentIteration}
                liveCourant={solver.liveCourant}
                canResumeCheckpoint={Boolean(!isViewer && activeSolverTaskId && !solver.isSolverRunning)}
                onResumeCheckpoint={
                  !isViewer && activeSolverTaskId
                    ? () => solver.handleResumeCheckpoint(activeSolverTaskId)
                    : undefined
                }
                taskId={activeSolverTaskId}
                readOnly={isViewer}
                onApplyDiagnosticFix={solver.handleApplyDiagnosticFix}
                issues={solver.consoleIssues}
                residualSeries={solver.solverResidualSeries}
                onClearIssues={solver.clearConsoleIssues}
                locale={locale}
              />
            </>
          )}
        </main>

        <PropertiesPanel
          step={activeStep}
          project={currentProject}
          inputs={simulationInputs}
          inputsLocked={solver.isSolverRunning || isViewer}
          results={solver.results}
          onInputsChange={(patch) => setSimulationInputs((previous) => ({ ...previous, ...patch }))}
          selectedBoundaryIndex={selectedBoundaryIndex}
          onSelectBoundary={setSelectedBoundaryIndex}
          onUpdateBoundaryCondition={handleUpdateBoundaryCondition}
          onDeleteBoundaryCondition={handleDeleteBoundaryCondition}
          onAddBoundaryCondition={handleAddBoundaryCondition}
          meshPreviewStats={cad.meshPreviewStats}
          meshGenerating={cad.meshGenerating}
          onGenerateMeshPreview={cad.handleGenerateMeshPreview}
          cadPatches={cad.cadPatches}
          cadAssembly={cad.cadAssembly}
          preparedCadPath={cad.preparedCadPath}
          cadUnitOverride={cad.cadUnitOverride}
          cadPrepBusy={cad.cadPrepBusy}
          cadPrepError={cad.cadPrepError}
          highlightedBodyIndex={cad.highlightedBodyIndex}
          onChangeCadUnit={cad.handleChangeCadUnit}
          onUpdateCadBodyRole={cad.handleUpdateCadBodyRole}
          onHighlightCadBody={cad.setHighlightedBodyIndex}
          onExtractFluidVolume={cad.handleExtractFluidVolume}
          onPrepareAssembly={cad.handlePrepareAssembly}
          lastTaskId={activeSolverTaskId}
          onDownloadCaseArchive={handleDownloadSolverCase}
          onResumeCheckpoint={solver.handleResumeCheckpoint}
          locale={locale}
          actions={{
            importModel: () => setIsUploadModalOpen(true),
            openMeshGenerator: () => setIsMeshGeneratorOpen(true),
            openMaterials: () => setIsMaterialsModalOpen(true),
            openParametricSweep: () => setIsParametricSweepOpen(true),
            openDocument,
            print: handlePrint,
          }}
        />
      </div>

      {/* Lazy-loaded modals wrapped in ErrorBoundary + Suspense */}
      {isUploadModalOpen && (
        <ErrorBoundary
          title="Import Model Modal Error"
          onReset={() => setIsUploadModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading CAD/Script Importer…" compact />}>
            <ScriptUploaderModal
              isOpen={isUploadModalOpen}
              onClose={() => setIsUploadModalOpen(false)}
              onAnalysisComplete={workspace.handleStartProject}
              simulationInputs={simulationInputs}
              readOnly={isViewer}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isCloudModalOpen && (
        <ErrorBoundary
          title="HPC Cluster Settings Error"
          onReset={() => setIsCloudModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading HPC Cluster Monitor…" compact />}>
            <CloudServerSettingsModal
              isOpen={isCloudModalOpen}
              onClose={() => setIsCloudModalOpen(false)}
              config={cloudConfig}
              readOnly={isViewer}
              locale={locale}
              onSaveConfig={async (newConfig) => {
                setCloudConfig(newConfig);
                if (newConfig.parallelCores && Number.isFinite(newConfig.parallelCores)) {
                  setSimulationInputs((prev) => ({ ...prev, parallelCores: String(newConfig.parallelCores) }));
                }
                if (isViewer) return;
                try {
                  const res = await fetch('/api/enterprise/workspace-config', {
                    method: 'PUT',
                    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify(newConfig),
                  });
                  if (!res.ok) {
                    const errBody = await res.json().catch(() => ({}));
                    notify(`Warning: Local HPC settings applied, but server sync failed (HTTP ${res.status}: ${errBody?.error || 'unauthorized'}).`, 5000);
                    return;
                  }
                  notify(`Saved workspace HPC configuration (${newConfig.parallelCores} Cores) and synced with server.`, 3000);
                } catch (err) {
                  notify(`Warning: Local HPC settings applied, but server sync failed (${err instanceof Error ? err.message : 'network error'}).`, 5000);
                }
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isProjectsLibraryOpen && (
        <ErrorBoundary
          title="Projects Library Error"
          onReset={() => setIsProjectsLibraryOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading Projects Library…" compact />}>
            <ProjectsLibraryModal
              isOpen={isProjectsLibraryOpen}
              onClose={() => setIsProjectsLibraryOpen(false)}
              projects={workspace.allAvailableProjects}
              currentProjectId={currentProject?.id}
              quota={workspace.workspaceQuota}
              serverOfflineError={workspace.projectsServerError}
              isLoadingProjects={workspace.isLoadingServerProjects}
              legacyLocalCount={workspace.legacyLocalProjects.length}
              isMigratingLegacy={workspace.isMigratingLegacy}
              onMigrateLegacyProjects={workspace.handleMigrateLegacyProjects}
              onRefreshProjects={workspace.refreshServerProjects}
              onSelectProject={(proj) => {
                setCurrentProject(proj);
                setActiveTab('overview');
              }}
              onSelectBenchmarkTemplate={(tpl: VVBenchmarkTemplate) => {
                const freshProject: ThesisProject = {
                  ...tpl.project,
                  id: `${tpl.id}-${Date.now()}`,
                  referenceData: tpl.project.referenceData
                    ? {
                        ...tpl.project.referenceData,
                        points: tpl.project.referenceData.points.map((pt) => ({ ...pt })),
                        recordedAt: new Date().toISOString(),
                      }
                    : undefined,
                  validationProfile: tpl.project.validationProfile
                    ? { ...tpl.project.validationProfile }
                    : undefined,
                  lastModified: new Date().toISOString(),
                };
                setCurrentProject(freshProject);
                setSimulationInputs({
                  ...DEFAULT_SIMULATION_INPUTS,
                  parallelCores: String(cloudConfig.parallelCores || 1),
                  ...tpl.recommendedInputs,
                });
                cad.resetCadState();
                setViewportBoundaryMarkers([]);
                setActiveStep('physics');
                setActiveTab('validation');
                notify(
                  locale === 'ar'
                    ? `تم تحميل قالب التحقق القياسي (${tpl.code}) وتعبئة المدخلات الفيزيائية — اضغط تشغيل المحاكاة لحساب نسبة الخطأ.`
                    : `Loaded benchmark template (${tpl.code}) with physical inputs — click Run Simulation to verify.`,
                  5000,
                );
              }}
              onStartBlankProject={() => setCurrentProject(null)}
              onOpenNewProjectWizard={() => setIsNewProjectModalOpen(true)}
              onDeleteProject={workspace.handleDeleteCustomProject}
              onClearCustomProjects={workspace.handleFactoryReset}
              onImportProject={workspace.handleImportProject}
              onImportBundle={workspace.handleImportBundle}
              onExportBundle={workspace.handleExportBundle}
              onLoadRevisions={workspace.handleLoadProjectRevisions}
              onRestoreRevision={workspace.handleRestoreRevision}
              onLoadCollaborators={workspace.handleLoadProjectCollaborators}
              onInviteCollaborator={workspace.handleInviteProjectCollaborator}
              onRemoveCollaborator={workspace.handleRemoveProjectCollaborator}
              onOpenVVCertification={() => setIsAuditModalOpen(true)}
              readOnly={isViewer}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isIndustrialWizardOpen && (
        <IndustrialTurnkeyWizard
          isOpen={isIndustrialWizardOpen}
          locale={locale}
          onClose={() => setIsIndustrialWizardOpen(false)}
          onCreateIndustrialProject={handleCreateIndustrialProject}
        />
      )}

      {isNewProjectModalOpen && (
        <ErrorBoundary
          title="New Project Wizard Error"
          onReset={() => setIsNewProjectModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading New Project Wizard…" compact />}>
            <NewProjectModal
              isOpen={isNewProjectModalOpen}
              onClose={() => setIsNewProjectModalOpen(false)}
              onCreateProject={workspace.handleCreateNewProject}
              onOpenMeshGenerator={() => setIsMeshGeneratorOpen(true)}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isMeshGeneratorOpen && (
        <ErrorBoundary
          title="Mesh Generator Error"
          onReset={() => setIsMeshGeneratorOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading Gmsh Mesh Generator…" compact />}>
            <MeshGenerativeTool
              isOpen={isMeshGeneratorOpen}
              onClose={() => setIsMeshGeneratorOpen(false)}
              currentProject={currentProject}
              simulationInputs={simulationInputs}
              uploadedCadStl={cad.uploadedCadStl}
              onApplyMeshToStudy={cad.handleApplyMeshToStudy}
              readOnly={isViewer}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isMaterialsModalOpen && (
        <ErrorBoundary
          title="Materials Database Error"
          onReset={() => setIsMaterialsModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading Materials Database…" compact />}>
            <MaterialsDatabaseModal
              isOpen={isMaterialsModalOpen}
              onClose={() => setIsMaterialsModalOpen(false)}
              onSelectMaterial={handleSelectMaterialFromDatabase}
              currentMaterialName={currentProject?.material?.name}
              readOnly={isViewer}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isParametricSweepOpen && (
        <ErrorBoundary
          title="Parametric Sweep Error"
          onReset={() => setIsParametricSweepOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading Parametric Sweep Tool…" compact />}>
            <ParametricSweepTool
              isOpen={isParametricSweepOpen}
              onApplyWinnerParam={(param, value, dpId) => {
                const fieldMap: Record<string, keyof SimulationInputs> = {
                  velocity: 'velocity',
                  heat_flux: 'heatFlux',
                  temperature: 'temperature',
                  pressure_load_mpa: 'pressureLoadMpa',
                  mesh_size: 'meshSize',
                };
                const targetField = fieldMap[param];
                if (targetField) {
                  setSimulationInputs((prev) => ({ ...prev, [targetField]: String(value) }));
                }
                setIsParametricSweepOpen(false);
                notify(
                  locale === 'ar'
                    ? `تم اعتماد التصميم الفائز (${dpId}: ${param} = ${value}) في إعدادات المشروع.`
                    : `Applied winning design (${dpId}: ${param} = ${value}) to project setup.`,
                  4500,
                );
              }}
              onClose={() => setIsParametricSweepOpen(false)}
              currentProject={currentProject}
              simulationInputs={simulationInputs}
              uploadedCadStl={cad.uploadedCadStl}
              viewportBoundaryMarkers={viewportBoundaryMarkers}
              readOnly={isViewer}
              locale={locale}
              onSweepComplete={(cases) => {
                setCurrentProject((prev) => (prev ? { ...prev, casesMatrix: cases } : prev));
                notify(
                  locale === 'ar'
                    ? `تم ترحيل ${cases.length} نقاط تصميم مكتملة إلى مصفوفة الحالات والتقرير.`
                    : `Transferred ${cases.length} completed design points to the cases matrix and report.`,
                  3500,
                );
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isUserManualOpen && (
        <InteractiveUserManualModal
          isOpen={isUserManualOpen}
          locale={locale}
          onClose={() => setIsUserManualOpen(false)}
        />
      )}

      {isCertifiedDossierOpen && (
        <CertifiedDossierModal
          isOpen={isCertifiedDossierOpen}
          locale={locale}
          project={currentProject}
          simulationInputs={simulationInputs}
          userEmail={session.currentUser?.email}
          onClose={() => setIsCertifiedDossierOpen(false)}
        />
      )}

      {isAuditModalOpen && (
        <ErrorBoundary
          title="V&V Audit Report Error"
          onReset={() => setIsAuditModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading V&V Audit Report…" compact />}>
            <AuditReportModal
              isOpen={isAuditModalOpen}
              onClose={() => setIsAuditModalOpen(false)}
              readOnly={isViewer}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isAdmin && isEnterpriseModalOpen && (
        <ErrorBoundary
          title="Enterprise Security Console Error"
          onReset={() => setIsEnterpriseModalOpen(false)}
        >
          <Suspense fallback={<PanelLoadingFallback label="Loading Enterprise Console…" compact />}>
            <EnterpriseAdminModal
              isOpen={isEnterpriseModalOpen}
              onClose={() => setIsEnterpriseModalOpen(false)}
              authToken={session.enterpriseAuthToken}
              onAuthTokenChange={session.setEnterpriseAuthToken}
              lastTaskId={activeSolverTaskId}
              onMeteringUpdated={() => {
                session.refreshMetering().catch(() => {});
              }}
              locale={locale}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {saveToast && (
        <div className="fixed bottom-6 left-6 z-50 bg-emerald-950 border border-emerald-500/40 text-emerald-200 px-4 py-3 rounded-2xl shadow-2xl flex items-center gap-2.5 text-xs animate-in slide-in-from-bottom duration-300">
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{saveToast}</span>
        </div>
      )}
    </div>
  );
}