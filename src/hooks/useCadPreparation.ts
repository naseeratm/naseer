import { useCallback, useState } from 'react';
import {
  CadAssemblyInspection,
  CadBodyRole,
  ThesisProject,
  VtkFieldPayload,
} from '../types/thesis';
import { SimulationInputs } from '../types/studio';
import { CadModelStats } from '../components/Interactive3DViewport';
import { MeshPreviewSummary } from '../components/PropertiesPanel';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { extractApiError, readJson } from '../utils/apiError';

export interface UploadedCadAsset {
  name: string;
  base64: string;
}

export interface AppliedMeshStudyPayload {
  elementCount: number;
  nodeCount: number;
  minOrthogonalQuality: number;
  maxSkewness: number;
  description: string;
  vtkData?: VtkFieldPayload;
  meshSize: number;
  elementOrder: 1 | 2;
  inflationLayers: number;
  firstLayerHeight: number;
  growthRate: number;
  widthX: number;
  heightY: number;
  depthZ: number;
  patches?: Array<{ id: string; name: string }>;
  cadFile?: UploadedCadAsset | null;
}

export interface UseCadPreparationOptions {
  currentProject: ThesisProject | null;
  setCurrentProject: React.Dispatch<React.SetStateAction<ThesisProject | null>>;
  simulationInputs: SimulationInputs;
  setSimulationInputs: React.Dispatch<React.SetStateAction<SimulationInputs>>;
  onNotify: (message: string, durationMs?: number) => void;
  onAppendLog: (line: string) => void;
  onRecordIssue: (message: string, severity?: 'error' | 'warning') => void;
  onShowErrorsTab: () => void;
  onShowLogsTab: () => void;
}

export interface UseCadPreparationReturn {
  uploadedCadStl: UploadedCadAsset | null;
  setUploadedCadStl: React.Dispatch<React.SetStateAction<UploadedCadAsset | null>>;
  meshPreviewVtk: VtkFieldPayload | null;
  meshPreviewStats: MeshPreviewSummary | null;
  cadPatches: Array<{ id: string; name: string }>;
  cadPreviewLoading: boolean;
  cadAssembly: CadAssemblyInspection | null;
  preparedCadPath: string | null;
  cadUnitOverride: string;
  cadPrepBusy: boolean;
  cadPrepError: string | null;
  highlightedBodyIndex: number | null;
  setHighlightedBodyIndex: React.Dispatch<React.SetStateAction<number | null>>;
  meshGenerating: boolean;
  handleCadLoaded: (stats: CadModelStats) => void;
  handleCadFileUploaded: (file: {
    name: string;
    base64: string;
    ext: string;
    stats?: CadModelStats;
  }) => Promise<void>;
  handleChangeCadUnit: (nextUnit: string) => Promise<void>;
  handleUpdateCadBodyRole: (bodyId: string, role: CadBodyRole) => void;
  handleExtractFluidVolume: (
    mode: 'external_enclosure' | 'internal_cavity',
    params?: { upstream_mult?: number; downstream_mult?: number; lateral_mult?: number },
  ) => Promise<void>;
  handlePrepareAssembly: (conformalCht: boolean) => Promise<void>;
  handleGenerateMeshPreview: () => Promise<void>;
  handleApplyMeshToStudy: (applied: AppliedMeshStudyPayload) => void;
  resetCadState: () => void;
}

/**
 * Domain hook encapsulating CAD uploads, OpenCASCADE B-Rep inspection & unit scaling,
 * external/internal Boolean fluid extraction, multi-body assembly preparation, and Gmsh 3D preview meshing.
 */
