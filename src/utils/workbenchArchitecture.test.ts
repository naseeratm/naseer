import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { useEnterpriseSession } from '../hooks/useEnterpriseSession';
import { useProjectWorkspace } from '../hooks/useProjectWorkspace';
import { useCadPreparation } from '../hooks/useCadPreparation';
import { useSolverExecution } from '../hooks/useSolverExecution';
import { ErrorBoundary, PanelLoadingFallback } from '../components/ErrorBoundary';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
}

describe('Directive 09: Workbench Frontend Architecture, Domain Hooks & Code-Splitting', () => {
  it('exports all four focused domain hooks with clean function signatures', () => {
    assert.equal(typeof useEnterpriseSession, 'function');
    assert.equal(typeof useProjectWorkspace, 'function');
    assert.equal(typeof useCadPreparation, 'function');
    assert.equal(typeof useSolverExecution, 'function');
  });

  it('exports production ErrorBoundary with static getDerivedStateFromError and PanelLoadingFallback', () => {
    assert.equal(typeof ErrorBoundary, 'function');
    assert.equal(typeof ErrorBoundary.getDerivedStateFromError, 'function');
    assert.equal(typeof PanelLoadingFallback, 'function');

    const derived = ErrorBoundary.getDerivedStateFromError(new Error('WebGL context lost'));
    assert.equal(derived.hasError, true);
    assert.equal(derived.errorMessage, 'WebGL context lost');

    const boundarySource = readRepoFile('src/components/ErrorBoundary.tsx');
    assert.match(boundarySource, /Reset Panel/, 'ErrorBoundary must render a Reset Panel recovery button');
  });

  it('decomposes src/App.tsx into the four domain hooks and keeps App.tsx focused on orchestration', () => {
    const appSource = readRepoFile('src/App.tsx');
    const lineCount = appSource.split('\n').length;

    assert.ok(
      lineCount < 1600,
      `Expected decomposed src/App.tsx to be substantially reduced from 2501 lines (< 1600 lines), got ${lineCount} lines`,
    );

    for (const hookName of [
      'useEnterpriseSession',
      'useProjectWorkspace',
      'useCadPreparation',
      'useSolverExecution',
    ]) {
      assert.match(
        appSource,
        new RegExp(`\\b${hookName}\\(`),
        `src/App.tsx must delegate domain logic to ${hookName}()`,
      );
    }
  });

  it('uses React.lazy, Suspense, and ErrorBoundary across heavy viewport, tabs, and modals', () => {
    const appSource = readRepoFile('src/App.tsx');
    const lazyMatches = appSource.match(/React\.lazy\(/g) || [];
    assert.ok(
      lazyMatches.length >= 15,
      `Expected at least 15 React.lazy() boundaries in src/App.tsx, found ${lazyMatches.length}`,
    );
    assert.match(appSource, /<Suspense\b/, 'src/App.tsx must wrap lazy subtrees in <Suspense>');
    assert.match(appSource, /<ErrorBoundary\b/, 'src/App.tsx must wrap heavy panels in <ErrorBoundary>');

    const contoursSource = readRepoFile('src/components/ContoursTab.tsx');
    assert.match(
      contoursSource,
      /React\.lazy\([\s\S]*IsoSurface3DViewer/,
      'ContoursTab.tsx must lazy-load IsoSurface3DViewer',
    );
    assert.match(
      contoursSource,
      /<ErrorBoundary\b/,
      'ContoursTab.tsx must wrap IsoSurface3DViewer in <ErrorBoundary>',
    );
  });

  it('enforces in-memory-only auth token security invariant in useEnterpriseSession', () => {
    const sessionSource = readRepoFile('src/hooks/useEnterpriseSession.ts');
    assert.doesNotMatch(
      sessionSource,
      /\b(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\b/,
      'useEnterpriseSession must never store auth tokens in localStorage or sessionStorage',
    );
    assert.match(sessionSource, /\/api\/health/, 'useEnterpriseSession must poll live /api/health');
  });

  it('configures Vite 8 Rolldown codeSplitting groups without deprecated manualChunks', () => {
    const viteSource = readRepoFile('vite.config.ts');
    assert.match(viteSource, /rolldownOptions/, 'vite.config.ts must use rolldownOptions');
    assert.match(viteSource, /codeSplitting/, 'vite.config.ts must configure codeSplitting.groups');
    assert.doesNotMatch(
      viteSource,
      /\bmanualChunks\b/,
      'vite.config.ts must not use deprecated Rollup manualChunks',
    );
    for (const groupName of ['react-vendor', 'three-engine', 'charts-vendor', 'icons-vendor', 'document-tools']) {
      assert.match(
        viteSource,
        new RegExp(`['"]${groupName}['"]`),
        `vite.config.ts must define '${groupName}' codeSplitting group`,
      );
    }
  });
});

describe('Directive 10: Enterprise B2B Commercial Hardening, Auth Audit Fixes & Pro 3D Controls', () => {
  it('attaches enterprise auth headers on MeshStudyTab /api/mesh-study/key-results fetch', () => {
    const meshStudySource = readRepoFile('src/components/MeshStudyTab.tsx');
    assert.match(
      meshStudySource,
      /withEnterpriseAuthHeaders/,
      'MeshStudyTab must import and use withEnterpriseAuthHeaders() for protected API calls',
    );
  });

  it('wires bilingual i18n, UI RBAC Viewer read-only enforcement, and server-synced HPC config', () => {
    const i18nSource = readRepoFile('src/utils/i18n.ts');
    assert.match(i18nSource, /STUDIO_I18N/);
    assert.match(i18nSource, /readOnlyViewer/);

    const appSource = readRepoFile('src/App.tsx');
    assert.match(appSource, /\/api\/enterprise\/workspace-config/, 'App.tsx must persist workspace HPC config on server');
    assert.match(appSource, /isReadOnlyViewer/, 'App.tsx must enforce UI-level Viewer read-only locking');
    assert.match(appSource, /refreshMetering/, 'App.tsx must refresh Core-Hours metering after runs');

    const headerSource = readRepoFile('src/components/StudioHeader.tsx');
    assert.match(headerSource, /computeMetering/, 'StudioHeader must display live Core-Hours balance');
    assert.match(headerSource, /onToggleLocale/, 'StudioHeader must expose EN/AR locale switcher');
  });

  it('implements real backend custom materials persistence and Enterprise Admin quotas/metering/queue', () => {
    const matSource = readRepoFile('src/components/MaterialsDatabaseModal.tsx');
    assert.match(matSource, /\/api\/materials/, 'MaterialsDatabaseModal must persist custom materials via /api/materials');
    assert.match(matSource, /temperatureCurve/, 'MaterialsDatabaseModal must support f(T) temperature curves');
    assert.match(matSource, /stressStrainCurve/, 'MaterialsDatabaseModal must support nonlinear σ-ε plasticity curves');

    const adminSource = readRepoFile('src/components/EnterpriseAdminModal.tsx');
    assert.match(adminSource, /\/api\/enterprise\/metering/, 'EnterpriseAdminModal must fetch real Core-Hours metering');
    assert.match(adminSource, /\/api\/projects\/quota/, 'EnterpriseAdminModal must manage storage quota');
    assert.match(adminSource, /\/api\/enterprise\/auth\/change-password/, 'EnterpriseAdminModal must support Scrypt password rotation');
    assert.match(adminSource, /\/status/, 'EnterpriseAdminModal must support user Activate/Suspend toggles');
  });

  it('provides 6-axis ViewCube orientation presets and multi-body visibility/exploded assembly controls', () => {
    const vpSource = readRepoFile('src/components/Interactive3DViewport.tsx');
    for (const face of ["'back'", "'left'", "'bottom'"]) {
      assert.match(vpSource, new RegExp(face), `Interactive3DViewport must support ${face} ViewPreset`);
    }
    assert.match(vpSource, /Exploded Assembly Slider/, 'Interactive3DViewport must include Exploded Assembly Slider');
    assert.match(vpSource, /hiddenBodyIds/, 'Interactive3DViewport must support per-body visibility toggling');
  });
});

describe('Pre-Duel Surgical Hardening: Auth Headers, Viewer RBAC, Express SSRF & Parameter Mapping', () => {
  it('maps applied_force to forceN (never force) when applying OptimizationTab design parameters', () => {
    const appSource = readRepoFile('src/App.tsx');
    assert.match(
      appSource,
      /params\.applied_force\s*!==\s*undefined\s*\?\s*\{\s*forceN:\s*String\(params\.applied_force\)\s*\}/,
      'App.tsx must map OptimizationTab params.applied_force to forceN',
    );
    assert.doesNotMatch(
      appSource,
      /params\.applied_force\s*!==\s*undefined\s*\?\s*\{\s*force:\s*/,
      'App.tsx must not map applied_force to nonexistent key `force`',
    );
  });

  it('attaches withEnterpriseAuthHeaders() to /api/telemetry/live and /api/vv/benchmarks fetches', () => {
    const telemetrySource = readRepoFile('src/components/ViewportHealthDashboard.tsx');
    assert.match(
      telemetrySource,
      /withEnterpriseAuthHeaders/,
      'ViewportHealthDashboard must import and use withEnterpriseAuthHeaders()',
    );
    assert.match(
      telemetrySource,
      /fetch\(\s*['"]\/api\/telemetry\/live['"]\s*,\s*\{\s*headers:\s*withEnterpriseAuthHeaders\(\)\s*,?\s*\}\s*\)/,
      'ViewportHealthDashboard must pass withEnterpriseAuthHeaders() to /api/telemetry/live',
    );

    const auditSource = readRepoFile('src/components/AuditReportModal.tsx');
    assert.match(
      auditSource,
      /fetch\(\s*['"]\/api\/cloud\/status['"]\s*,\s*\{\s*headers:\s*withEnterpriseAuthHeaders\(\)\s*\}\s*\)/,
      'AuditReportModal must pass withEnterpriseAuthHeaders() to /api/cloud/status',
    );
    assert.match(
      auditSource,
      /fetch\(\s*['"]\/api\/vv\/benchmarks['"]\s*,\s*\{\s*headers:\s*withEnterpriseAuthHeaders\(\)\s*\}\s*\)/,
      'AuditReportModal must pass withEnterpriseAuthHeaders() to /api/vv/benchmarks',
    );
  });

  it('enforces !isViewer on checkpoint resume and checks res.ok on workspace-config persistence', () => {
    const appSource = readRepoFile('src/App.tsx');
    assert.match(
      appSource,
      /canResumeCheckpoint=\{Boolean\(!isViewer\s*&&/,
      'App.tsx must gate canResumeCheckpoint with !isViewer',
    );
    assert.match(
      appSource,
      /\/api\/enterprise\/workspace-config[\s\S]{0,400}if\s*\(!res\.ok\)/,
      'App.tsx must check res.ok and surface an explicit warning when workspace-config save fails',
    );
    assert.doesNotMatch(
      appSource,
      /fetch\(\s*['"]\/api\/cloud\/config['"]/,
      'App.tsx must not invoke Express-only /api/cloud/config',
    );
  });

  it('protects Express cloud/license/AI routes with verifyEnterpriseRole, freezes activeCloudUrl in production, and blocks RFC1918 SSRF', () => {
    const serverSource = readRepoFile('server.ts');
    assert.match(serverSource, /async function verifyEnterpriseRole\(/, 'server.ts must define verifyEnterpriseRole()');
    assert.match(
      serverSource,
      /app\.post\(\s*['"]\/api\/cloud\/config['"][\s\S]{0,300}verifyEnterpriseRole\(req,\s*res,\s*['"]admin['"]\)/,
      'server.ts must require admin auth on POST /api/cloud/config',
    );
    assert.match(
      serverSource,
      /CLOUD_URL_LOCKED_IN_PRODUCTION/,
      'server.ts must disable runtime activeCloudUrl mutation in production',
    );
    assert.match(
      serverSource,
      /app\.post\(\s*['"]\/api\/cloud\/test-connection['"][\s\S]{0,300}verifyEnterpriseRole\(req,\s*res,\s*['"]admin['"]\)/,
      'server.ts must require admin auth on POST /api/cloud/test-connection',
    );
    assert.match(
      serverSource,
      /app\.post\(\s*['"]\/api\/license\/test['"][\s\S]{0,300}verifyEnterpriseRole\(req,\s*res,\s*['"]admin['"]\)/,
      'server.ts must require admin auth on POST /api/license/test',
    );
    assert.match(
      serverSource,
      /isBlockedPrivateOrInternalHost/,
      'server.ts must enforce private/internal IP & metadata SSRF guard',
    );
    for (const pattern of ['10', '172', '192', '169', 'metadata.google.internal']) {
      assert.ok(
        serverSource.includes(pattern),
        `server.ts SSRF guard must cover ${pattern}`,
      );
    }
  });
});

describe('Surgical UI/UX, RBAC & Industrial Polish Architecture Invariants', () => {
  it('splits StudioHeader into top-level menus with dynamic disabledBadge, Save Revision shortcut, and clean branding', () => {
    const headerSource = readRepoFile('src/components/StudioHeader.tsx');
    assert.match(headerSource, /disabledBadge\?:\s*string/, 'HeaderMenuItem must define optional disabledBadge');
    assert.match(headerSource, /menuGroups\.map\(/, 'StudioHeader must render separate top-level menus from menuGroups');
    assert.match(headerSource, /openMenuId/, 'StudioHeader must manage independent dropdown state via openMenuId');
    assert.match(headerSource, /item\.disabled\s*&&\s*item\.disabledBadge/, 'StudioHeader must render dynamic item.disabledBadge only when provided');
    assert.doesNotMatch(
      headerSource,
      /Requires Project/,
      'StudioHeader must not hardcode "Requires Project" on disabled menu items',
    );
    assert.doesNotMatch(
      headerSource,
      /Simulation & Consultancy Hub/,
      'StudioHeader must remove redundant "Simulation & Consultancy Hub" badge',
    );
    assert.match(headerSource, /onSaveProject/, 'StudioHeader must expose quick-access Save Revision shortcut');
  });

  it('removes competitor branding from SimulationTree and adds per-step readiness, collapsible rail, and AI & Optimization section', () => {
    const treeSource = readRepoFile('src/components/SimulationTree.tsx');
    assert.doesNotMatch(
      treeSource,
      /Ansys \/ SimScale Tree/,
      'SimulationTree must not contain competitor brand footer text',
    );
    assert.match(treeSource, /getStepReadiness/, 'SimulationTree must compute real per-step readiness indicators');
    assert.match(treeSource, /PanelLeftClose/, 'SimulationTree must render collapse rail toggle');
    assert.match(treeSource, /PanelLeftOpen/, 'SimulationTree must render expand rail toggle');
    assert.match(treeSource, /aiOptimizationSection/, 'SimulationTree must include dedicated AI & Optimization section');
  });

  it('enforces valid Tailwind width, collapsible rail, Viewer RBAC locking, and non-duplicated step layout in PropertiesPanel', () => {
    const panelSource = readRepoFile('src/components/PropertiesPanel.tsx');
    assert.match(panelSource, /w-\[304px\]/, 'PropertiesPanel must use valid Tailwind arbitrary width w-[304px]');
    assert.doesNotMatch(panelSource, /\bw-76\b/, 'PropertiesPanel must not use invalid Tailwind class w-76');
    assert.match(panelSource, /PanelRightClose/, 'PropertiesPanel must render collapse rail toggle');
    assert.match(panelSource, /PanelRightOpen/, 'PropertiesPanel must render expand rail toggle');
    assert.match(
      panelSource,
      /disabled=\{inputsLocked\}[\s\S]{0,180}Import CAD \/ Solver File/,
      'PropertiesPanel must lock Import CAD / Solver File under inputsLocked',
    );
    assert.match(
      panelSource,
      /disabled=\{inputsLocked\}[\s\S]{0,800}<Trash2/,
      'PropertiesPanel must lock boundary condition delete button under inputsLocked',
    );
    assert.match(
      panelSource,
      /step === 'physics'\s*\?\s*\([\s\S]{0,120}\{domainAndModelSection\}[\s\S]{0,60}\{physicsSections\}[\s\S]{0,60}\{contextual\}/,
      'PropertiesPanel must render domainAndModelSection + physicsSections + contextual for physics step',
    );
    assert.match(
      panelSource,
      /step === 'geometry'\s*\?\s*\([\s\S]{0,120}\{contextual\}[\s\S]{0,60}\{domainAndModelSection\}[\s\S]{0,60}\)\s*:\s*\([\s\S]{0,40}\{contextual\}[\s\S]{0,40}\)/,
      'PropertiesPanel must render contextual + domainAndModelSection for geometry and only contextual for other steps',
    );
  });

  it('fixes literal percent escapes and enforces full readOnly RBAC disabling in PhysicsSetupStudio', () => {
    const wizardSource = readRepoFile('src/components/PhysicsSetupStudio.tsx');
    assert.doesNotMatch(
      wizardSource,
      /\\%/,
      'PhysicsSetupStudio must not contain literal backslash-percent (\\%) escape typos',
    );
    assert.match(wizardSource, /Read-Only Mode/, 'PhysicsSetupStudio must indicate Read-Only Mode for Viewer users');
    assert.match(wizardSource, /disabled=\{readOnly\}/, 'PhysicsSetupStudio must disable interactive controls under readOnly');
  });

  it('eliminates viewport overlay overlap and wires dynamic locale direction in App, ViewportCanvas, and SolverConsole', () => {
    const healthSource = readRepoFile('src/components/ViewportHealthDashboard.tsx');
    assert.doesNotMatch(
      healthSource,
      /top-\[66px\]/,
      'ViewportHealthDashboard must not use hardcoded top-[66px] absolute offset',
    );
    assert.doesNotMatch(
      healthSource,
      /if\s*\(isRunning\)\s*setExpanded\(true\)/,
      'ViewportHealthDashboard must not auto-expand when a job starts',
    );

    const vpSource = readRepoFile('src/components/ViewportCanvas.tsx');
    assert.match(
      vpSource,
      /flex max-w-\[36%\] flex-col items-start gap-2/,
      'ViewportCanvas must stack model breadcrumb and ViewportHealthDashboard in a single flex column',
    );

    const appSource = readRepoFile('src/App.tsx');
    assert.match(appSource, /dir=\{locale === 'ar' \? 'rtl' : 'ltr'\}/, 'App.tsx must use dynamic locale direction instead of hardcoded dir="rtl"');
    assert.match(appSource, /t\.documentTitles\[activeTab\]/, 'App.tsx must localize document overlay titles');
    assert.match(appSource, /t\.viewportTitles\[activeStep\]/, 'App.tsx must localize viewport titles');

    const consoleSource = readRepoFile('src/components/SolverConsole.tsx');
    assert.match(consoleSource, /tr\.consoleLogs/, 'SolverConsole must localize console tab labels via i18n');
  });

  it('does not expose internal implementation checklist endpoints or .md checklist exports in the client UI', () => {
    const appSource = readRepoFile('src/App.tsx');
    assert.doesNotMatch(
      appSource,
      /\/api\/implementation-checklist/,
      'App.tsx must not reference /api/implementation-checklist in client-facing UI',
    );
    assert.doesNotMatch(
      appSource,
      /handleDownloadImplementationChecklist|plan-md|Implementation Plan & Checklist|\.md['")\]\s]/,
      'App.tsx must not expose internal .md checklist exports in the Export menu',
    );
  });
});

describe('Final Commercial Branding, Layout & UI Polish Invariants', () => {
  it('uses NASEER CAE branding and renders Cancel only while isRunning to prevent header clipping', () => {
    const headerSource = readRepoFile('src/components/StudioHeader.tsx');
    assert.match(
      headerSource,
      /NASEER\s*<span[^>]*>CAE<\/span>/,
      'StudioHeader must use concise "NASEER CAE" branding',
    );
    assert.doesNotMatch(
      headerSource,
      /Universal CAE Studio/,
      'StudioHeader must not render the long "Universal CAE Studio" brand label',
    );
    assert.match(
      headerSource,
      /\{isRunning\s*&&\s*\([\s\S]{0,900}tr\.cancelSimulation/,
      'StudioHeader must render Cancel button only while isRunning is true',
    );
    assert.match(
      headerSource,
      /hidden xl:flex min-w-0 flex-1 items-center gap-1\.5 overflow-hidden/,
      'StudioHeader project title wrapper must be gated at xl:flex with overflow-hidden',
    );

    const i18nSource = readRepoFile('src/utils/i18n.ts');
    assert.match(i18nSource, /menuInfrastructure:\s*'Cluster'/, 'EN 4th menu label must be Cluster');
    assert.match(i18nSource, /menuInfrastructure:\s*'الحوسبة'/, 'AR 4th menu label must be الحوسبة');
  });

  it('keeps CleanWorkspaceHome free of hardcoded Arabic tutorial stages and supports bilingual locale', () => {
    const homeSource = readRepoFile('src/components/CleanWorkspaceHome.tsx');
    assert.match(homeSource, /locale\?:\s*StudioLocale/, 'CleanWorkspaceHome must accept optional locale prop');
    for (const forbidden of ['WORKFLOW_STAGES', 'دليل دورة حياة', 'قاعدة الضبط']) {
      assert.ok(
        !homeSource.includes(forbidden),
        `CleanWorkspaceHome must not contain hardcoded tutorial string "${forbidden}"`,
      );
    }
    const appSource = readRepoFile('src/App.tsx');
    assert.match(
      appSource,
      /<CleanWorkspaceHome[\s\S]{0,120}locale=\{locale\}/,
      'App.tsx must pass locale={locale} into CleanWorkspaceHome',
    );
  });

  it('removes simscale_cae_platform_audit.md and internal Zero-Mock jargon from user-facing UI', () => {
    const auditSource = readRepoFile('src/components/AuditReportModal.tsx');
    assert.doesNotMatch(
      auditSource,
      /simscale_cae_platform_audit\.md/,
      'AuditReportModal must not reference simscale_cae_platform_audit.md',
    );
    assert.doesNotMatch(
      auditSource,
      /activeTab\s*===\s*['"]simscale['"]/,
      'AuditReportModal must not include the removed simscale tab',
    );
    assert.doesNotMatch(auditSource, /zero-mock/i, 'AuditReportModal must not display Zero-Mock strings');

    for (const relPath of [
      'src/components/PhysicsAiTab.tsx',
      'src/components/OptimizationTab.tsx',
      'src/components/MeshGenerativeTool.tsx',
    ]) {
      const content = readRepoFile(relPath);
      assert.doesNotMatch(
        content,
        /zero-mock/i,
        `${relPath} must contain zero user-facing Zero-Mock strings`,
      );
    }

    const mapsSource = readRepoFile('src/utils/postProcessingMaps.ts');
    assert.match(
      mapsSource,
      /fillText\('NASEER CAE · 3D Post-Processing Snapshot'/,
      'postProcessingMaps.ts must use clean "NASEER CAE · 3D Post-Processing Snapshot" watermark',
    );
    assert.doesNotMatch(
      mapsSource,
      /fillText\([^)]*zero-mock/i,
      'postProcessingMaps.ts snapshot watermark must not contain Zero-Mock',
    );
  });

  it('unifies index.html title/OG metadata and server.ts bridge labels to NASEER CAE', () => {
    const htmlSource = readRepoFile('index.html');
    assert.match(htmlSource, /<title>NASEER CAE<\/title>/, 'index.html must set <title>NASEER CAE</title>');
    assert.match(
      htmlSource,
      /<meta property="og:title" content="NASEER CAE" \/>/,
      'index.html must set og:title to NASEER CAE',
    );
    assert.doesNotMatch(
      htmlSource,
      /NASEER Universal CAE Studio/,
      'index.html must not contain legacy NASEER Universal CAE Studio branding',
    );
    assert.doesNotMatch(
      htmlSource,
      /â€/,
      'index.html must not contain broken UTF-8 mojibake sequences',
    );

    const serverSource = readRepoFile('server.ts');
    assert.doesNotMatch(
      serverSource,
      /NASEER Universal CAE Studio/,
      'server.ts must not contain legacy NASEER Universal CAE Studio branding',
    );
  });
});

describe('Unified EN/AR Parity, Modal RBAC & Dark Scrollbar Invariants', () => {
  it('enforces Viewer readOnly RBAC inside ProjectsLibraryModal, ScriptUploaderModal, MeshGenerativeTool, and ParametricSweepTool', () => {
    const appSource = readRepoFile('src/App.tsx');
    for (const modalName of [
      'ProjectsLibraryModal',
      'ScriptUploaderModal',
      'MeshGenerativeTool',
      'ParametricSweepTool',
    ]) {
      const propRe = new RegExp(`<${modalName}[\\s\\S]{0,4500}?readOnly=\\{isViewer\\}`);
      assert.match(appSource, propRe, `App.tsx must pass readOnly={isViewer} into ${modalName}`);

      const modalSource = readRepoFile(`src/components/${modalName}.tsx`);
      assert.match(modalSource, /readOnly\?:\s*boolean/, `${modalName} must declare optional readOnly prop`);
      assert.match(
        modalSource,
        /if\s*\([^)]*readOnly[^)]*\)\s*return/,
        `${modalName} must guard mutation handlers against readOnly`,
      );
    }
  });

  it('passes locale and gates Arabic strings behind locale === "ar" across modals and analytics tabs', () => {
    const appSource = readRepoFile('src/App.tsx');
    const localizedComponents = [
      'OverviewTab',
      'ContoursTab',
      'TablesTab',
      'ThesisReportTab',
      'ScriptUploaderModal',
      'MeshGenerativeTool',
      'ParametricSweepTool',
      'ProjectsLibraryModal',
      'AuditReportModal',
      'CloudServerSettingsModal',
      'MaterialsDatabaseModal',
    ];

    for (const comp of localizedComponents) {
      const appRe = new RegExp(`<${comp}[\\s\\S]{0,4500}?locale=\\{locale\\}`);
      assert.match(appSource, appRe, `App.tsx must pass locale={locale} into ${comp}`);

      const src = readRepoFile(`src/components/${comp}.tsx`);
      assert.match(src, /locale\?:\s*StudioLocale/, `${comp} must accept optional locale?: StudioLocale prop`);
      assert.match(
        src,
        /locale\s*===\s*['"]ar['"]/,
        `${comp} must gate Arabic text behind locale === 'ar'`,
      );
    }

    const materialsSource = readRepoFile('src/components/MaterialsDatabaseModal.tsx');
    assert.doesNotMatch(
      materialsSource,
      /All Materials \/ الكل|Engineering Materials Database \/ مكتبة المواد/,
      'MaterialsDatabaseModal must not mix Arabic and English in the same default header or filter label',
    );
  });

  it('defines dark theme scrollbar rules in src/index.css', () => {
    const cssSource = readRepoFile('src/index.css');
    assert.match(cssSource, /scrollbar-width:\s*thin/, 'src/index.css must configure thin dark scrollbars');
    assert.match(cssSource, /::-webkit-scrollbar/, 'src/index.css must style WebKit scrollbars for dark theme');
  });

  it('keeps HPC cluster verification bilingual, labels optional preCICE adapters honestly, and prevents select label clipping', () => {
    const serverSource = readRepoFile('server.ts');
    assert.match(
      serverSource,
      /messageAr:\s*['"`]/,
      'server.ts must return separate messageAr alongside English message on verification endpoints',
    );
    assert.match(
      serverSource,
      /workersOnline/,
      'server.ts must return structured workersOnline field on /api/license/test',
    );
    assert.match(
      serverSource,
      /solverSummary/,
      'server.ts must return structured solverSummary field on /api/license/test',
    );
    const verifySliceStart = serverSource.indexOf("app.post('/api/cloud/test-connection'");
    const verifySliceEnd = serverSource.indexOf('// Proxy API to FastAPI', verifySliceStart);
    const verifyBlock = serverSource.slice(verifySliceStart, verifySliceEnd > verifySliceStart ? verifySliceEnd : undefined);
    assert.ok(verifySliceStart > 0 && verifyBlock.length > 100, 'server.ts must define cloud/license verification routes');
    assert.doesNotMatch(
      verifyBlock,
      /message:\s*(?:`[^`]*[\u0600-\u06FF]|'[^']*[\u0600-\u06FF])/,
      'server.ts cloud/license verification English message fields must not contain hardcoded Arabic text',
    );

    const cloudModalSource = readRepoFile('src/components/CloudServerSettingsModal.tsx');
    assert.match(
      cloudModalSource,
      /OPTIONAL_ADAPTER_KEYS/,
      'CloudServerSettingsModal must distinguish optional preCICE/FSI add-on adapters',
    );
    assert.match(
      cloudModalSource,
      /OPTIONAL \(NOT INSTALLED\)/,
      'CloudServerSettingsModal must label unavailable optional adapters as OPTIONAL (NOT INSTALLED)',
    );
    assert.match(
      cloudModalSource,
      /4 Workers \(Sweeps & GCI\)/,
      'CloudServerSettingsModal must use concise 4 Workers (Sweeps & GCI) option label',
    );
    assert.match(
      cloudModalSource,
      /dir=\{isAr \? 'rtl' : 'ltr'\}/,
      'CloudServerSettingsModal must set explicit RTL/LTR direction on verification banners',
    );
  });

  it('enforces Wave 1 production parity: FastAPI cluster downloads, Caddy CSP, scalable compose, CI coverage, and unified NASEER CAE branding', () => {
    const mainPy = readRepoFile('main.py');
    assert.match(mainPy, /@app\.get\("\/api\/cluster\/compose-file"\)/, 'main.py must serve /api/cluster/compose-file in production');
    assert.match(mainPy, /@app\.get\("\/api\/cluster\/deploy-script"\)/, 'main.py must serve /api/cluster/deploy-script in production');

    const dockerfileApi = readRepoFile('Dockerfile.api');
    assert.match(dockerfileApi, /docker-compose\.cluster\.yml/, 'Dockerfile.api must bundle docker-compose.cluster.yml');
    assert.match(dockerfileApi, /deploy-hpc-cluster\.sh/, 'Dockerfile.api must bundle deploy-hpc-cluster.sh');

    const cloudModal = readRepoFile('src/components/CloudServerSettingsModal.tsx');
    assert.doesNotMatch(
      cloudModal,
      /href="\/api\/cluster\/(?:compose-file|deploy-script)"/,
      'CloudServerSettingsModal must not use unauthenticated anchor hrefs for Admin cluster downloads',
    );
    assert.match(
      cloudModal,
      /handleDownloadClusterArtifact/,
      'CloudServerSettingsModal must download cluster files with withEnterpriseAuthHeaders()',
    );

    const caddyfile = readRepoFile('deploy/Caddyfile');
    assert.match(caddyfile, /Content-Security-Policy/, 'deploy/Caddyfile must set Content-Security-Policy in production');

    const prodCompose = readRepoFile('docker-compose.production.yml');
    assert.doesNotMatch(prodCompose, /minio:latest/, 'docker-compose.production.yml must pin MinIO to a deterministic release tag');
    assert.doesNotMatch(
      prodCompose,
      /container_name:\s*naseer_prod_worker/,
      'docker-compose.production.yml worker service must not set a static container_name so --scale worker=N works',
    );

    const ciYaml = readRepoFile('.github/workflows/ci-cd.yml');
    assert.match(ciYaml, /test_gate1_security\.py/, 'ci-cd.yml must run Gate 1 security tests');
    assert.match(ciYaml, /test_red_team_wave3\.py/, 'ci-cd.yml must run red-team wave tests');
    assert.match(ciYaml, /workbenchArchitecture\.test\.ts/, 'ci-cd.yml must run TypeScript architecture tests');

    for (const relPath of [
      'src/components/EnterpriseLoginGate.tsx',
      'src/components/CertifiedDossierModal.tsx',
      'src/components/InteractiveUserManualModal.tsx',
      'src/components/IndustrialTurnkeyWizard.tsx',
      'src/components/CleanWorkspaceHome.tsx',
    ]) {
      const src = readRepoFile(relPath);
      assert.doesNotMatch(src, /NASEER Universal CAE Studio/, `${relPath} must use unified NASEER CAE branding`);
      assert.doesNotMatch(src, /Zero-Mock/, `${relPath} must not display internal Zero-Mock jargon to end users`);
    }
  });
});


