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