export function useCadPreparation(options: UseCadPreparationOptions): UseCadPreparationReturn {
  const {
    currentProject,
    setCurrentProject,
    simulationInputs,
    setSimulationInputs,
    onNotify,
    onAppendLog,
    onRecordIssue,
    onShowErrorsTab,
    onShowLogsTab,
  } = options;

  const [uploadedCadStl, setUploadedCadStl] = useState<UploadedCadAsset | null>(null);
  const [meshPreviewVtk, setMeshPreviewVtk] = useState<VtkFieldPayload | null>(null);
  const [meshPreviewStats, setMeshPreviewStats] = useState<MeshPreviewSummary | null>(null);
  const [cadPatches, setCadPatches] = useState<Array<{ id: string; name: string }>>([]);
  const [cadPreviewLoading, setCadPreviewLoading] = useState<boolean>(false);
  const [cadAssembly, setCadAssembly] = useState<CadAssemblyInspection | null>(null);
  const [preparedCadPath, setPreparedCadPath] = useState<string | null>(null);
  const [cadUnitOverride, setCadUnitOverride] = useState<string>('auto');
  const [cadPrepBusy, setCadPrepBusy] = useState<boolean>(false);
  const [cadPrepError, setCadPrepError] = useState<string | null>(null);
  const [highlightedBodyIndex, setHighlightedBodyIndex] = useState<number | null>(null);
  const [meshGenerating, setMeshGenerating] = useState<boolean>(false);

  const resetCadState = useCallback(() => {
    setMeshPreviewVtk(null);
    setMeshPreviewStats(null);
    setCadPatches([]);
    setCadAssembly(null);
    setPreparedCadPath(null);
    setCadUnitOverride('auto');
    setCadPrepBusy(false);
    setCadPrepError(null);
    setHighlightedBodyIndex(null);
    setUploadedCadStl(null);
  }, []);

  const applyCadOccPayload = useCallback(
    (data: any, displayName: string) => {
      if (data?.vtk_data) {
        setMeshPreviewVtk(data.vtk_data as VtkFieldPayload);
      }
      if (Array.isArray(data?.patches)) {
        setCadPatches(
          data.patches.map((p: any, idx: number) => ({
            id: String(p?.id ?? idx),
            name: String(p?.name ?? `Face_${idx}`),
          })),
        );
      }
      const dimsObj = data?.dimensions;
      if (dimsObj && !Array.isArray(dimsObj) && typeof dimsObj === 'object') {
        const lx = Number(dimsObj.length);
        const ly = Number(dimsObj.width);
        const lz = Number(dimsObj.height);
        if (
          Number.isFinite(lx) &&
          lx > 0 &&
          Number.isFinite(ly) &&
          ly > 0 &&
          Number.isFinite(lz) &&
          lz > 0
        ) {
          setSimulationInputs((prev) => ({
            ...prev,
            widthX: lx.toFixed(4),
            heightY: ly.toFixed(4),
            depthZ: lz.toFixed(4),
          }));
        }
      } else if (Array.isArray(dimsObj) && dimsObj.length >= 3) {
        setSimulationInputs((prev) => ({
          ...prev,
          widthX: Number(dimsObj[0]).toFixed(4),
          heightY: Number(dimsObj[1]).toFixed(4),
          depthZ: Number(dimsObj[2]).toFixed(4),
        }));
      }

      if (data?.unit_info && Array.isArray(data?.bodies)) {
        setCadAssembly({
          filename: String(data.filename || data.prepared_filename || displayName),
          unit_info: data.unit_info,
          dimensions:
            dimsObj && !Array.isArray(dimsObj)
              ? dimsObj
              : {
                  length: Number(dimsObj?.[0] ?? 0),
                  width: Number(dimsObj?.[1] ?? 0),
                  height: Number(dimsObj?.[2] ?? 0),
                  diagonal: 0,
                  bbox: [0, 0, 0, 0, 0, 0],
                  total_volume_m3: 0,
                },
          body_count: Number(data.body_count ?? data.bodies.length),
          bodies: data.bodies,
          interface_count: Number(data.interface_count ?? (data.interfaces?.length || 0)),
          interfaces: Array.isArray(data.interfaces) ? data.interfaces : [],
          patches: Array.isArray(data.patches) ? data.patches : [],
          prepared_file_path:
            typeof data.prepared_file_path === 'string' ? data.prepared_file_path : undefined,
          prepared_filename:
            typeof data.prepared_filename === 'string' ? data.prepared_filename : undefined,
          mode: typeof data.mode === 'string' ? data.mode : undefined,
          conformal_cht:
            typeof data.conformal_cht === 'boolean' ? data.conformal_cht : undefined,
          fluid_volume_m3:
            typeof data.fluid_volume_m3 === 'number' ? data.fluid_volume_m3 : undefined,
        });
      }
      if (typeof data?.prepared_file_path === 'string' && data.prepared_file_path.trim()) {
        setPreparedCadPath(data.prepared_file_path);
      }

      const triCount = data?.vtk_data?.triangle_count || 0;
      const bodyLabel = Array.isArray(data?.bodies) ? ` · ${data.bodies.length} body(s)` : '';
      setCurrentProject((prev) =>
        prev
          ? {
              ...prev,
              title: `CAD: ${displayName}`,
              workbenchComponents: prev.workbenchComponents?.map((wb) =>
                wb.type === 'Geometry'
                  ? { ...wb, details: `${displayName} (${triCount} triangles${bodyLabel})` }
                  : wb,
              ),
            }
          : prev,
      );
    },
    [setCurrentProject, setSimulationInputs],
  );

  const handleCadLoaded = useCallback(
    (stats: CadModelStats) => {
      if (!currentProject) return;
      const updatedProj: ThesisProject = {
        ...currentProject,
        title: `CAD: ${stats.name}`,
        workbenchComponents: currentProject.workbenchComponents?.map((wb) =>
          wb.type === 'Geometry'
            ? { ...wb, details: `${stats.name} (${stats.triangles.toLocaleString()} faces)` }
            : wb,
        ),
      };
      setCurrentProject(updatedProj);
      setSimulationInputs((prev) => ({
        ...prev,
        widthX: stats.dimensions[0].toFixed(2),
        heightY: stats.dimensions[1].toFixed(2),
        depthZ: stats.dimensions[2] > 0 ? stats.dimensions[2].toFixed(2) : prev.depthZ,
      }));
      onNotify(
        `تم استيراد النموذج الهندسي ${stats.name} (${stats.triangles.toLocaleString()} مثلث/وجه) وتحديث أبعاد النطاق.`,
        3500,
      );
    },
    [currentProject, onNotify, setCurrentProject, setSimulationInputs],
  );

  const handleCadFileUploaded = useCallback(
    async ({
      name,
      base64,
      ext,
    }: {
      name: string;
      base64: string;
      ext: string;
      stats?: CadModelStats;
    }) => {
      setUploadedCadStl({ name, base64 });
      setPreparedCadPath(null);
      setCadPrepError(null);
      setHighlightedBodyIndex(null);
      setCadUnitOverride('auto');
      if (ext === '.stl') {
        setCadAssembly(null);
        return;
      }

      const isOccBrep = ['.step', '.stp', '.iges', '.igs', '.brep'].includes(ext.toLowerCase());
      setCadPreviewLoading(true);
      setCadPrepBusy(isOccBrep);
      onAppendLog(
        `[${new Date().toISOString()}] ${
          isOccBrep
            ? 'Inspecting B-Rep assembly via OpenCASCADE (/api/cad/inspect)'
            : 'Tessellating CAD via Docker /api/cad-preview'
        } (${name})...`,
      );
      try {
        const endpoint = isOccBrep ? '/api/cad/inspect' : '/api/cad-preview';
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ cad_file_b64: base64, cad_filename: name }),
        });
        const data = await readJson(response);
        if (!response.ok || data?.success === false || !data?.vtk_data) {
          throw new Error(extractApiError(data, `CAD inspection failed (${response.status})`));
        }
        applyCadOccPayload(data, name);
        const unitTag = data?.unit_info?.effective_unit || data?.unit_info?.detected_unit;
        onNotify(
          isOccBrep
            ? `OpenCASCADE inspected ${name}: ${data.body_count ?? 1} solid(s), unit=${unitTag || 'm'} (scaled to SI meters).`
            : `Loaded ${name} via Docker CAD engine (${data.vtk_data?.triangle_count || 0} surface faces).`,
          4000,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'CAD inspection failed';
        setCadPrepError(msg);
        onRecordIssue(msg);
        onShowErrorsTab();
        onAppendLog(`[${new Date().toISOString()}] ERROR: ${msg}`);
      } finally {
        setCadPreviewLoading(false);
        setCadPrepBusy(false);
      }
    },
    [applyCadOccPayload, onAppendLog, onNotify, onRecordIssue, onShowErrorsTab],
  );

  const handleChangeCadUnit = useCallback(
    async (nextUnit: string) => {
      setCadUnitOverride(nextUnit);
      if (!uploadedCadStl) return;
      setCadPrepBusy(true);
      setCadPrepError(null);
      setPreparedCadPath(null);
      try {
        const response = await fetch('/api/cad/inspect', {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            cad_file_b64: uploadedCadStl.base64,
            cad_filename: uploadedCadStl.name,
            unit_override: nextUnit === 'auto' ? undefined : nextUnit,
          }),
        });
        const data = await readJson(response);
        if (!response.ok || data?.success === false) {
          throw new Error(extractApiError(data, `Unit re-scaling failed (${response.status})`));
        }
        applyCadOccPayload(data, uploadedCadStl.name);
        onAppendLog(
          `[${new Date().toISOString()}] Re-scaled CAD (${uploadedCadStl.name}) using unit='${nextUnit}' -> SI meters (scale=${data?.unit_info?.scale_to_meters}).`,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Failed to re-scale CAD units';
        setCadPrepError(msg);
        onRecordIssue(msg);
      } finally {
        setCadPrepBusy(false);
      }
    },
    [applyCadOccPayload, onAppendLog, onRecordIssue, uploadedCadStl],
  );

  const handleUpdateCadBodyRole = useCallback((bodyId: string, role: CadBodyRole) => {
    setCadAssembly((prev) =>
      prev
        ? {
            ...prev,
            bodies: prev.bodies.map((b) => (b.body_id === bodyId ? { ...b, role } : b)),
          }
        : prev,
    );
  }, []);

  const handleExtractFluidVolume = useCallback(
    async (
      mode: 'external_enclosure' | 'internal_cavity',
      params?: { upstream_mult?: number; downstream_mult?: number; lateral_mult?: number },
    ) => {
      if (!uploadedCadStl || cadPrepBusy) return;
      setCadPrepBusy(true);
      setCadPrepError(null);
      setHighlightedBodyIndex(null);
      onAppendLog(
        `[${new Date().toISOString()}] Running OpenCASCADE Boolean fluid extraction (${mode}) on ${uploadedCadStl.name}...`,
      );
      try {
        const response = await fetch('/api/cad/extract-fluid', {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            cad_file_b64: uploadedCadStl.base64,
            cad_filename: uploadedCadStl.name,
            mode,
            unit_override: cadUnitOverride === 'auto' ? undefined : cadUnitOverride,
            ...(params?.upstream_mult ? { upstream_mult: params.upstream_mult } : {}),
            ...(params?.downstream_mult ? { downstream_mult: params.downstream_mult } : {}),
            ...(params?.lateral_mult ? { lateral_mult: params.lateral_mult } : {}),
          }),
        });
        const data = await readJson(response);
        if (!response.ok || data?.success === false) {
          throw new Error(extractApiError(data, `Fluid volume extraction failed (${response.status})`));
        }
        applyCadOccPayload(data, data.prepared_filename || uploadedCadStl.name);
        const volStr =
          typeof data.fluid_volume_m3 === 'number'
            ? `${data.fluid_volume_m3.toExponential(3)} m³`
            : 'computed';
        onAppendLog(
          `[${new Date().toISOString()}] Extracted ${mode} fluid domain (${volStr}) -> ${data.prepared_filename}.`,
        );
        onNotify(
          `Extracted ${mode === 'external_enclosure' ? 'External Wind Tunnel' : 'Internal Fluid Cavity'} (${volStr}).`,
          4500,
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Fluid volume extraction failed';
        setCadPrepError(msg);
        onRecordIssue(msg);
        onShowErrorsTab();
        onAppendLog(`[${new Date().toISOString()}] ERROR: ${msg}`);
      } finally {
        setCadPrepBusy(false);
      }
    },
    [
      applyCadOccPayload,
      cadPrepBusy,
      cadUnitOverride,
      onAppendLog,
      onNotify,
      onRecordIssue,
      onShowErrorsTab,
      uploadedCadStl,
    ],
  );

  const handlePrepareAssembly = useCallback(
    async (conformalCht: boolean) => {
      if (!uploadedCadStl || !cadAssembly || cadPrepBusy) return;
      setCadPrepBusy(true);
      setCadPrepError(null);
      setHighlightedBodyIndex(null);
      onAppendLog(
        `[${new Date().toISOString()}] Preparing multi-body assembly (${
          conformalCht ? 'Conformal CHT occ.fragment' : 'Disjoint CalculiX Contact'
        }) on ${uploadedCadStl.name}...`,
      );
      try {
        const response = await fetch('/api/cad/prepare-assembly', {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            cad_file_b64: uploadedCadStl.base64,
            cad_filename: uploadedCadStl.name,
            unit_override: cadUnitOverride === 'auto' ? undefined : cadUnitOverride,
            conformal_cht: conformalCht,
            body_assignments: cadAssembly.bodies.map((b) => ({
              body_id: b.body_id,
              occ_tag: b.occ_tag,
              name: b.name,
              role: b.role,
            })),
          }),
        });
        const data = await readJson(response);
        if (!response.ok || data?.success === false) {
          throw new Error(
            extractApiError(data, `Multi-body assembly preparation failed (${response.status})`),
          );
        }
        applyCadOccPayload(data, data.prepared_filename || uploadedCadStl.name);
        onAppendLog(
          `[${new Date().toISOString()}] Prepared ${data.body_count} bodies (${data.interface_count} interface(s), ${
            conformalCht ? 'Conformal CHT' : 'Disjoint Contact'
          }) -> ${data.prepared_filename}.`,
        );
        onNotify(
          `Prepared multi-body assembly (${conformalCht ? 'Conformal CHT' : 'Disjoint Contact'}).`,
          4500,
        );
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : 'Multi-body assembly preparation failed';
        setCadPrepError(msg);
        onRecordIssue(msg);
        onShowErrorsTab();
        onAppendLog(`[${new Date().toISOString()}] ERROR: ${msg}`);
      } finally {
        setCadPrepBusy(false);
      }
    },
    [
      applyCadOccPayload,
      cadAssembly,
      cadPrepBusy,
      cadUnitOverride,
      onAppendLog,
      onNotify,
      onRecordIssue,
      onShowErrorsTab,
      uploadedCadStl,
    ],
  );

  const handleGenerateMeshPreview = useCallback(async () => {
    if (!currentProject || meshGenerating) return;
    setMeshGenerating(true);
    onShowLogsTab();
    onAppendLog(
      `[${new Date().toISOString()}] Running Gmsh 3D mesher (h=${simulationInputs.meshSize} m, Order ${simulationInputs.elementOrder}) via Docker :8000...`,
    );
    try {
      const bodyPayload: Record<string, unknown> = {
        width_x: Number(simulationInputs.widthX) || 1.0,
        height_y: Number(simulationInputs.heightY) || 0.4,
        depth_z: Number(simulationInputs.depthZ) || 0.2,
        mesh_size: Number(simulationInputs.meshSize) || 0.05,
        dimension: 3,
        element_order: Number(simulationInputs.elementOrder || 1),
        inflation_layers: Number(simulationInputs.inflationLayers || 0),
        first_layer_height: Number(simulationInputs.firstLayerHeight || 0.002),
        growth_rate: Number(simulationInputs.growthRate || 1.2),
        execution_mode: simulationInputs.executionMode,
      };
      if (uploadedCadStl) {
        bodyPayload.cad_file_b64 = uploadedCadStl.base64;
        bodyPayload.cad_stl_b64 = uploadedCadStl.base64;
        bodyPayload.cad_filename = uploadedCadStl.name;
      }
      if (preparedCadPath) {
        bodyPayload.prepared_cad_path = preparedCadPath;
      }
      if (cadUnitOverride && cadUnitOverride !== 'auto') {
        bodyPayload.cad_unit_override = cadUnitOverride;
      }
      if (cadAssembly && cadAssembly.bodies.length > 0) {
        bodyPayload.body_assignments = cadAssembly.bodies.map((b) => ({
          body_id: b.body_id,
          occ_tag: b.occ_tag,
          name: b.name,
          role: b.role,
        }));
      }

      const res = await fetch('/api/mesh-generate', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(bodyPayload),
      });
      const payload = await readJson(res);
      if (!res.ok || payload?.success === false) {
        throw new Error(extractApiError(payload, `Gmsh meshing failed (${res.status})`));
      }

      let meshData = payload?.mesh;
      if (!meshData && payload?.task_id) {
        const started = Date.now();
        while (Date.now() - started < 120_000) {
          await new Promise((r) => setTimeout(r, 1000));
          const jobRes = await fetch(`/api/jobs/${encodeURIComponent(payload.task_id)}`, {
            headers: withEnterpriseAuthHeaders(),
          });
          if (!jobRes.ok) continue;
          const job = await readJson(jobRes);
          const st = String(job?.status || '').toUpperCase();
          if (st === 'COMPLETED') {
            meshData = job?.result?.mesh || job?.result?.data || job?.result;
            break;
          }
          if (st === 'FAILED' || st === 'CANCELLED') {
            throw new Error(job?.error || `Gmsh task ${st.toLowerCase()}`);
          }
        }
      }

      if (!meshData || !meshData.elements_count) {
        throw new Error('Gmsh did not return valid mesh elements.');
      }

      if (meshData.vtk_data) {
        setMeshPreviewVtk(meshData.vtk_data as VtkFieldPayload);
      }
      setMeshPreviewStats(meshData as MeshPreviewSummary);
      if (Array.isArray(meshData.patches)) {
        setCadPatches(meshData.patches);
      }
      onAppendLog(
        `[${new Date().toISOString()}] Gmsh complete: ${meshData.elements_count} elements, ${meshData.nodes_count} nodes (minSICN=${meshData.min_quality}).`,
      );
      onNotify(
        `Gmsh 3D mesh ready: ${Number(meshData.elements_count).toLocaleString()} elements`,
        3500,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Gmsh mesh generation failed';
      onRecordIssue(msg);
      onShowErrorsTab();
      onAppendLog(`[${new Date().toISOString()}] ERROR: ${msg}`);
    } finally {
      setMeshGenerating(false);
    }
  }, [
    cadAssembly,
    cadUnitOverride,
    currentProject,
    meshGenerating,
    onAppendLog,
    onNotify,
    onRecordIssue,
    onShowErrorsTab,
    onShowLogsTab,
    preparedCadPath,
    simulationInputs,
    uploadedCadStl,
  ]);

  const handleApplyMeshToStudy = useCallback(
    (applied: AppliedMeshStudyPayload) => {
      if (!currentProject) return;
      if (applied.vtkData) {
        setMeshPreviewVtk(applied.vtkData);
        setMeshPreviewStats({
          elements_count: applied.elementCount,
          nodes_count: applied.nodeCount,
          element_order: applied.elementOrder,
          min_quality: applied.minOrthogonalQuality,
          max_skewness: applied.maxSkewness,
          patches: applied.patches,
        });
      }
      if (Array.isArray(applied.patches) && applied.patches.length > 0) {
        setCadPatches(applied.patches);
      }
      if (applied.cadFile) {
        setUploadedCadStl(applied.cadFile);
      }
      setSimulationInputs((prev) => ({
        ...prev,
        meshSize: String(applied.meshSize),
        elementOrder: String(applied.elementOrder) as '1' | '2',
        inflationLayers: String(applied.inflationLayers),
        firstLayerHeight: String(applied.firstLayerHeight),
        growthRate: String(applied.growthRate),
        ...(!applied.cadFile && !uploadedCadStl
          ? {
              widthX: String(applied.widthX),
              heightY: String(applied.heightY),
              depthZ: String(applied.depthZ),
            }
          : {}),
      }));
      const updatedLevels = [...currentProject.meshStudy.meshLevels];
      if (updatedLevels.length > 2) {
        updatedLevels[2] = {
          ...updatedLevels[2],
          elements: applied.elementCount,
          nodes: applied.nodeCount,
        };
      }
      const updatedProj: ThesisProject = {
        ...currentProject,
        meshStudy: {
          ...currentProject.meshStudy,
          minOrthogonalQuality: applied.minOrthogonalQuality,
          maxSkewness: applied.maxSkewness,
          recommendation: `${applied.description} - تم التحقق من جودة العناصر وفق معايير تقارب روتش (Roache GCI).`,
          meshLevels: updatedLevels,
        },
      };
      setCurrentProject(updatedProj);
      onNotify(
        `تم اعتماد الشبكة (${applied.elementCount.toLocaleString()} عنصر، h=${applied.meshSize}m، Order ${applied.elementOrder}) ومزامنتها مع الاستوديو`,
        3500,
      );
    },
    [currentProject, onNotify, setCurrentProject, setSimulationInputs, uploadedCadStl],
  );

  return {
    uploadedCadStl,
    setUploadedCadStl,
    meshPreviewVtk,
    meshPreviewStats,
    cadPatches,
    cadPreviewLoading,
    cadAssembly,
    preparedCadPath,
    cadUnitOverride,
    cadPrepBusy,
    cadPrepError,
    highlightedBodyIndex,
    setHighlightedBodyIndex,
    meshGenerating,
    handleCadLoaded,
    handleCadFileUploaded,
    handleChangeCadUnit,
    handleUpdateCadBodyRole,
    handleExtractFluidVolume,
    handlePrepareAssembly,
    handleGenerateMeshPreview,
    handleApplyMeshToStudy,
    resetCadState,
  };
}
