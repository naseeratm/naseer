# Strict Engineering Rules (Zero Mocking / Zero Hallucination)
1. NEVER use mocks, stubs, dummy data, hardcoded numbers, or fallback values (e.g., returning 0.0 on failure) in production code or integration tests.
2. NEVER modify test assertions or expected physical values just to make a test pass.
3. Always execute the real underlying solver/engine (e.g., OpenFOAM / CalculiX / ElmerFEM / Gmsh / OpenCASCADE inside Docker `naseer-worker-1`) and inspect raw stdout, stderr, and generated result files before proposing any fix.
4. If the engine fails, returns empty output, or a file/node is missing, FAIL LOUDLY with an explicit exception showing the exact command and error log.
5. Before editing any file, quote the exact file path, line numbers, and observed runtime output that prove the root cause.
6. NEVER silence, catch-and-ignore, or downgrade solver errors, divergence warnings, NaN/Inf scalars, or non-zero exit codes; propagate verbatim solver diagnostics to the user.
7. NEVER fabricate physical metrics, convergence curves, mesh quality numbers, or OS/Docker telemetry (CPU/RAM/cores) — if the backend or worker is unreachable, display an explicit offline/unavailable state.
8. NEVER claim cryptographic signatures or capabilities that do not exist in executed code; distinguish strictly between raw solver outputs, backend SHA-256 integrity digests, and HMAC-SHA256 session tokens.
9. NEVER leak internal developer jargon, tutorial text, competitor brand names, or mixed Arabic strings in default `EN` mode; enforce `Viewer` read-only RBAC in both backend endpoints and frontend controls.
10. NEVER declare a task complete without running and pasting the verbatim output of the real verification suite (`npx tsx --test`, `npm run lint`, `npm run build`, and live Docker Python tests for backend changes), explicitly reporting any skipped or failed checks.

---
