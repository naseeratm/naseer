import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPreflightOrBackpressureError } from './preflightApi';

test('formats 503 QUEUE_SATURATED with queue depth and retry window', () => {
  const msg = formatPreflightOrBackpressureError(
    { code: 'QUEUE_SATURATED', queue: 'queue_heavy', depth: 16, max_depth: 16, retry_after_seconds: 45 },
    503,
    '45',
  );
  assert.ok(msg && msg.includes('queue_heavy') && msg.includes('16/16') && msg.includes('45s'));
});

test('formats 422/507 Pre-Flight rejections with suggested_min_mesh_size', () => {
  const msg = formatPreflightOrBackpressureError(
    {
      code: 'PREFLIGHT_CELL_LIMIT_EXCEEDED',
      error: 'Estimated workload exceeds limit.',
      preflight: {
        estimated_cells: 40000000,
        estimated_ram_mb: 109503,
        suggested_min_mesh_size: 0.0029,
      },
    },
    422,
  );
  assert.ok(msg && msg.includes('PREFLIGHT_CELL_LIMIT_EXCEEDED') && msg.includes('0.0029'));
});

test('returns null for unrelated errors so extractApiError handles them', () => {
  assert.equal(formatPreflightOrBackpressureError({ error: 'Generic failure' }, 500), null);
});
