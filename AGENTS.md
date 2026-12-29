# Project Guardrails

## Session Setup

- Skills installed by `npm run prepare` (Cloudflare, `node_modules`, and `skills/projectz-*`) are gitignored under `.agents/skills/` and `.claude/skills/`.
- On a fresh checkout or git worktree, ensure they exist before starting work: run `npm ci` if `node_modules/` is missing, or `npm run prepare` if `node_modules/` is already installed.
- Harnesses that index skills only at session start may need a restart after syncing; until then, read the needed `.agents/skills/<name>/SKILL.md` directly.

## Verification Gate

- Run `npm run check` (`npm run lint && npm run typecheck && npm test && npm run test:worker && npm run test:web && npm run build:worker && npm run dry-run`) before completing any change.
- For live Worker, Solid SPA, REST API, or Streamable HTTP MCP behavior changes, follow `.agents/skills/verify-projectz/SKILL.md` with isolated local Wrangler state.

## Test Coverage

- Suite-to-config mapping (coverage is disabled by default during normal test runs and enabled via `--coverage`):
  - Worker (`src/`): `npm test` / `vitest.config.ts` → `coverage/worker/`
  - Worker Client (`worker-client/src/`): `npm run test:worker` / `vitest.worker.config.ts` → `coverage/worker-client/`
  - Web SPA (`web/src/`): `npm run test:web` / `vitest.web.config.ts` → `coverage/web/`
- Run all three suites sequentially with `npm run test:coverage` (running them concurrently can starve CPU and trigger timeouts in soak/onboarding tests). Generate the CI Markdown table with `node scripts/coverage-summary.mjs`.
- **Provider & `workerd` shim note:** All three suites use `@vitest/coverage-v8` (`provider: "v8"`, reporters `["text", "json-summary", "lcov"]`). Under `workerd`, `@cloudflare/vitest-plugin`'s V8 shim injects `globalThis.window = { location: { href: "http://localhost/" } }` (missing `setInterval`, `clearInterval`, and `host`), so tests like `test/web-machines.test.ts` guard on `window.setInterval`, `window.clearInterval`, and `window.location?.host` rather than only `typeof window === "undefined"`.
- **Enforced thresholds (`vitest.config.ts`):** Aggregated glob thresholds (no `perFile`), calibrated as `Math.max(0, Math.floor(baseline - 5))`:
  - `src/domain/**`: baseline `92.69%` stmts (`1039/1121`), `84.87%` branches (`819/965`), `97.26%` funcs (`142/146`), `92.71%` lines (`1017/1097`) → thresholds `87 / 79 / 92 / 87`.
  - `src/services/**`: baseline `89.19%` stmts (`1056/1184`), `76.51%` branches (`521/681`), `94.74%` funcs (`162/171`), `89.14%` lines (`1010/1133`) → thresholds `84 / 71 / 89 / 84`.
- **Report-only baselines:**
  - `src/` total: `90.21%` stmts (`5965/6612`), `80.25%` branches (`3454/4304`), `95.36%` funcs (`884/927`), `90.20%` lines (`5875/6513`). `src/do/` thresholds are deferred per ticket scope.
  - `worker-client/src/`: `85.09%` stmts (`2990/3514`), `77.03%` branches (`2016/2617`), `90.66%` funcs (`359/396`), `84.88%` lines (`2924/3445`).
  - `web/src/`: `71.86%` stmts (`8473/11791`), `60.32%` branches (`2602/4314`), `70.76%` funcs (`3487/4928`), `71.84%` lines (`6773/9428`).

## Architecture Invariants

- **State machine ownership:** `src/domain/state-machine.ts` owns all XState v6 work-item lifecycle transitions and budget quarantine rules. Do not add ad-hoc status mutations in `src/api/routes.ts` or `src/services/`.
- **Single-writer coordination:** `ProjectCoordinatorDO` (`src/do/ProjectCoordinatorDO.ts`) is the single writer per `projectId` for atomic task claims, monotonic fencing tokens, DAG cycle detection, and D1 projections.
- **Single source of domain contracts:** Define shared Zod schemas, inferred types, `ActorScope` permissions, `worker-protocol.ts` contracts, and `glob.ts` matchers once in `src/domain/` and import them from the Worker, `web/src/`, and `worker-client/src/`. Never hand-duplicate schemas or glob logic in `web/src/api.ts` or `worker-client/`.
- **Boundary validation:** Parse untrusted JSON and external payloads through `parseJsonWithSchema` (`src/lib/json.ts`) or Zod schemas at the boundary; never cast raw JSON with `as any` or `as unknown as`.
