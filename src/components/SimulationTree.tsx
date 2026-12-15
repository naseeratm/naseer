import React, { useState } from 'react';
import {
  Box,
  Grid3X3,
  Atom,
  Target,
  Link2,
  Sliders,
  Activity,
  ChevronRight,
  ChevronDown,
  Check,
  AlertCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
} from 'lucide-react';
import { BoundaryCondition } from '../types/thesis';
import {
  JobStatus,
  SimulationInputs,
  WorkflowStep,
  getMissingSimulationInputs,
  isFiniteNumberString,
} from '../types/studio';
import { STUDIO_I18N, StudioLocale } from '../utils/i18n';

export interface TreeAction {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

type StepReadiness = 'ready' | 'warning' | 'neutral';

interface SimulationTreeProps {
  activeStep: WorkflowStep;
  hasProject: boolean;
  jobStatus: JobStatus;
  inputs: SimulationInputs;
  materialName?: string;
  cadName?: string;
  meshElementCount?: number;
  boundaryConditions?: BoundaryCondition[];
  selectedBoundaryIndex: number | null;
  onSelectBoundary: (index: number | null) => void;
  actions: Record<WorkflowStep, TreeAction[]>;
  onSelectStep: (step: WorkflowStep) => void;
  activeDocumentTab?: string;
  documentOpen?: boolean;
  onOpenDocument?: (doc: 'physics_ai' | 'optimization') => void;
  locale?: StudioLocale;
}

const getLocalizedSteps = (locale: StudioLocale): { id: WorkflowStep; label: string; icon: React.ReactNode }[] => {
  const tr = STUDIO_I18N[locale];
  return [
    { id: 'geometry', label: tr.stepGeometry, icon: <Box className="h-4 w-4" /> },
    { id: 'mesh', label: tr.stepMesh, icon: <Grid3X3 className="h-4 w-4" /> },
    { id: 'physics', label: tr.stepPhysics, icon: <Atom className="h-4 w-4" /> },
    { id: 'boundaries', label: tr.stepBoundaries, icon: <Target className="h-4 w-4" /> },
    { id: 'contacts', label: tr.stepContacts, icon: <Link2 className="h-4 w-4" /> },
    { id: 'solution', label: tr.stepSolution, icon: <Sliders className="h-4 w-4" /> },
    { id: 'post', label: tr.stepPost, icon: <Activity className="h-4 w-4" /> },
  ];
};

export const SimulationTree: React.FC<SimulationTreeProps> = ({
  activeStep,
  hasProject,
  jobStatus,
  inputs,
  materialName,
  cadName,
  meshElementCount,
  boundaryConditions = [],
  selectedBoundaryIndex,
  onSelectBoundary,
  actions,
  onSelectStep,
  activeDocumentTab,
  documentOpen = false,
  onOpenDocument,
  locale = 'en',
}) => {
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const tr = STUDIO_I18N[locale];
  const STEPS = getLocalizedSteps(locale);

  const getStepReadiness = (id: WorkflowStep): StepReadiness => {
    if (!hasProject) return 'neutral';
    if (id === 'geometry') {
      return Boolean(cadName) || (isFiniteNumberString(inputs.widthX) && isFiniteNumberString(inputs.heightY))
        ? 'ready'
        : 'warning';
    }
    if (id === 'mesh') {
      return (typeof meshElementCount === 'number' && meshElementCount > 0) || isFiniteNumberString(inputs.meshSize)
        ? 'ready'
        : 'warning';
    }
    if (id === 'physics') {
      return getMissingSimulationInputs(inputs).length === 0 ? 'ready' : 'warning';
    }
    if (id === 'boundaries') {
      return boundaryConditions.length > 0 && !boundaryConditions.some((bc) => bc.status === 'Incomplete')
        ? 'ready'
        : 'warning';
    }
    if (id === 'contacts') {
      return 'ready';
    }
    if (id === 'solution') {
      return isFiniteNumberString(inputs.solverIterations) && isFiniteNumberString(inputs.residualTarget)
        ? 'ready'
        : 'warning';
    }
    if (id === 'post') {
      return jobStatus === 'completed' ? 'ready' : 'neutral';
    }
    return 'neutral';
  };

  const getStepMeta = (id: WorkflowStep): string | undefined => {
    if (!hasProject) return undefined;
    if (id === 'geometry') return cadName || `${inputs.widthX || '?'}×${inputs.heightY || '?'} m`;
    if (id === 'mesh') {
      return meshElementCount
        ? `${meshElementCount.toLocaleString()} elems`
        : `Order ${inputs.elementOrder}${inputs.inflationLayers ? ` · ${inputs.inflationLayers} BL` : ''}`;
    }
    if (id === 'physics') return materialName || inputs.simulationType.replace('_', ' ');
    if (id === 'boundaries') return `${boundaryConditions.length} assigned`;
    if (id === 'contacts') return inputs.contactType;
    if (id === 'solution') {
      return `${inputs.timeMode === 'transient' ? 'Transient' : 'Steady'} · ${inputs.discretizationScheme === 'second_order' ? '2nd' : '1st'}`;
    }
    if (id === 'post') return jobStatus === 'completed' ? 'Solved' : undefined;
    return undefined;
  };

  if (collapsed) {
    return (
      <nav
        aria-label="Simulation workflow"
        className="flex w-[36px] shrink-0 flex-col items-center border-r border-slate-800 bg-slate-900/70 py-1.5 print:hidden"
      >
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          title={locale === 'ar' ? `توسيع ${tr.simulationTreeTitle}` : `Expand ${tr.simulationTreeTitle}`}
          aria-label={locale === 'ar' ? `توسيع ${tr.simulationTreeTitle}` : `Expand ${tr.simulationTreeTitle}`}
          className="flex h-7 w-7 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-800 hover:text-sky-300"
        >
          <PanelLeftOpen className="h-4 w-4" />
        </button>
        <div className="mt-2 flex flex-col items-center gap-1">
          {STEPS.map((step) => {
            const isActive = hasProject && step.id === activeStep && !documentOpen;
            return (
              <button
                key={step.id}
                type="button"
                disabled={!hasProject}
                onClick={() => onSelectStep(step.id)}
                title={step.label}
                aria-label={step.label}
                className={`flex h-7 w-7 items-center justify-center rounded transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                  isActive
                    ? 'bg-sky-500/15 text-sky-300'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                }`}
              >
                {step.icon}
              </button>
            );
          })}
        </div>
      </nav>
    );
  }

  return (
    <nav
      aria-label="Simulation workflow"
      className="flex w-64 shrink-0 flex-col border-r border-slate-800 bg-slate-900/60 print:hidden"
    >
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-slate-800 px-3">
        <span className="truncate text-[10px] font-semibold uppercase tracking-widest text-slate-500">
          {tr.simulationTreeTitle}
        </span>
        <div className="flex items-center gap-1.5">
          {hasProject && <span className="font-mono text-[9.5px] text-sky-400">CAE</span>}
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            title={locale === 'ar' ? `طي ${tr.simulationTreeTitle}` : `Collapse ${tr.simulationTreeTitle}`}
            aria-label={locale === 'ar' ? `طي ${tr.simulationTreeTitle}` : `Collapse ${tr.simulationTreeTitle}`}
            className="flex h-6 w-6 items-center justify-center rounded text-slate-500 transition-colors hover:bg-slate-800 hover:text-slate-200"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto py-1.5">
        <ul>
          {STEPS.map((step) => {
            const isActive = hasProject && step.id === activeStep;
            const readiness = getStepReadiness(step.id);
            const meta = getStepMeta(step.id);
            const stepActions = actions[step.id] || [];
            const showBoundaryChildren =
              hasProject && step.id === 'boundaries' && (isActive || boundaryConditions.length > 0);

            return (
              <li key={step.id}>
                <button
                  type="button"
                  disabled={!hasProject}
                  onClick={() => onSelectStep(step.id)}
                  aria-current={isActive ? 'step' : undefined}
                  className={`group relative flex w-full items-start gap-2 px-3 py-2 text-left text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    isActive
                      ? 'bg-sky-500/10 text-sky-100'
                      : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                  }`}
                >
                  {isActive && <span className="absolute inset-y-0 left-0 w-0.5 bg-sky-400" />}
                  <span className="mt-0.5 shrink-0">
                    {isActive || showBoundaryChildren ? (
                      <ChevronDown className="h-3 w-3 text-sky-300" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-slate-600 group-hover:text-slate-400" />
                    )}
                  </span>
                  <span
                    className={`mt-0.5 shrink-0 ${
                      isActive ? 'text-sky-300' : 'text-slate-400 group-hover:text-slate-200'
                    }`}
                  >
                    {step.icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium leading-tight">{step.label}</div>
                    {meta && (
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500 tabular-nums">
                        {meta}
                      </div>
                    )}
                  </div>
                  {readiness === 'ready' && (
                    <Check
                      aria-label={`${step.label} ready`}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400"
                    />
                  )}
                  {readiness === 'warning' && (
                    <AlertCircle
                      aria-label={`${step.label} needs attention`}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400"
                    />
                  )}
                </button>

                {/* Expandable Live Boundary Conditions Subtree */}
                {showBoundaryChildren && boundaryConditions.length > 0 && (
                  <ul className="mb-1 ml-[22px] border-l border-slate-800">
                    {boundaryConditions.map((bc, idx) => {
                      const isBcSelected = isActive && selectedBoundaryIndex === idx;
                      const isDefined =
                        bc.status !== 'Incomplete' &&
                        (bc.value !== '' ||
                          bc.type.toLowerCase().includes('fixed') ||
                          bc.type.toLowerCase().includes('adiabatic') ||
                          bc.type.toLowerCase().includes('symmetry'));
                      return (
                        <li key={bc.id || `${bc.name}-${idx}`}>
                          <button
                            type="button"
                            onClick={() => {
                              onSelectBoundary(idx);
                              onSelectStep('boundaries');
                            }}
                            className={`flex w-full items-center gap-1.5 py-1.5 pl-3 pr-2 text-left text-[11px] transition-colors ${
                              isBcSelected
                                ? 'bg-sky-500/15 text-sky-200 font-medium'
                                : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-100'
                            }`}
                          >
                            {isDefined ? (
                              <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                            ) : (
                              <AlertCircle className="h-3 w-3 shrink-0 text-amber-400" />
                            )}
                            <span className="flex-1 truncate">{bc.name || bc.type}</span>
                            {bc.value !== '' && (
                              <span className="shrink-0 font-mono text-[9.5px] text-slate-500 tabular-nums">
                                {bc.value} {bc.unit}
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {isActive && stepActions.length > 0 && (
                  <ul className="mb-1 ml-[22px] border-l border-slate-800">
                    {stepActions.map((action) => (
                      <li key={action.id}>
                        <button
                          type="button"
                          disabled={action.disabled}
                          title={action.title || action.label}
                          onClick={action.onClick}
                          className="flex w-full items-center gap-2 py-1.5 pl-4 pr-3 text-left text-[11.5px] text-slate-400 transition-colors hover:bg-slate-800/70 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-slate-400"
                        >
                          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-slate-500">
                            {action.icon}
                          </span>
                          <span className="truncate">{action.label}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>

        {/* Dedicated AI & Optimization Quick-Launch Section */}
        {hasProject && onOpenDocument && (
          <div className="mt-2 border-t border-slate-800 pt-2">
            <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-widest text-slate-500">
              {tr.aiOptimizationSection}
            </div>
            <ul>
              <li>
                <button
                  type="button"
                  onClick={() => onOpenDocument('physics_ai')}
                  className={`relative flex w-full items-center gap-2 px-3 py-2 text-left text-[11.5px] transition-colors ${
                    documentOpen && activeDocumentTab === 'physics_ai'
                      ? 'bg-sky-500/15 text-sky-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                  }`}
                >
                  {documentOpen && activeDocumentTab === 'physics_ai' && (
                    <span className="absolute inset-y-0 left-0 w-0.5 bg-sky-400" />
                  )}
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span className="truncate">{tr.physicsAiShort}</span>
                </button>
              </li>
              <li>
                <button
                  type="button"
                  onClick={() => onOpenDocument('optimization')}
                  className={`relative flex w-full items-center gap-2 px-3 py-2 text-left text-[11.5px] transition-colors ${
                    documentOpen && activeDocumentTab === 'optimization'
                      ? 'bg-emerald-500/15 text-emerald-100 font-medium'
                      : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                  }`}
                >
                  {documentOpen && activeDocumentTab === 'optimization' && (
                    <span className="absolute inset-y-0 left-0 w-0.5 bg-emerald-400" />
                  )}
                  <Target className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span className="truncate">{tr.designOptShort}</span>
                </button>
              </li>
            </ul>
          </div>
        )}
      </div>

      <div className="border-t border-slate-800 px-3 py-2 text-[10px] text-slate-500">
        {hasProject ? tr.simulationTreeFooter : tr.simulationTreeEmptyFooter}
      </div>
    </nav>
  );
};
