# Project Guardrails

## Session Setup

- Skills declared in `package.json` and `skills-lock.json` (Cloudflare and `node_modules` skills) are gitignored under `.agents/skills/` and `.claude/skills/`.
- On a fresh checkout or git worktree, ensure they exist before starting work: run `npm ci` if `node_modules/` is missing, or `npm run prepare` if `node_modules/` is already installed.
- Harnesses that index skills only at session start may need a restart after syncing; until then, read the needed `.agents/skills/<name>/SKILL.md` directly.

## Verification Gate

- Run `npm run check` (`npm run lint && npm run typecheck && npm test && npm run test:worker && npm run test:web && npm run build:worker && npm run dry-run`) before completing any change.
- For live Worker, Solid SPA, REST API, or Streamable HTTP MCP behavior changes, follow `.agents/skills/verify-projectz/SKILL.md` with isolated local Wrangler state.

## Architecture Invariants

- **State machine ownership:** `src/domain/state-machine.ts` owns all XState v6 work-item lifecycle transitions and budget quarantine rules. Do not add ad-hoc status mutations in `src/api/routes.ts` or `src/services/`.
- **Single-writer coordination:** `ProjectCoordinatorDO` (`src/do/ProjectCoordinatorDO.ts`) is the single writer per `projectId` for atomic task claims, monotonic fencing tokens, DAG cycle detection, and D1 projections.
- **Single source of domain contracts:** Define shared Zod schemas, inferred types, `ActorScope` permissions, `worker-protocol.ts` contracts, and `glob.ts` matchers once in `src/domain/` and import them from the Worker, `web/src/`, and `worker-client/src/`. Never hand-duplicate schemas or glob logic in `web/src/api.ts` or `worker-client/`.
- **Boundary validation:** Parse untrusted JSON and external payloads through `parseJsonWithSchema` (`src/lib/json.ts`) or Zod schemas at the boundary; never cast raw JSON with `as any` or `as unknown as`.
